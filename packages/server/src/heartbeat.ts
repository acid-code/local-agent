import { OWNER_ID } from './accounts.js';
import type { Bus } from './bus.js';
import { isLlamaServerProvider, isNonChatModel, isUncensoredProvider } from './coexist.js';
import type { ModelRow, Store } from './db.js';
import type { Engine } from './engine.js';
import { readSharedBrainFile } from './learning.js';
import { providerFor, type ModelProvider } from './providers.js';
import type { DecisionTier } from './settings.js';
import { now } from './util.js';

export type HeartbeatOutcome =
  | 'never'
  | 'noop'
  | 'notified'
  | 'woke'
  | 'busy'
  | 'gpu-busy'
  | 'quiet-hours'
  | 'killed'
  | 'empty'
  | 'no-fast-model'
  | 'error';

export interface HeartbeatTriage {
  action: 'noop' | 'notify' | 'wake';
  reason: string;
  task?: string;
  notifyTitle?: string;
  notifyBody?: string;
}

export interface HeartbeatStatus {
  enabled: boolean;
  intervalMinutes: number;
  decisionTier: DecisionTier;
  agentId: string | null;
  running: boolean;
  lastCheckAt: string | null;
  lastOutcome: HeartbeatOutcome;
  lastActionAt: string | null;
  lastSummary: string | null;
  lastRunId: string | null;
  nextCheckAt: string | null;
}

export function isInQuietHours(hour: number, start?: number | null, end?: number | null): boolean {
  if (start == null || end == null || start === end) return false;
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

export function parseHeartbeatTriage(raw: string): HeartbeatTriage | null {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as {
      action?: unknown;
      reason?: unknown;
      task?: unknown;
      notifyTitle?: unknown;
      notifyBody?: unknown;
    };
    const action = parsed.action === 'notify' || parsed.action === 'wake' ? parsed.action : parsed.action === 'noop' ? 'noop' : null;
    if (!action) return null;
    const reason = String(parsed.reason ?? '').trim().slice(0, 300) || (action === 'noop' ? 'Nothing needs attention.' : 'Action recommended.');
    return {
      action,
      reason,
      ...(typeof parsed.task === 'string' && parsed.task.trim() ? { task: parsed.task.trim().slice(0, 1200) } : {}),
      ...(typeof parsed.notifyTitle === 'string' && parsed.notifyTitle.trim() ? { notifyTitle: parsed.notifyTitle.trim().slice(0, 100) } : {}),
      ...(typeof parsed.notifyBody === 'string' && parsed.notifyBody.trim() ? { notifyBody: parsed.notifyBody.trim().slice(0, 600) } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Proactive OpenClaw-style idle Heartbeat loop:
 * Periodically wakes on a cheap local fast model while the GPU/slots are idle, evaluates GOALS.md + HEARTBEAT.md
 * against AUTONOMY.md + TASTE.md, and either stays quiet, notifies, or triggers an autonomous background run
 * constrained by decisionTier ('observe' | 'draft' | 'act').
 */
export class HeartbeatLoop {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastCheckMs = 0;
  private lastCheckAt: string | null = null;
  private lastOutcome: HeartbeatOutcome = 'never';
  private lastActionAt: string | null = null;
  private lastSummary: string | null = null;
  private lastRunId: string | null = null;

  constructor(private readonly opts: {
    store: Store;
    engine: Engine;
    bus: Bus;
    dataDir: string;
    fetchImpl: typeof fetch;
    providerOverride?: (model: ModelRow) => ModelProvider;
  }) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick({ force: false });
    }, 60_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  status(): HeartbeatStatus {
    const hb = this.opts.store.getSettings().heartbeat ?? { enabled: false, intervalMinutes: 45, decisionTier: 'draft' as DecisionTier, agentId: null };
    const nextCheckAt = hb.enabled
      ? new Date((this.lastCheckMs || Date.now()) + hb.intervalMinutes * 60_000).toISOString()
      : null;
    return {
      enabled: hb.enabled,
      intervalMinutes: hb.intervalMinutes,
      decisionTier: hb.decisionTier,
      agentId: hb.agentId ?? null,
      running: this.running,
      lastCheckAt: this.lastCheckAt,
      lastOutcome: this.lastOutcome,
      lastActionAt: this.lastActionAt,
      lastSummary: this.lastSummary,
      lastRunId: this.lastRunId,
      nextCheckAt,
    };
  }

  private async isLlamaSlotBusy(): Promise<boolean> {
    if (process.env.VITEST && this.opts.fetchImpl === fetch) return false;
    const providers = this.opts.store.listProviders().filter((p) => p.enabled && p.baseUrl && (isLlamaServerProvider(p) || isUncensoredProvider(p)));
    for (const p of providers) {
      const root = p.baseUrl!.replace(/\/+$/, '').replace(/\/v1\/?$/, '');
      try {
        const res = await this.opts.fetchImpl(`${root}/slots`, { signal: AbortSignal.timeout(1500) });
        if (!res.ok) continue;
        const slots = await res.json() as { is_processing?: boolean }[];
        if (Array.isArray(slots) && slots.some((s) => s.is_processing)) return true;
      } catch {
        // Unreachable daemon is not busy.
      }
    }
    return false;
  }

  private pickTriageModel(): ModelRow | undefined {
    const fast = this.opts.engine.autonomy.pickHelperModel('fast');
    if (fast) {
      const prov = this.opts.store.getProvider(fast.providerId);
      if (!prov || (!isLlamaServerProvider(prov) && !isUncensoredProvider(prov))) return fast;
    }
    if (this.opts.providerOverride) {
      return this.opts.store.listModels().find((m) => m.enabled && !isNonChatModel(m));
    }
    return undefined;
  }

  private resolveTargetAgent(preferredId?: string | null) {
    const ownerAgents = this.opts.store.listAgents(OWNER_ID).filter((a) => !a.hidden);
    if (preferredId) {
      const explicit = ownerAgents.find((a) => a.id === preferredId);
      if (explicit) return explicit;
    }
    return ownerAgents.find((a) => /coder|assistant/i.test(a.name)) || ownerAgents[0] || this.opts.store.listAgents(OWNER_ID)[0];
  }

  async tick(options: { force?: boolean } = {}): Promise<HeartbeatStatus> {
    if (this.running) return this.status();
    const force = Boolean(options.force);
    const settings = this.opts.store.getSettings();
    const hb = settings.heartbeat ?? { enabled: false, intervalMinutes: 45, decisionTier: 'draft' as DecisionTier, agentId: null };
    if (!force && !hb.enabled) return this.status();

    const nowMs = Date.now();
    if (!force && this.lastCheckMs > 0 && nowMs - this.lastCheckMs < hb.intervalMinutes * 60_000) {
      return this.status();
    }

    this.running = true;
    try {
      this.lastCheckMs = nowMs;
      this.lastCheckAt = new Date(nowMs).toISOString();

      if (settings.killed) {
        this.lastOutcome = 'killed';
        this.lastSummary = 'Kill switch is enabled.';
        return this.status();
      }
      if (!force && isInQuietHours(new Date(nowMs).getHours(), hb.quietHoursStart, hb.quietHoursEnd)) {
        this.lastOutcome = 'quiet-hours';
        this.lastSummary = 'Skipped during quiet hours.';
        return this.status();
      }
      if (this.opts.engine.busyRuns() > 0) {
        this.lastOutcome = 'busy';
        this.lastSummary = 'Skipped: active run in progress.';
        return this.status();
      }
      if (await this.isLlamaSlotBusy()) {
        this.lastOutcome = 'gpu-busy';
        this.lastSummary = 'Skipped: llama-server slot is active.';
        return this.status();
      }

      const goals = readSharedBrainFile(this.opts.store, OWNER_ID, 'goals', this.opts.dataDir);
      const heartbeatList = readSharedBrainFile(this.opts.store, OWNER_ID, 'heartbeat', this.opts.dataDir);
      if (!goals.trim() && !heartbeatList.trim()) {
        this.lastOutcome = 'empty';
        this.lastSummary = 'No GOALS.md or HEARTBEAT.md items configured.';
        return this.status();
      }

      const fastModel = this.pickTriageModel();
      const fastProvRow = fastModel ? this.opts.store.getProvider(fastModel.providerId) : undefined;
      if (!fastModel || !fastProvRow) {
        this.lastOutcome = 'no-fast-model';
        this.lastSummary = 'No idle fast model available for triage.';
        return this.status();
      }

      const autonomy = readSharedBrainFile(this.opts.store, OWNER_ID, 'autonomy', this.opts.dataDir);
      const taste = readSharedBrainFile(this.opts.store, OWNER_ID, 'taste', this.opts.dataDir);
      const digest = [
        `CURRENT TIME: ${this.lastCheckAt}`,
        `DECISION TIER: ${hb.decisionTier}`,
        goals.trim() ? `GOALS.md:\n${goals.trim()}` : '',
        heartbeatList.trim() ? `HEARTBEAT.md:\n${heartbeatList.trim()}` : '',
        autonomy.trim() ? `AUTONOMY.md:\n${autonomy.trim()}` : '',
        taste.trim() ? `TASTE.md:\n${taste.trim().slice(0, 700)}` : '',
        this.lastSummary ? `LAST CHECK OUTCOME (${this.lastOutcome}): ${this.lastSummary}` : '',
      ].filter(Boolean).join('\n\n');

      const provider = this.opts.providerOverride
        ? this.opts.providerOverride(fastModel)
        : providerFor(fastModel, fastProvRow, this.opts.fetchImpl);

      let raw = '';
      for await (const ev of provider.complete({
        model: fastModel.apiName,
        signal: AbortSignal.timeout(15_000),
        noThink: true,
        keepAlive: '45s',
        numCtx: 8192,
        maxTokens: 320,
        messages: [
          {
            role: 'system',
            content: 'You are the proactive idle Heartbeat monitor for local-agent. Evaluate GOALS.md and HEARTBEAT.md against AUTONOMY.md and current time. Respond ONLY with valid JSON: {"action":"noop"|"notify"|"wake","reason":"...","task":"...","notifyTitle":"...","notifyBody":"..."}. Pick "noop" unless something clearly needs checking, drafting, monitoring, or reporting now. Pick "notify" for lightweight reminders or when DECISION TIER is "observe". Pick "wake" only when running an agent task autonomously is worthwhile and allowed by DECISION TIER ("draft" or "act") + AUTONOMY.md.',
          },
          { role: 'user', content: digest },
        ],
      })) {
        if (ev.type === 'token') raw += ev.text;
      }

      const triage = parseHeartbeatTriage(raw);
      if (!triage || triage.action === 'noop') {
        this.lastOutcome = 'noop';
        this.lastSummary = triage?.reason || 'Nothing needs action.';
        return this.status();
      }

      if (triage.action === 'notify' || hb.decisionTier === 'observe' || settings.readOnly) {
        const title = triage.notifyTitle || 'Heartbeat';
        const message = triage.notifyBody || triage.reason;
        this.lastOutcome = 'notified';
        this.lastActionAt = now();
        this.lastSummary = message.slice(0, 220);
        this.opts.bus.publish({ type: 'heartbeat', title, message });
        this.opts.store.addLog('info', `Heartbeat notify: ${title} — ${this.lastSummary}`, undefined, 'heartbeat');
        return this.status();
      }

      const agent = this.resolveTargetAgent(hb.agentId);
      if (!agent) {
        this.lastOutcome = 'error';
        this.lastSummary = 'No persona found to wake.';
        return this.status();
      }

      const existingSession = this.opts.store.listSessions(OWNER_ID)
        .find((s) => !s.archived && s.agentId === agent.id && s.title === 'Proactive Heartbeat');
      const session = existingSession || this.opts.store.createSession({
        agentId: agent.id,
        ownerId: OWNER_ID,
        title: 'Proactive Heartbeat',
      });
      if (this.opts.engine.sessionBusy(session.id)) {
        this.lastOutcome = 'busy';
        this.lastSummary = 'Proactive Heartbeat session is already active.';
        return this.status();
      }

      const taskText = triage.task || triage.reason;
      const tierInstruction = hb.decisionTier === 'draft'
        ? 'Decision tier is DRAFT: investigate, monitor, write drafts, or make verified changes on a feature branch without external side effects or merging to main.'
        : 'Decision tier is ACT: execute autonomously within AUTONOMY.md and ask approval only for high-risk actions.';
      const wakePrompt = [
        `[Proactive Heartbeat — ${hb.decisionTier.toUpperCase()}]`,
        taskText,
        '',
        tierInstruction,
        autonomy.trim() ? `AUTONOMY.md:\n${autonomy.trim()}` : '',
        'If after inspecting the workspace/sources nothing actually needs action or reporting, reply ONLY with "HEARTBEAT_OK".',
      ].filter(Boolean).join('\n\n');

      const startedRun = await this.opts.engine.startTurn({
        sessionId: session.id,
        agentId: agent.id,
        content: wakePrompt,
        background: true,
        onDone: (finishedRun) => {
          const reply = this.opts.store.listMessages(session.id)
            .filter((m) => m.runId === finishedRun.id && m.role === 'assistant' && m.content.trim())
            .at(-1)?.content ?? '';
          const trimmed = reply.trim();
          if (trimmed && !/^\s*(HEARTBEAT_OK|NO_ALERT)\b/i.test(trimmed)) {
            const title = triage.notifyTitle || 'Proactive update';
            this.lastActionAt = now();
            this.lastSummary = trimmed.slice(0, 220);
            this.opts.bus.publish({
              type: 'heartbeat',
              title,
              message: trimmed.slice(0, 480),
              sessionId: session.id,
              runId: finishedRun.id,
            });
          } else {
            this.lastOutcome = 'noop';
            this.lastSummary = 'Checked quietly (HEARTBEAT_OK).';
          }
        },
      });

      this.lastOutcome = 'woke';
      this.lastRunId = startedRun.id;
      this.lastActionAt = now();
      this.lastSummary = taskText.slice(0, 220);
      this.opts.store.addLog('info', `Heartbeat woke ${agent.name} (${startedRun.id}, tier=${hb.decisionTier}): ${this.lastSummary}`, undefined, 'heartbeat');
      return this.status();
    } catch (error) {
      this.lastOutcome = 'error';
      this.lastSummary = error instanceof Error ? error.message.slice(0, 200) : 'Heartbeat check failed';
      this.opts.store.addLog('warn', `Heartbeat error: ${this.lastSummary}`, undefined, 'heartbeat');
      return this.status();
    } finally {
      this.running = false;
    }
  }
}
