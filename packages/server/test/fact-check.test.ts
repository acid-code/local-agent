import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatMessage, ToolCall } from '@local-agent/shared';
import { buildApp } from '../src/app.js';
import { runFastCritic } from '../src/critic.js';
import type { StepRow } from '../src/db.js';
import type { ModelProvider } from '../src/providers.js';
import { HONESTY_RULE, falseInability, hasUnverifiedExternalClaim, needsFreshWebCheck, recoveryHint } from '../src/recovery.js';
import { routeToolsWithFastModel } from '../src/tool-router.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function mkStep(partial: Partial<StepRow> & Pick<StepRow, 'kind' | 'name' | 'status'>): StepRow {
  return {
    id: `stp_${Math.random().toString(36).slice(2, 8)}`,
    runId: 'run_1',
    input: null,
    output: null,
    error: null,
    toolCallId: null,
    turn: 0,
    tokensIn: 0,
    tokensOut: 0,
    latencyMs: 0,
    costUsd: 0,
    startedAt: '2026-12-02T20:00:00Z',
    endedAt: '2026-12-02T20:00:01Z',
    ...partial,
  } as StepRow;
}

class ScriptProvider implements ModelProvider {
  steps: { text?: string; toolCalls?: ToolCall[] }[] = [];
  prompts: ChatMessage[][] = [];
  reqs: { keepAlive?: string | number; numCtx?: number }[] = [];
  async *complete(req: { messages: ChatMessage[]; keepAlive?: string | number; numCtx?: number }) {
    this.prompts.push(req.messages);
    this.reqs.push({ keepAlive: req.keepAlive, numCtx: req.numCtx });
    const step = this.steps.shift() ?? { text: 'ok' };
    if (step.text) yield { type: 'token' as const, text: step.text };
    yield {
      type: 'done' as const,
      finishReason: step.toolCalls?.length ? 'tool_calls' : 'stop',
      toolCalls: step.toolCalls,
      usage: { inputTokens: 5, outputTokens: 5 },
    };
  }
}

describe('proactive fact-checking & freshness', () => {
  it('includes epistemic verification guidance in HONESTY_RULE', () => {
    expect(HONESTY_RULE).toMatch(/Never trust training memory/i);
    expect(HONESTY_RULE).toMatch(/web_search/i);
  });

  it('triggers needsFreshWebCheck for non-Researcher personas on time-sensitive/external prompts or unverified claims', () => {
    const enFresh = needsFreshWebCheck({
      userPrompt: 'What is the latest Polymarket CLOB API fee rate in 2026?',
      draftReply: 'The fee rate is 0 bps.',
      steps: [],
      availableTools: ['web_search', 'read_file'],
    });
    expect(enFresh?.reason).toMatch(/time-sensitive/i);
    expect(enFresh?.note).toMatch(/FACT-CHECK REQUIREMENT/);

    const heFresh = needsFreshWebCheck({
      userPrompt: 'מה המחיר העדכני של קופסת הקפסולות?',
      draftReply: 'המחיר הוא 100 ש״ח.',
      steps: [],
      availableTools: ['web_search'],
    });
    expect(heFresh?.reason).toMatch(/time-sensitive/i);

    const urlClaim = needsFreshWebCheck({
      userPrompt: 'Explain how the SDK configures retries.',
      draftReply: 'See the official docs at https://docs.polymarket.com/clob/retries for details.',
      steps: [mkStep({ kind: 'tool', name: 'read_file', status: 'completed', output: 'local readme content' })],
      availableTools: ['web_search', 'read_file'],
    });
    expect(urlClaim?.reason).toMatch(/external URL/);

    const memClaim = needsFreshWebCheck({
      userPrompt: 'Explain the rate limit behavior.',
      draftReply: 'As of 2026, the rate limit is 120 requests per minute.',
      steps: [],
      availableTools: ['web_search', 'shell'],
    });
    expect(memClaim?.reason).toMatch(/from memory/);
  });

  it('skips needsFreshWebCheck when web lookup already ran, on trivial/clock prompts, or pure local code work', () => {
    expect(needsFreshWebCheck({
      userPrompt: 'What is the latest Python release in 2026?',
      draftReply: 'Python 3.14 is the latest release per https://python.org/downloads.',
      steps: [mkStep({ kind: 'tool', name: 'web_search', status: 'completed', output: 'https://python.org/downloads' })],
      availableTools: ['web_search'],
    })).toBeNull();

    expect(needsFreshWebCheck({
      userPrompt: 'thanks!',
      draftReply: 'You are welcome!',
      steps: [],
      availableTools: ['web_search'],
    })).toBeNull();

    expect(needsFreshWebCheck({
      userPrompt: 'What time is it right now?',
      draftReply: 'It is 20:00 UTC.',
      steps: [],
      availableTools: ['web_search', 'time_now'],
    })).toBeNull();

    expect(needsFreshWebCheck({
      userPrompt: 'Fix the latest regression in packages/server/src/engine.ts',
      draftReply: 'Updated engine.ts and verified tests pass.',
      steps: [mkStep({ kind: 'tool', name: 'shell', status: 'completed', output: 'exit 0\npassed' })],
      availableTools: ['web_search', 'shell'],
    })).toBeNull();

    expect(needsFreshWebCheck({
      userPrompt: 'Check https://docs.example.org',
      draftReply: 'As of 2026, it uses v2.',
      steps: [],
      availableTools: ['read_file'],
    })).toBeNull();

    // URL backed by local file output does not count as fabricated external claim.
    expect(hasUnverifiedExternalClaim(
      'Configured webhook https://hooks.internal-partner.io/v1 per repo config.',
      [mkStep({ kind: 'tool', name: 'read_file', status: 'completed', output: 'url = "https://hooks.internal-partner.io/v1"' })],
    )).toBeNull();

    // Local/LAN/template URLs never trigger an external-URL web_search bounce.
    expect(hasUnverifiedExternalClaim('Open http://<your-server-ip>:8000/docs or http://192.168.1.50:8000/api', [])).toBeNull();
    expect(hasUnverifiedExternalClaim('Visit http://10.0.0.5:3000/status', [])).toBeNull();
    expect(falseInability("I can't automatically ping you in 10 minutes since each conversation turn is separate.", ['manage_routine'])?.tool).toBe('manage_routine');
  });

  it('adds official docs lookup hints to API and SDK breaking-change errors in recoveryHint', () => {
    expect(recoveryHint('shell', 'AttributeError: module "py_clob_client" has no attribute "create_order"')).toMatch(/call web_search for the current official docs/i);
    expect(recoveryHint('shell', 'TypeError: post() got an unexpected keyword argument "fee_rate_bps"')).toMatch(/call web_search for the current official docs/i);
    expect(recoveryHint('shell', 'HTTP 422 Unprocessable Entity from https://clob.polymarket.com/order')).toMatch(/call web_search for the current official docs/i);
    expect(recoveryHint('shell', 'HTTP status 404 from API endpoint https://api.service.io/v2/items')).toMatch(/call web_search for the current official docs/i);
    expect(recoveryHint('read_file', 'ENOENT: no such file or directory')).not.toMatch(/official docs\/changelog/i);
  });

  it('passes CURRENT DATE and WEB LOOKUPS to runFastCritic', async () => {
    const prov = new ScriptProvider();
    prov.steps = [{ text: '{"verdict":"revise","score":4,"blockers":["Verify fee rate via web_search"],"warnings":[]}' }];
    const steps = [mkStep({ kind: 'tool', name: 'read_file', status: 'completed', output: 'old code' })];
    const res = await runFastCritic({
      userRequest: 'Check current API pricing',
      steps,
      draftReply: 'Pricing starts at $20/mo.',
      todayIso: '2026-12-02',
      canWebSearch: true,
      provider: prov as unknown as ModelProvider,
      modelApiName: 'qwen3.5:4b',
    });
    expect(res.verdict).toBe('revise');
    const digest = String(prov.prompts[0]?.[1]?.content ?? '');
    expect(digest).toContain('CURRENT DATE: 2026-12-02');
    expect(digest).toContain('WEB LOOKUPS:\nnone (no online search or fetch was performed)');

    const prov2 = new ScriptProvider();
    prov2.steps = [{ text: '{"verdict":"pass","score":9,"blockers":[],"warnings":[]}' }];
    await runFastCritic({
      userRequest: 'Check current API pricing',
      steps: [mkStep({ kind: 'tool', name: 'web_search', status: 'completed', input: { query: 'polymarket fee 2026' } as never, output: '0 bps' })],
      draftReply: 'Fee is 0 bps.',
      todayIso: '2026-12-02',
      canWebSearch: true,
      provider: prov2 as unknown as ModelProvider,
      modelApiName: 'qwen3.5:4b',
    });
    const digest2 = String(prov2.prompts[0]?.[1]?.content ?? '');
    expect(digest2).toContain('WEB LOOKUPS:\n- web_search(polymarket fee 2026)');
    expect(prov.reqs[0]).toEqual({ keepAlive: '45s', numCtx: 8192 });

    const provRouter = new ScriptProvider();
    provRouter.steps = [{ text: '{"tools":["manage_routine"],"skills":[]}' }];
    await routeToolsWithFastModel({
      provider: provRouter as unknown as ModelProvider,
      modelApiName: 'qwen3.5:4b',
      request: 'check back in 10 minutes',
      workspaces: [],
      discoverable: [{ name: 'manage_routine', description: 'Check-ins', parameters: {}, mutates: () => true, approval: () => null, async execute() { return ''; } }],
      skills: [],
    });
    expect(provRouter.reqs[0]).toEqual({ keepAlive: '45s', numCtx: 4096 });
  });

  it('bounces a non-Researcher persona once to run web_search when answering a current question from memory', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-factcheck-'));
    dirs.push(dir);
    const provider = new ScriptProvider();
    const built = await buildApp({
      dataDir: dir,
      startScheduler: false,
      serveWeb: false,
      providerOverride: () => provider as unknown as ModelProvider,
    });
    const res = await built.app.inject({
      method: 'POST',
      url: '/api/setup',
      payload: { username: 'asaf', password: ['fixture', 'owner', '11'].join('-') },
    });
    const cookies = { la_session: res.cookies.find((item) => item.name === 'la_session')!.value };
    const agent = (await built.app.inject({
      method: 'POST',
      url: '/api/agents',
      cookies,
      payload: {
        name: 'CoderBot',
        systemPrompt: 'You are a pragmatic coder.',
        toolAllowlist: ['web_search', 'read_file'],
        modelId: 'model_rehearsal',
      },
    })).json().agent as { id: string; ownerId: string };
    const session = built.store.createSession({ agentId: agent.id, ownerId: agent.ownerId });

    provider.steps = [
      { text: 'Based on my knowledge, the Polymarket CLOB API fee rate in 2026 is 0.5%.' },
      { toolCalls: [{ id: 'ws1', name: 'web_search', arguments: JSON.stringify({ query: 'Polymarket CLOB API fee rate 2026' }) }] },
      { text: 'Checked online: maker fee is 0 bps per current docs.' },
    ];
    const run = await built.engine.startTurn({
      sessionId: session.id,
      agentId: agent.id,
      content: 'What is the latest Polymarket CLOB API fee rate in 2026?',
    });
    for (let i = 0; i < 200 && built.store.getRun(run.id)?.status === 'running'; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(built.store.getRun(run.id)?.status).toBe('completed');
    const steps = built.store.listSteps(run.id);
    expect(steps.some((s) => s.kind === 'contract' && s.name === 'auto-search')).toBe(true);
    expect(steps.some((s) => s.kind === 'tool' && s.name === 'web_search')).toBe(true);
    const msgs = built.store.listMessages(session.id);
    expect(msgs.at(-1)?.content).toContain('Checked online');
    await built.app.close();
  });
});
