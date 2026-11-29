import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { digestToolOutput, planContext, type ContextSourceMessage, type ChatMessage, type ToolCall, type ToolDefinition } from '@local-agent/shared';
import { buildApp } from '../src/app.js';
import type { ModelProvider } from '../src/providers.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

const base = { strategy: 'hierarchical+retrieval' as const, contextWindow: 32768, practicalBudget: 30000, outputReserve: 2048, system: 'sys', pinned: [], summaries: [], retrieved: [], tokenizer: 'approx' as const };
const fileBody = (lines: number) => Array.from({ length: lines }, (_, i) => `${i + 1}: ${i % 25 === 0 ? `export function f${i}() {` : `  const v${i} = compute(${i});`}`).join('\n');

function history(): ContextSourceMessage[] {
  const out: ContextSourceMessage[] = [];
  for (let i = 0; i < 6; i += 1) out.push({ id: `old_u${i}`, role: 'user', content: `old question ${i}` }, { id: `old_a${i}`, role: 'assistant', content: `old answer ${i}` });
  out.push({ id: 'u', role: 'user', content: 'migrate storage to R2' });
  for (let i = 0; i < 10; i += 1) out.push({ id: `a${i}`, role: 'assistant', content: '' }, { id: `t${i}`, role: 'tool', content: i === 0 ? fileBody(400) : `result ${i}` });
  return out;
}

describe('run-aware context planning', () => {
  it('keeps every message of the current run (the old window kept only the last 14)', () => {
    const messages = history();
    const runIds = messages.slice(12).map((m) => m.id);
    const plan = planContext({ ...base, messages, run: { messageIds: runIds } });
    const ids = plan.recent.map((m) => m.id);
    for (const id of runIds) expect(ids).toContain(id);
    expect(ids.indexOf('u')).toBeLessThan(ids.indexOf('t9'));
  });

  it('keeps a long tool result of this run whole instead of cutting it at 4,000 characters', () => {
    const messages = history();
    const plan = planContext({ ...base, messages, run: { messageIds: messages.slice(12).map((m) => m.id) } });
    const t0 = plan.recent.find((m) => m.id === 't0')!;
    expect(t0.content.length).toBeGreaterThan(8000);
    expect(t0.content).toContain('400:');
  });

  it('turns the oldest tool results into digests when the run outgrows the budget, and keeps them digests', () => {
    const messages: ContextSourceMessage[] = [{ id: 'u', role: 'user', content: 'read all files' }];
    for (let i = 0; i < 6; i += 1) messages.push({ id: `a${i}`, role: 'assistant', content: '' }, { id: `t${i}`, role: 'tool', content: fileBody(300) });
    const small = { ...base, practicalBudget: 12000 };
    const first = planContext({ ...small, messages, run: { messageIds: messages.map((m) => m.id) } });
    expect(first.digestIds!.length).toBeGreaterThan(0);
    expect(first.digestIds).not.toContain('t5');
    const digested = first.recent.find((m) => m.id === first.digestIds![0])!;
    expect(digested.content).toMatch(/digest: .* not shown; outline of the hidden part/);
    expect(digested.content).toMatch(/export function f\d+/);
    expect(digested.content).toContain(`read_output message=${first.digestIds![0]}`);
    // The next step, with one more small result, renders the same earlier messages byte for byte.
    const next = planContext({ ...small, messages: [...messages, { id: 'a6', role: 'assistant', content: '' }, { id: 't6', role: 'tool', content: 'ok' }], run: { messageIds: [...messages.map((m) => m.id), 'a6', 't6'], digestIds: first.digestIds, historyFloorId: first.historyFloorId } });
    expect(next.recent.slice(0, first.recent.length)).toEqual(first.recent);
  });

  it('fixes the oldest history message for the run, so later steps do not shift the prefix', () => {
    const messages = history();
    const runIds = messages.slice(12, 14).map((m) => m.id);
    const first = planContext({ ...base, messages: messages.slice(0, 14), run: { messageIds: runIds } });
    expect(first.historyFloorId).toBe('old_u0');
    const later = planContext({ ...base, messages, run: { messageIds: messages.slice(12).map((m) => m.id), historyFloorId: first.historyFloorId } });
    expect(later.recent[0]!.id).toBe('old_u0');
    const none = planContext({ ...base, messages, run: { messageIds: messages.slice(12).map((m) => m.id), historyFloorId: '' } });
    expect(none.recent[0]!.id).toBe('u');
  });

  it('never opens the history with a tool result whose call was cut off', () => {
    const messages: ContextSourceMessage[] = [
      { id: 'a_old', role: 'assistant', content: 'x'.repeat(200_000) },
      { id: 't_old', role: 'tool', content: 'old result' },
      { id: 'u', role: 'user', content: 'next' },
    ];
    const plan = planContext({ ...base, messages, run: { messageIds: ['u'] } });
    expect(plan.recent[0]!.role).not.toBe('tool');
  });

  it('digests keep the head, an outline and the tail', () => {
    const text = fileBody(500);
    const digest = digestToolOutput(text, 'msg_1');
    expect(digest.length).toBeLessThan(5000);
    expect(digest.startsWith('1: export function f0')).toBe(true);
    expect(digest).toContain('500:');
  });
});

class Recorder implements ModelProvider {
  steps: ({ text?: string; toolCalls?: ToolCall[]; thinking?: string; onCall?: () => void } | ((callIndex: number) => { text?: string; toolCalls?: ToolCall[]; thinking?: string }))[] = [];
  calls: ChatMessage[][] = [];
  tools: string[][] = [];
  async *complete(req: { messages: ChatMessage[]; tools?: ToolDefinition[] }) {
    const idx = this.calls.length;
    this.calls.push(JSON.parse(JSON.stringify(req.messages)));
    this.tools.push((req.tools ?? []).map((t) => t.name));
    const entry = this.steps.shift();
    const step = typeof entry === 'function' ? entry(idx) : (entry ?? { text: 'ok' });
    if (typeof entry !== 'function') entry?.onCall?.();
    if (step.thinking) yield { type: 'thinking' as const, text: step.thinking };
    if (step.text) yield { type: 'token' as const, text: step.text };
    yield { type: 'done' as const, finishReason: step.toolCalls?.length ? 'tool_calls' : 'stop', toolCalls: step.toolCalls, usage: { inputTokens: 5, outputTokens: 5 } };
  }
}

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-ctx-')); dirs.push(dir);
  const provider = new Recorder();
  const built = await buildApp({ dataDir: dir, startScheduler: false, serveWeb: false, providerOverride: () => provider as unknown as ModelProvider });
  // Treat the scripted model like llama-server (prompt-cache friendly).
  (built.engine as unknown as { cacheFriendly: () => boolean }).cacheFriendly = () => true;
  const res = await built.app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'asaf', password: ['fixture', 'owner', '12'].join('-') } });
  const cookies = { la_session: res.cookies.find((item) => item.name === 'la_session')!.value };
  const agent = (await built.app.inject({ method: 'POST', url: '/api/agents', cookies, payload: { name: 'Ada', systemPrompt: 'test', toolAllowlist: ['read_file'], modelId: 'model_rehearsal' } })).json().agent as { id: string; ownerId: string };
  const session = built.store.createSession({ agentId: agent.id, ownerId: agent.ownerId });
  fs.writeFileSync(path.join(built.store.getAgent(agent.id)!.workspacePath, 'notes.txt'), 'hello');
  return { ...built, provider, agent, session };
}
async function waitFor(check: () => boolean, ms = 8000) {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (check()) return; await new Promise((resolve) => setTimeout(resolve, 20)); }
  throw new Error('timed out');
}

describe('append-only prompt for cache-friendly models', () => {
  it('each step only appends: earlier messages are byte-identical, notes are pinned once, reasoning goes back', async () => {
    const built = await setup();
    const read = (id: string, file: string): ToolCall => ({ id, name: 'read_file', arguments: JSON.stringify({ path: file }) });
    built.provider.steps = [
      { thinking: 'Read notes first.', toolCalls: [read('c1', 'notes.txt')] },
      { toolCalls: [read('c2', 'missing.txt')] },
      { text: 'Done! Everything worked.' },
      { text: 'I read notes.txt, but missing.txt does not exist.' },
    ];
    const row = await built.engine.startTurn({ sessionId: built.session.id, agentId: built.agent.id, content: 'read notes.txt and missing.txt' });
    await waitFor(() => ['completed', 'failed'].includes(built.store.getRun(row.id)?.status ?? ''));
    expect(built.store.getRun(row.id)!.status).toBe('completed');
    const calls = built.provider.calls;
    expect(calls.length).toBe(4);
    for (let i = 1; i < calls.length; i += 1) {
      const prev = calls[i - 1]!;
      const cur = calls[i]!;
      // Everything the previous call sent comes back unchanged, except that a pinned note may be appended to its last message.
      expect(cur.slice(0, prev.length - 1)).toEqual(prev.slice(0, -1));
      expect(cur[prev.length - 1]!.content.startsWith(prev.at(-1)!.content)).toBe(true);
    }
    const last = calls.at(-1)!;
    expect(last.filter((m) => /CHECK BEFORE ANSWERING/.test(m.content)).length).toBe(1);
    expect(last.find((m) => m.role === 'assistant' && m.toolCalls?.[0]?.id === 'c1')!.reasoning).toBe('Read notes first.');
    await built.app.close();
  });

  it('preserves prefix, reasoning, and tools when mid-run steering arrives on cache-friendly models', async () => {
    const built = await setup();
    const read = (id: string, file: string): ToolCall => ({ id, name: 'read_file', arguments: JSON.stringify({ path: file }) });
    let activeRunId = '';
    let steered = false;
    built.provider.steps = [
      {
        thinking: 'Checking notes first.',
        toolCalls: [read('c1', 'notes.txt')],
        onCall: () => {
          if (steered) return;
          steered = true;
          const active = built.store.listSessionRuns(built.session.id, 4).find((r) => ['running', 'paused'].includes(r.status));
          if (active) {
            activeRunId = active.id;
            built.engine.steer(active.id, 'make a slides presentation — actually it is a mini pc');
          }
        },
      },
      { text: 'Understood, it is a mini PC.' },
    ];
    const row = await built.engine.startTurn({ sessionId: built.session.id, agentId: built.agent.id, content: 'check notes.txt' });
    await waitFor(() => ['completed', 'failed'].includes(built.store.getRun(row.id)?.status ?? ''));
    expect(built.store.getRun(row.id)!.status).toBe('completed');
    expect(activeRunId).toBe(row.id);
    expect(built.provider.calls.length).toBe(2);
    // Token-0 tools list must stay identical (no mid-run seedTools mutation).
    expect(built.provider.tools[1]).toEqual(built.provider.tools[0]);
    // Prefix from Turn 0 must remain byte-identical at the front of Turn 1.
    const prev = built.provider.calls[0]!;
    const cur = built.provider.calls[1]!;
    expect(cur.slice(0, prev.length)).toEqual(prev);
    // Prior assistant reasoning stays intact and steering arrives once via <note>, not as a mid-run user turn.
    const priorAssistant = cur.find((m) => m.role === 'assistant' && m.toolCalls?.[0]?.id === 'c1')!;
    expect(priorAssistant.reasoning).toBe('Checking notes first.');
    const userMessagesInPrompt = cur.filter((m) => m.role === 'user');
    expect(userMessagesInPrompt.length).toBe(1);
    const steerNotes = cur.filter((m) => m.content.includes('actually it is a mini pc'));
    expect(steerNotes.length).toBe(1);
    expect(steerNotes[0]!.role).toBe('tool');
    expect(steerNotes[0]!.content).toContain('<note>');
    // The UI/DB still preserves the user's steering message.
    const dbSteer = built.store.listMessages(built.session.id).find((m) => m.routingNote === 'Steering');
    expect(dbSteer?.content).toBe('make a slides presentation — actually it is a mini pc');
    await built.app.close();
  });

  it('keeps summarized-chat historyFloorId pinned across Turn 0 and Turn 1', async () => {
    const built = await setup();
    const m1 = built.store.insertMessage({ sessionId: built.session.id, role: 'user', content: 'old q1', toolCallId: null, toolName: null, toolCalls: null, agentId: built.agent.id, runId: null, imageUrl: null, routingNote: null });
    const m2 = built.store.insertMessage({ sessionId: built.session.id, role: 'assistant', content: 'old a1', toolCallId: null, toolName: null, toolCalls: null, agentId: built.agent.id, runId: null, imageUrl: null, routingNote: null });
    const m3 = built.store.insertMessage({ sessionId: built.session.id, role: 'user', content: 'old q2', toolCallId: null, toolName: null, toolCalls: null, agentId: built.agent.id, runId: null, imageUrl: null, routingNote: null });
    const m4 = built.store.insertMessage({ sessionId: built.session.id, role: 'assistant', content: 'old a2', toolCallId: null, toolName: null, toolCalls: null, agentId: built.agent.id, runId: null, imageUrl: null, routingNote: null });
    const m5 = built.store.insertMessage({ sessionId: built.session.id, role: 'user', content: 'old q3', toolCallId: null, toolName: null, toolCalls: null, agentId: built.agent.id, runId: null, imageUrl: null, routingNote: null });
    built.store.insertMessage({ sessionId: built.session.id, role: 'assistant', content: 'old a3', toolCallId: null, toolName: null, toolCalls: null, agentId: built.agent.id, runId: null, imageUrl: null, routingNote: null });
    // Cover m1..m4 so Turn 0's tailStart (last 4 messages) starts inside the covered range (at m4).
    built.store.addSummary({ sessionId: built.session.id, level: 2, version: 1, content: 'Prior summary', covers: [m1.id, m2.id, m3.id, m4.id], foldedInto: null, tokenEstimate: 10 });
    void m5;
    const read = (id: string, file: string): ToolCall => ({ id, name: 'read_file', arguments: JSON.stringify({ path: file }) });
    built.provider.steps = [
      { thinking: 'Read notes.', toolCalls: [read('c1', 'notes.txt')] },
      { text: 'All done.' },
    ];
    const row = await built.engine.startTurn({ sessionId: built.session.id, agentId: built.agent.id, content: 'read notes again' });
    await waitFor(() => ['completed', 'failed'].includes(built.store.getRun(row.id)?.status ?? ''));
    expect(built.store.getRun(row.id)!.status).toBe('completed');
    expect(built.provider.calls.length).toBe(2);
    const prev = built.provider.calls[0]!;
    const cur = built.provider.calls[1]!;
    expect(cur[1]!.content).toBe(prev[1]!.content);
    expect(cur.slice(0, prev.length)).toEqual(prev);
    await built.app.close();
  });

  it('keeps the token-0 tool menu identical across consecutive runs in a cache-friendly session', async () => {
    const built = await setup();
    built.provider.steps = [{ text: 'First answer.' }, { text: 'Second answer.' }];
    const r1 = await built.engine.startTurn({ sessionId: built.session.id, agentId: built.agent.id, content: 'check prices online' });
    await waitFor(() => ['completed', 'failed'].includes(built.store.getRun(r1.id)?.status ?? ''));
    const r2 = await built.engine.startTurn({ sessionId: built.session.id, agentId: built.agent.id, content: 'make a slides presentation with fetch_image and shell' });
    await waitFor(() => ['completed', 'failed'].includes(built.store.getRun(r2.id)?.status ?? ''));
    expect(built.provider.tools.length).toBe(2);
    expect(built.provider.tools[1]).toEqual(built.provider.tools[0]);
    expect(built.provider.tools[0]).not.toContain('find_tools');
    expect(built.provider.tools[0]).toContain('make_slides');
    await built.app.close();
  });

  it('keeps prompt prefix (system, workspace context, historyFloorId, and raw tool outputs) byte-identical across consecutive runs past 60 messages', async () => {
    const built = await setup();
    // Give the model a larger test budget so 66 older messages + a 2600-char tool result fit cleanly without eviction.
    built.store.db.prepare('UPDATE models SET context_window = 65536, practical_budget = 32768 WHERE id = ?').run('model_rehearsal');
    // Seed an enabled skill so turnContext is populated.
    const { saveSkill } = await import('../src/skills.js');
    await saveSkill(
      built.store,
      path.resolve(built.store.getAgent(built.agent.id)!.workspacePath, '../..'),
      '---\nname: Cache Test Skill\ndescription: Skill used to populate turnContext.\n---\nFollow step 1.',
      'cache-test-skill',
    );
    // Insert 66 prior messages (> maxOlder = 60).
    for (let i = 0; i < 33; i += 1) {
      built.store.insertMessage({ sessionId: built.session.id, role: 'user', content: `old question ${i}`, toolCallId: null, toolName: null, toolCalls: null, agentId: built.agent.id, runId: null, imageUrl: null, routingNote: null });
      built.store.insertMessage({ sessionId: built.session.id, role: 'assistant', content: `old answer ${i}`, toolCallId: null, toolName: null, toolCalls: null, agentId: built.agent.id, runId: null, imageUrl: null, routingNote: null });
    }
    const longFile = Array.from({ length: 80 }, (_, idx) => `line ${idx + 1}: some deterministic source text padding to exceed 1800 chars`).join('\n');
    fs.writeFileSync(path.join(built.store.getAgent(built.agent.id)!.workspacePath, 'big.txt'), longFile);

    const read = (id: string, file: string): ToolCall => ({ id, name: 'read_file', arguments: JSON.stringify({ path: file }) });
    built.provider.steps = [
      { thinking: 'Reading big file.', toolCalls: [read('c1', 'big.txt')] },
      { text: 'Here is what big.txt contains.' },
      { text: 'Follow-up answer using the exact cached prefix.' },
    ];

    const r1 = await built.engine.startTurn({ sessionId: built.session.id, agentId: built.agent.id, content: 'Inspect big.txt first' });
    await waitFor(() => ['completed', 'failed'].includes(built.store.getRun(r1.id)?.status ?? ''));
    expect(built.store.getRun(r1.id)!.status).toBe('completed');

    const r2 = await built.engine.startTurn({ sessionId: built.session.id, agentId: built.agent.id, content: 'Can you summarize it faster?' });
    await waitFor(() => ['completed', 'failed'].includes(built.store.getRun(r2.id)?.status ?? ''));
    expect(built.store.getRun(r2.id)!.status).toBe('completed');

    expect(built.store.getRun(r2.id)!.cursor.historyFloorId).toBe(built.store.getRun(r1.id)!.cursor.historyFloorId);
    // calls[1] is Turn 1 of Run 1; calls[2] is Turn 0 of Run 2.
    const r1Last = built.provider.calls[1]!;
    const r2First = built.provider.calls[2]!;
    expect(r2First[0]).toEqual(r1Last[0]);
    expect(r2First[0]!.content).toContain('<workspace_context>');
    // Compare all messages of Run 1 up through the tool response byte-for-byte (user1 didn't shift <turn_context> and >1800-char tool output wasn't re-digested).
    for (let i = 0; i < r1Last.length; i += 1) {
      expect(r2First[i]!.role).toBe(r1Last[i]!.role);
      expect(r2First[i]!.content).toBe(r1Last[i]!.content);
      expect(r2First[i]!.toolCalls).toEqual(r1Last[i]!.toolCalls);
    }
    const toolMsg = r2First.find((m) => m.role === 'tool')!;
    expect(toolMsg.content).not.toContain('digest:');
    expect(toolMsg.content).toContain('line 80:');
    await built.app.close();
  });

  it('conserves earlier turns in a brand-new chat even when Run 1 saved historyFloorId as empty string', async () => {
    const built = await setup();
    built.provider.steps = [
      { text: 'Great idea for an Israeli bus alert app!' },
      { text: 'Yes, I can build that bus alert app now.' },
      { text: 'I will focus on Egged lines 480 and 405 first.' },
    ];

    const r1 = await built.engine.startTurn({ sessionId: built.session.id, agentId: built.agent.id, content: 'What do you think of a bus alert mobile app?' });
    await waitFor(() => ['completed', 'failed'].includes(built.store.getRun(r1.id)?.status ?? ''));
    expect(built.store.getRun(r1.id)!.status).toBe('completed');
    expect(built.store.getRun(r1.id)!.cursor.historyFloorId).toBe('');

    const r2 = await built.engine.startTurn({ sessionId: built.session.id, agentId: built.agent.id, content: 'Can you make the app?' });
    await waitFor(() => ['completed', 'failed'].includes(built.store.getRun(r2.id)?.status ?? ''));
    expect(built.store.getRun(r2.id)!.status).toBe('completed');

    const r3 = await built.engine.startTurn({ sessionId: built.session.id, agentId: built.agent.id, content: 'Start with Egged lines.' });
    await waitFor(() => ['completed', 'failed'].includes(built.store.getRun(r3.id)?.status ?? ''));
    expect(built.store.getRun(r3.id)!.status).toBe('completed');

    expect(built.provider.calls.length).toBe(3);
    const [c1, c2, c3] = built.provider.calls;
    expect(c2!.some((m) => m.role === 'user' && m.content.includes('bus alert mobile app'))).toBe(true);
    expect(c2!.some((m) => m.role === 'assistant' && m.content.includes('Israeli bus alert app'))).toBe(true);
    expect(c2!.slice(0, c1!.length)).toEqual(c1);
    expect(built.store.getRun(r2.id)!.cursor.historyFloorId).toBe(built.store.getRun(r1.id)!.cursor.userMessageId);

    expect(c3!.some((m) => m.role === 'user' && m.content.includes('bus alert mobile app'))).toBe(true);
    expect(c3!.some((m) => m.role === 'assistant' && m.content.includes('build that bus alert app now'))).toBe(true);
    expect(c3!.slice(0, c2!.length)).toEqual(c2);
    await built.app.close();
  });

  it('clamps Ollama helper budgetOverride to 8192 before deducting tool schemas', async () => {
    const built = await setup();
    built.store.upsertProvider({ id: 'prov_ollama', kind: 'openai_compat', name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', enabled: true });
    built.store.upsertModel({
      id: 'm_fast_8k', providerId: 'prov_ollama', name: 'qwen3.5:4b', apiName: 'qwen3.5:4b', profileId: 'p',
      tokenizer: 'approx', contextWindow: 8192, practicalBudget: 8192, strategy: 'rolling', sizeClass: 'small',
      local: true, modalities: ['text'], strengths: ['chat'], typicalQ4GiB: 3.4, priceIn: 0, priceOut: 0, notes: '',
      parameterSize: '4B', family: 'qwen3', source: 'discovered', embedding: false, freeTier: null, enabled: true,
    } as never);
    // Keep cacheFriendly false on Ollama helper just like production.
    (built.engine as unknown as { cacheFriendly: () => boolean }).cacheFriendly = () => false;
    const bigText = 'x'.repeat(16_000);
    for (let i = 0; i < 4; i += 1) {
      built.store.insertMessage({ sessionId: built.session.id, role: 'user', content: `q${i}: ${bigText.slice(0, 3500)}`, toolCallId: null, toolName: null, toolCalls: null, agentId: built.agent.id, runId: null, imageUrl: null, routingNote: null });
      built.store.insertMessage({ sessionId: built.session.id, role: 'assistant', content: `a${i}: ${bigText.slice(0, 3500)}`, toolCallId: null, toolName: null, toolCalls: null, agentId: built.agent.id, runId: null, imageUrl: null, routingNote: null });
    }
    built.provider.steps = [{ text: 'Helper answer.' }];
    const row = await built.engine.startTurn({
      sessionId: built.session.id,
      agentId: built.agent.id,
      modelId: 'm_fast_8k',
      content: 'Summarize findings concisely.',
      depth: 1,
      background: true,
      cursorExtras: { helperId: 'hlp_test_8k', budgetOverride: 16_384, noThink: true, toolSubset: ['read_file', 'grep', 'glob', 'list_dir', 'web_search', 'web_fetch'] },
    });
    await waitFor(() => ['completed', 'failed'].includes(built.store.getRun(row.id)?.status ?? ''));
    expect(built.store.getRun(row.id)!.status).toBe('completed');
    const modelStep = built.store.listSteps(row.id).find((s) => s.kind === 'model')!;
    const breakdown = (modelStep.input as { breakdown: { budget: number; used: number } }).breakdown;
    expect(breakdown.budget).toBeLessThanOrEqual(8192 - 2048);
    expect(breakdown.used).toBeLessThanOrEqual(8192 - 2048);
    await built.app.close();
  });

  it('compacts bulky finished-run shell outputs and superseded plans once at run boundaries while keeping intra-run prefixes frozen', async () => {
    const prevCompactPct = process.env.LA_BOUNDARY_COMPACT_PCT;
    process.env.LA_BOUNDARY_COMPACT_PCT = '10';
    try {
    const built = await setup();
    built.store.db.prepare('UPDATE models SET context_window = 65536, practical_budget = 32768 WHERE id = ?').run('model_rehearsal');
    const run1 = built.store.createRun({ sessionId: built.session.id, agentId: built.agent.id, configVersion: 1, cursor: { phase: 'done', turn: 2 } });
    built.store.updateRun(run1.id, { status: 'completed', modelId: 'model_rehearsal' });
    built.store.insertMessage({ sessionId: built.session.id, role: 'user', content: 'build app', toolCallId: null, toolName: null, toolCalls: null, agentId: built.agent.id, runId: run1.id, imageUrl: null, routingNote: null });
    built.store.insertMessage({
      sessionId: built.session.id, role: 'assistant', content: '', toolCallId: null, toolName: null,
      toolCalls: [
        { id: 'p1', name: 'plan', arguments: '{}' },
        { id: 'p2', name: 'plan', arguments: '{}' },
        { id: 's1', name: 'shell', arguments: '{"command":"npm run build"}' },
        { id: 'r_old', name: 'read_file', arguments: '{"path":"app.ts"}' },
        { id: 'r_new', name: 'read_file', arguments: '{"path":"app.ts"}' },
        { id: 'r1', name: 'read_file', arguments: '{"path":"file.txt"}' },
      ],
      agentId: built.agent.id, runId: run1.id, imageUrl: null, routingNote: null,
    });
    const oldPlan = built.store.insertMessage({ sessionId: built.session.id, role: 'tool', content: `Plan v1: ${'step '.repeat(120)}`, toolCallId: 'p1', toolName: 'plan', toolCalls: null, agentId: built.agent.id, runId: run1.id, imageUrl: null, routingNote: null });
    const newPlan = built.store.insertMessage({ sessionId: built.session.id, role: 'tool', content: 'Plan v2: concise final plan.', toolCallId: 'p2', toolName: 'plan', toolCalls: null, agentId: built.agent.id, runId: run1.id, imageUrl: null, routingNote: null });
    const noisyShell = built.store.insertMessage({ sessionId: built.session.id, role: 'tool', content: `HEAD_MARKER\n${Array.from({ length: 60 }, (_, i) => `build log line ${i + 1}: installing dependencies`).join('\n')}\nTAIL_MARKER`, toolCallId: 's1', toolName: 'shell', toolCalls: null, agentId: built.agent.id, runId: run1.id, imageUrl: null, routingNote: null });
    const oldRead = built.store.insertMessage({ sessionId: built.session.id, role: 'tool', content: `old app.ts v1 ${'code '.repeat(300)}`, toolCallId: 'r_old', toolName: 'read_file', toolCalls: null, agentId: built.agent.id, runId: run1.id, imageUrl: null, routingNote: null });
    const latestRead = built.store.insertMessage({ sessionId: built.session.id, role: 'tool', content: `latest app.ts v2 ${'code '.repeat(300)}`, toolCallId: 'r_new', toolName: 'read_file', toolCalls: null, agentId: built.agent.id, runId: run1.id, imageUrl: null, routingNote: null });
    const bigFile = built.store.insertMessage({ sessionId: built.session.id, role: 'tool', content: `Lines 1-200 of 200:\n${'0123456789'.repeat(900)}\nEND_OF_BIG_FILE`, toolCallId: 'r1', toolName: 'read_file', toolCalls: null, agentId: built.agent.id, runId: run1.id, imageUrl: null, routingNote: null });
    built.store.insertMessage({ sessionId: built.session.id, role: 'assistant', content: 'Build step finished.', toolCallId: null, toolName: null, toolCalls: null, agentId: built.agent.id, runId: run1.id, imageUrl: null, routingNote: null });

    const read = (id: string, file: string): ToolCall => ({ id, name: 'read_file', arguments: JSON.stringify({ path: file }) });
    built.provider.steps = [
      { thinking: 'Checking notes.', toolCalls: [read('c1', 'notes.txt')] },
      { text: 'Checked notes after boundary compaction.' },
    ];
    const r2 = await built.engine.startTurn({ sessionId: built.session.id, agentId: built.agent.id, content: 'continue building the bus arrival app features cleanly' });
    await waitFor(() => ['completed', 'failed'].includes(built.store.getRun(r2.id)?.status ?? ''));
    expect(built.store.getRun(r2.id)!.status).toBe('completed');
    expect(built.provider.calls).toHaveLength(2);
    const [t0, t1] = built.provider.calls;
    // Superseded plan replaced, noisy shell, stale duplicate read_file, & 9000-char finished read_file digested; latest concise plan & latest read_file preserved:
    expect(t0!.find((m) => m.toolCallId === 'p1')?.content).toMatch(/Previous plan \(superseded.*read_output message=/);
    expect(t0!.find((m) => m.toolCallId === 'p2')?.content).toBe('Plan v2: concise final plan.');
    expect(t0!.find((m) => m.toolCallId === 's1')?.content).toContain(`read_output message=${noisyShell.id}`);
    expect(t0!.find((m) => m.toolCallId === 'r_old')?.content).toContain(`read_output message=${oldRead.id}`);
    expect(t0!.find((m) => m.toolCallId === 'r_new')?.content).toBe(latestRead.content);
    expect(t0!.find((m) => m.toolCallId === 'r1')?.content).toContain(`read_output message=${bigFile.id}`);
    // Turn 1 preserves Turn 0 prefix identically:
    expect(t1!.slice(0, t0!.length)).toEqual(t0);
    expect(built.store.getRun(r2.id)!.cursor.digestIds).toEqual(expect.arrayContaining([oldPlan.id, noisyShell.id, oldRead.id, bigFile.id]));
    expect(newPlan.id).toBeTruthy();
    await built.app.close();
    } finally {
      if (prevCompactPct === undefined) delete process.env.LA_BOUNDARY_COMPACT_PCT;
      else process.env.LA_BOUNDARY_COMPACT_PCT = prevCompactPct;
    }
  });
});

describe('cache stats in the trace and monitor', () => {
  it('reads llama telemetry off model steps and totals the cache hit rate', async () => {
    const { cacheStats, stepPerf } = await import('../src/monitor.js');
    const steps = [
      { kind: 'model', output: { text: '', telemetry: { promptTokens: 1000, cachedTokens: 900, cacheHitPct: 90, promptEvalTokens: 100, promptEvalMs: 400, tokPerSec: 25 } } },
      { kind: 'model', output: { text: '', telemetry: { promptTokens: 1000, cachedTokens: 0, cacheHitPct: 0, promptEvalTokens: 1000, promptEvalMs: 5000 } } },
      { kind: 'tool', output: 'x' },
    ] as never[];
    expect(stepPerf(steps[0]!)).toMatchObject({ cacheHitPct: 90, promptEvalMs: 400 });
    expect(stepPerf(steps[2]!)).toBeUndefined();
    expect(cacheStats(steps)).toEqual({ steps: 2, promptTokens: 2000, cachedTokens: 900, hitPct: 45, promptEvalMs: 5400 });
  });
});
