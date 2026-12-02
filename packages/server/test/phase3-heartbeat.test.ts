import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatMessage, ToolCall } from '@local-agent/shared';
import { buildApp } from '../src/app.js';
import { mergeBrainBullets, parseDistillJson } from '../src/distill.js';
import { isInQuietHours, parseHeartbeatTriage } from '../src/heartbeat.js';
import { brainDir, memoryBrief } from '../src/learning.js';
import { falseSuccess } from '../src/monitor.js';
import type { ModelProvider } from '../src/providers.js';
import { unverifiedEdits } from '../src/recovery.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-p3-'));
  dirs.push(dir);
  return dir;
};
const pw = (tag: string) => ['fixture', tag, '33'].join('-');

class ScriptProvider implements ModelProvider {
  steps: { text?: string; toolCalls?: ToolCall[] }[] = [];
  async *complete(_req: { messages: ChatMessage[] }) {
    const step = this.steps.shift() ?? { text: 'Done.' };
    if (step.text) yield { type: 'token' as const, text: step.text };
    yield {
      type: 'done' as const,
      finishReason: step.toolCalls?.length ? 'tool_calls' : 'stop',
      toolCalls: step.toolCalls,
      usage: { inputTokens: 8, outputTokens: 8 },
    };
  }
}

async function waitFor(check: () => boolean, ms = 5000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out');
}

describe('Phase 3: GOALS/HEARTBEAT/AUTONOMY Brain, Idle HeartbeatLoop, Decision Tiers & Run-Audit Fixes', () => {
  it('supports GOALS.md, HEARTBEAT.md, and AUTONOMY.md in shared Brain and keeps HEARTBEAT out of normal chat prompts', async () => {
    const dir = tmp();
    const built = await buildApp({ dataDir: dir, startScheduler: false, serveWeb: false });
    const setupRes = await built.app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'asaf', password: pw('owner') } });
    const cookies = { la_session: setupRes.cookies.find((c) => c.name === 'la_session')!.value };

    await built.app.inject({ method: 'PUT', url: '/api/brain/goals', cookies, payload: { content: '- Monitor SSD deals under 400 NIS' } });
    await built.app.inject({ method: 'PUT', url: '/api/brain/heartbeat', cookies, payload: { content: '- Check repo test health daily' } });
    await built.app.inject({ method: 'PUT', url: '/api/brain/autonomy', cookies, payload: { content: '- Work on branches automatically; ask before push' } });

    const listRes = await built.app.inject({ method: 'GET', url: '/api/brain', cookies });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().files.map((f: { kind: string }) => f.kind)).toEqual(['user', 'taste', 'lessons', 'goals', 'heartbeat', 'autonomy']);
    expect(fs.readFileSync(path.join(brainDir(dir), 'GOALS.md'), 'utf8')).toContain('Monitor SSD deals');
    expect(fs.readFileSync(path.join(brainDir(dir), 'HEARTBEAT.md'), 'utf8')).toContain('Check repo test health');
    expect(fs.readFileSync(path.join(brainDir(dir), 'AUTONOMY.md'), 'utf8')).toContain('Work on branches');

    const agent = (await built.app.inject({
      method: 'POST',
      url: '/api/agents',
      cookies,
      payload: { name: 'Coder', systemPrompt: 'Code.', toolAllowlist: ['read_file'], modelId: 'model_rehearsal' },
    })).json().agent as { id: string; ownerId: string };

    const brief = memoryBrief(built.store, agent.id, { ownerId: agent.ownerId, dataDir: dir });
    expect(brief.startsWith('\n\nYour memory files')).toBe(true);
    expect(brief).toContain('## GOALS');
    expect(brief).toContain('## AUTONOMY');
    expect(brief).not.toContain('## HEARTBEAT');

    await built.app.close();
  });

  it('validates parseHeartbeatTriage and isInQuietHours helpers', () => {
    expect(parseHeartbeatTriage('not json')).toBeNull();
    expect(parseHeartbeatTriage('prefix {"action":"wake","reason":"New release available","task":"Check changelog"} suffix')).toEqual({
      action: 'wake',
      reason: 'New release available',
      task: 'Check changelog',
    });
    expect(parseHeartbeatTriage('{"action":"notify","reason":"Disk low","notifyTitle":"Alert"}')).toEqual({
      action: 'notify',
      reason: 'Disk low',
      notifyTitle: 'Alert',
    });
    expect(isInQuietHours(23, 22, 7)).toBe(true);
    expect(isInQuietHours(3, 22, 7)).toBe(true);
    expect(isInQuietHours(14, 22, 7)).toBe(false);
    expect(isInQuietHours(14, 10, 18)).toBe(true);
    expect(isInQuietHours(20, 10, 18)).toBe(false);
  });

  it('respects idle GPU slot guard, observe vs draft decision tiers, quiet HEARTBEAT_OK, and owner-only HTTP routes', async () => {
    const dir = tmp();
    const provider = new ScriptProvider();
    let gpuBusy = true;
    const mockFetch: typeof fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/slots')) {
        return new Response(JSON.stringify([{ id: 0, is_processing: gpuBusy }]), { status: 200 });
      }
      return new Response('ok', { status: 200 });
    }) as typeof fetch;

    const built = await buildApp({
      dataDir: dir,
      startScheduler: false,
      serveWeb: false,
      fetchImpl: mockFetch,
      providerOverride: () => provider as unknown as ModelProvider,
    });
    const cookie = (res: { cookies: { name: string; value: string }[] }) => ({
      la_session: res.cookies.find((c) => c.name === 'la_session')!.value,
    });
    const owner = cookie(await built.app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'asaf', password: pw('owner') } }));
    await built.app.inject({ method: 'POST', url: '/api/members', cookies: owner, payload: { username: 'noa', displayName: 'Noa', password: pw('member') } });
    const member = cookie(await built.app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'noa', password: pw('member') } }));

    // Member cannot read/trigger heartbeat endpoints
    expect((await built.app.inject({ method: 'GET', url: '/api/heartbeat/status', cookies: member })).statusCode).toBe(403);
    expect((await built.app.inject({ method: 'POST', url: '/api/heartbeat/run', cookies: member })).statusCode).toBe(403);

    // Seed llama-server provider to verify idle slot guard + a coder agent
    built.store.db.prepare(`INSERT OR REPLACE INTO providers (id, kind, name, base_url, api_key_env, enabled, created_at) VALUES ('prov_llama', 'openai_compat', 'llama-server', 'http://127.0.0.1:8080/v1', NULL, 1, datetime('now'))`).run();
    await built.app.inject({
      method: 'POST',
      url: '/api/agents',
      cookies: owner,
      payload: { name: 'Coder', systemPrompt: 'Code.', toolAllowlist: ['read_file'], modelId: 'model_rehearsal' },
    });

    // Empty GOALS/HEARTBEAT -> skips once GPU is idle
    const busEvents: { type: string; title?: string; message?: string }[] = [];
    built.bus.subscribeAll((ev) => {
      if (ev.type === 'heartbeat') busEvents.push(ev as { type: string; title?: string; message?: string });
    });

    // When disabled, unforced tick stays at 'never'
    const disabledStatus = await built.heartbeat.tick({ force: false });
    expect(disabledStatus.lastOutcome).toBe('never');

    // GPU busy blocks forced tick
    const busyRes = await built.app.inject({ method: 'POST', url: '/api/heartbeat/run', cookies: owner });
    expect(busyRes.statusCode).toBe(200);
    expect(busyRes.json().lastOutcome).toBe('gpu-busy');

    // GPU idle + empty GOALS -> 'empty'
    gpuBusy = false;
    const emptyRes = await built.app.inject({ method: 'POST', url: '/api/heartbeat/run', cookies: owner });
    expect(emptyRes.json().lastOutcome).toBe('empty');

    // Set GOALS + decisionTier='observe': even if triage says 'wake', observe converts to 'notified' without spawning a run
    await built.app.inject({ method: 'PUT', url: '/api/brain/goals', cookies: owner, payload: { content: '- Monitor SSD deals under 400 NIS' } });
    await built.app.inject({ method: 'PATCH', url: '/api/settings', cookies: owner, payload: { heartbeat: { enabled: true, decisionTier: 'observe', intervalMinutes: 30 } } });
    provider.steps = [{ text: '{"action":"wake","reason":"SSD price dropped to 320 NIS","task":"Fetch link","notifyTitle":"SSD Deal"}' }];
    const obsRes = await built.app.inject({ method: 'POST', url: '/api/heartbeat/run', cookies: owner });
    expect(obsRes.json().lastOutcome).toBe('notified');
    expect(busEvents.some((e) => e.title === 'SSD Deal' && e.message?.includes('SSD price dropped'))).toBe(true);

    // decisionTier='draft': wakes persona in Proactive Heartbeat session and emits heartbeat event on non-HEARTBEAT_OK reply
    await built.app.inject({ method: 'PATCH', url: '/api/settings', cookies: owner, payload: { heartbeat: { decisionTier: 'draft' } } });
    provider.steps = [
      { text: '{"action":"wake","reason":"Build broken on main","task":"Inspect tests and open fix draft","notifyTitle":"Repo Fix Draft"}' },
      { text: 'Investigated failing unit test on branch fix/watchdog.' },
    ];
    const draftRes = await built.app.inject({ method: 'POST', url: '/api/heartbeat/run', cookies: owner });
    expect(draftRes.json().lastOutcome).toBe('woke');
    const runId = draftRes.json().lastRunId as string;
    await waitFor(() => built.store.getRun(runId)?.status === 'completed');
    expect(busEvents.some((e) => e.title === 'Repo Fix Draft' && e.message?.includes('branch fix/watchdog'))).toBe(true);

    // If woken persona concludes HEARTBEAT_OK, no alert is emitted
    const beforeCount = busEvents.length;
    provider.steps = [
      { text: '{"action":"wake","reason":"Recheck server","task":"Recheck health"}' },
      { text: 'HEARTBEAT_OK' },
    ];
    const quietWake = await built.heartbeat.tick({ force: true });
    expect(quietWake.lastRunId).toBeTruthy();
    await waitFor(() => built.store.getRun(quietWake.lastRunId!)?.status === 'completed');
    expect(busEvents.length).toBe(beforeCount);

    await built.app.close();
  });

  it('fixes distillation object/placeholder bugs, Markdown unverifiedEdits false positives, and create_file->apply_patch recovery', () => {
    // 1. distill.ts filters [object Object], "None", and extracts nested object fields cleanly
    const parsed = parseDistillJson(JSON.stringify({
      lessons: [{ text: 'Pass cwd instead of shell cd' }, 'None', {}],
      taste: ['none needed'],
      toolOpportunity: 'None',
    }));
    expect(parsed).toEqual({
      lessons: ['Pass cwd instead of shell cd'],
      taste: [],
      toolOpportunity: null,
    });
    const merged = mergeBrainBullets('', ['[object Object]', 'None', 'Real reusable lesson'], 1000, '2026-12-02');
    expect(merged.added).toEqual(['Real reusable lesson']);
    expect(merged.content).not.toContain('[object Object]');

    // 2. recovery.ts unverifiedEdits does NOT trigger on main.py mentioned inside a Markdown doc
    const mdSteps = [
      { kind: 'tool', name: 'create_file', status: 'completed', index: 0, input: { path: 'docs/API-SETUP-GUIDE.md', content: 'Run `python3 main.py --scan` to test.' } },
    ] as Parameters<typeof unverifiedEdits>[0];
    expect(unverifiedEdits(mdSteps)).toEqual([]);

    const pySteps = [
      { kind: 'tool', name: 'apply_patch', status: 'completed', index: 1, input: { path: 'src/main.py', patch: '--- a/src/main.py\n+++ b/src/main.py\n@@ -1 +1 @@\n-a\n+b' } },
    ] as Parameters<typeof unverifiedEdits>[0];
    expect(unverifiedEdits(pySteps)).toEqual(['src/main.py']);

    // 3. monitor.ts falseSuccess treats create_file -> apply_patch on the same task as recovered
    const editRecoverySteps = [
      { kind: 'tool', name: 'create_file', status: 'failed', index: 0, error: 'File already has 172 lines. Use apply_patch.', output: null },
      { kind: 'tool', name: 'apply_patch', status: 'completed', index: 1, error: null, output: 'Patched API-SETUP-GUIDE.md cleanly' },
    ];
    expect(falseSuccess(editRecoverySteps, 'Updated API-SETUP-GUIDE.md successfully.', 'completed').flagged).toBe(false);
  });
});
