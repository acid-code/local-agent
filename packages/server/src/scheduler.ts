import crypto from 'node:crypto';
import { nextCron } from '@local-agent/shared';
import type { Engine } from './engine.js';
import type { Schedule, Store } from './db.js';

/** Heartbeat / watchdog schedules run on the fast local model and stay quiet when the reply is HEARTBEAT_OK. */
export function isHeartbeatSchedule(name: string, prompt: string): boolean {
  return /\[(heartbeat|watchdog)\]/i.test(`${name} ${prompt}`) || /^heartbeat:/i.test(prompt.trim());
}

/** Compute the next scheduled timestamp for cron or fixed-interval routines. */
export function nextScheduleRun(schedule: Pick<Schedule, 'kind' | 'intervalMinutes' | 'cron'>, from = new Date()): string {
  if (schedule.kind === 'interval' && schedule.intervalMinutes && schedule.intervalMinutes > 0) {
    return new Date(from.getTime() + schedule.intervalMinutes * 60_000).toISOString();
  }
  return nextCron(schedule.cron, from).toISOString();
}

export interface SchedulerOptions {
  runProbeCmd?: (cmd: string, agentId: string) => Promise<string>;
  fetchImpl?: typeof fetch;
}

export class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  private readonly runProbeCmd?: (cmd: string, agentId: string) => Promise<string>;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly store: Store, private readonly engine: Engine, options: SchedulerOptions = {}) {
    this.runProbeCmd = options.runProbeCmd;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  start() {
    this.timer = setInterval(() => { void this.tick(); }, 20_000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  private async runProbe(schedule: Schedule): Promise<string | null> {
    if (schedule.probeUrl) {
      try {
        const res = await this.fetchImpl(schedule.probeUrl, { signal: AbortSignal.timeout(8000) });
        const body = (await res.text()).slice(0, 16_000);
        return `HTTP ${res.status}\n${body}`.trim();
      } catch (err) {
        return `[probe_url error] ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    if (schedule.probeCmd) {
      if (!this.runProbeCmd) return '[probe_cmd unavailable]';
      try {
        const out = await this.runProbeCmd(schedule.probeCmd, schedule.agentId);
        return out.slice(0, 16_000).trim();
      } catch (err) {
        return `[probe_cmd error] ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    return null;
  }

  async tick() {
    const due = this.store.dueSchedules(new Date().toISOString());
    for (const schedule of due) {
      try {
        const nowMs = Date.now();
        if (schedule.expiresAt && Number.isFinite(Date.parse(schedule.expiresAt)) && Date.parse(schedule.expiresAt) <= nowMs) {
          this.store.updateSchedule(schedule.id, { enabled: false, nextRunAt: null, lastStatus: 'expired' });
          continue;
        }
        const currentRuns = schedule.runCount ?? 0;
        if (schedule.maxRuns != null && currentRuns >= schedule.maxRuns) {
          this.store.updateSchedule(schedule.id, { enabled: false, nextRunAt: null, lastStatus: 'completed' });
          continue;
        }

        const nextCount = currentRuns + 1;
        const exhausted = schedule.kind === 'once' || (schedule.maxRuns != null && nextCount >= schedule.maxRuns);
        const computeNext = () => (exhausted ? null : nextScheduleRun(schedule));

        const probeOut = await this.runProbe(schedule);
        let promptBody = schedule.prompt;
        let nextProbeHash = schedule.lastProbeHash ?? null;
        let nextProbeOut = schedule.lastProbeOutput ?? null;
        if (probeOut !== null) {
          const hash = crypto.createHash('sha256').update(probeOut).digest('hex');
          if (schedule.notifyMode === 'on_change' && schedule.lastProbeHash && hash === schedule.lastProbeHash) {
            this.store.updateSchedule(schedule.id, {
              enabled: !exhausted,
              runCount: nextCount,
              lastRunAt: new Date().toISOString(),
              nextRunAt: computeNext(),
              lastStatus: 'unchanged (probe skipped LLM)',
            });
            continue;
          }
          const prevNote = schedule.lastProbeOutput && schedule.lastProbeOutput !== probeOut.slice(0, 2000)
            ? `\n\n[Previous probe output]\n${schedule.lastProbeOutput}`
            : '';
          promptBody = `${schedule.prompt}\n\n[Latest probe output]\n${probeOut.slice(0, 2000)}${prevNote}`;
          nextProbeHash = hash;
          nextProbeOut = probeOut.slice(0, 2000);
        }

        const preferredSessionId = schedule.sessionId || (schedule.kind === 'once' ? schedule.originSessionId ?? null : null);
        const linked = preferredSessionId ? this.store.getSession(preferredSessionId) : null;
        // A deleted chat gets a fresh one rather than a reply nobody sees.
        const session = linked && !linked.archived ? linked : this.store.createSession({ agentId: schedule.agentId, title: schedule.name });
        if (!session) throw new Error('Session missing.');
        if (session.id !== schedule.sessionId) this.store.updateSchedule(schedule.id, { sessionId: session.id });
        // The chat is mid-reply: try again in a minute instead of skipping this run.
        if (this.engine.sessionBusy(session.id)) {
          this.store.updateSchedule(schedule.id, { nextRunAt: new Date(Date.now() + 60_000).toISOString(), lastStatus: 'Waiting for the chat to finish its reply.' });
          continue;
        }
        const heartbeat = isHeartbeatSchedule(schedule.name, schedule.prompt);
        const quietOk = heartbeat
          || schedule.notifyMode === 'quiet_ok'
          || (schedule.notifyMode === 'on_change' && !schedule.probeUrl && !schedule.probeCmd);
        const fastModel = heartbeat ? this.engine.autonomy.pickHelperModel('fast') : undefined;
        const prompt = quietOk
          ? `${promptBody}\n\n[${heartbeat ? 'Watchdog' : 'Routine'} rule: If nothing changed or nothing needs the user's attention, reply ONLY with "${heartbeat ? 'HEARTBEAT_OK' : 'NO_CHANGE'}". Otherwise write a concise update.]`
          : promptBody;
        const beforeCount = this.store.listMessages(session.id).length;
        await this.engine.startTurn({
          sessionId: session.id,
          agentId: schedule.agentId,
          content: prompt,
          modelId: fastModel?.id,
          background: true,
          onDone: quietOk ? (finishedRun) => {
            const msgs = this.store.listMessages(session.id).slice(beforeCount);
            const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant');
            if (lastAssistant && /^\s*(HEARTBEAT_OK|NO_ALERT|NO_CHANGE)\b/i.test(lastAssistant.content.trim())) {
              // Quietly drop the routine prompt & quiet reply so the chat and phone notifications stay noise-free.
              for (const m of msgs) this.store.db.prepare('DELETE FROM messages WHERE id = ?').run(m.id);
              this.store.updateSchedule(schedule.id, { lastStatus: `ok (quiet · ${finishedRun.modelId || 'default'})` });
            }
          } : undefined,
        });
        const next = computeNext();
        this.store.updateSchedule(schedule.id, {
          enabled: !exhausted,
          runCount: nextCount,
          lastRunAt: new Date().toISOString(),
          nextRunAt: next,
          lastProbeHash: nextProbeHash,
          lastProbeOutput: nextProbeOut,
          lastStatus: exhausted ? 'completed (one-shot)' : heartbeat ? 'watchdog started' : 'started',
        });
      } catch (error) {
        const next = schedule.kind === 'once' ? null : safeNext(schedule);
        this.store.updateSchedule(schedule.id, { lastRunAt: new Date().toISOString(), nextRunAt: next, lastStatus: error instanceof Error ? error.message : 'failed' });
      }
    }
  }
}

function safeNext(schedule: Pick<Schedule, 'kind' | 'intervalMinutes' | 'cron'>) {
  try { return nextScheduleRun(schedule); } catch { return new Date(Date.now() + 3600_000).toISOString(); }
}
