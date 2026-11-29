import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { CURATED_SKILL_PACKS } from '../src/gallery-skills.js';
import { writeMemoryFile } from '../src/learning.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('KV hot-start warmup, static-first prefix ordering, and Superpowers skill pack', () => {
  it('ships curated superpowers-workflow pack', () => {
    const pack = CURATED_SKILL_PACKS.find((p) => p.id === 'superpowers-workflow');
    expect(pack).toBeTruthy();
    expect(pack!.skills.map((s) => s.slug)).toEqual(expect.arrayContaining([
      'grill-me', 'test-driven-development', 'verification-before-completion', 'session-handoff', 'concise-mode', 'repo-onboarding',
    ]));
  });

  it('orders cacheFriendly system prompts static-first (changing memory_file preserves the front prefix) and sorts tools deterministically', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-kv-order-')); dirs.push(dir);
    const seen: { system: string; tools: string[] }[] = [];
    const mockFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/chat/completions')) {
        const body = JSON.parse(String(init?.body || '{}')) as {
          messages?: { role: string; content: string }[];
          tools?: { function?: { name: string } }[];
        };
        const sys = String(body.messages?.find((m) => m.role === 'system')?.content ?? '');
        const toolNames = (body.tools ?? []).map((t) => String(t.function?.name ?? '')).filter(Boolean);
        seen.push({ system: sys, tools: toolNames });
        const sse = [
          'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}',
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2}}',
          'data: [DONE]',
          '',
        ].join('\n\n');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response('ok', { status: 200 });
    }) as typeof fetch;

    const built = await buildApp({ dataDir: dir, startScheduler: false, serveWeb: false, fetchImpl: mockFetch });
    const setupRes = await built.app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'asaf', password: ['fixture', 'owner', '13'].join('-') } });
    const cookies = { la_session: setupRes.cookies.find((c) => c.name === 'la_session')!.value };

    // Add a llama-server local model so cacheFriendly (isLlamaServerProvider) is active.
    built.store.db.prepare(`INSERT OR REPLACE INTO providers (id, kind, name, base_url, api_key_env, enabled, created_at) VALUES ('prov_llama', 'openai_compat', 'llama-server', 'http://127.0.0.1:8080/v1', NULL, 1, datetime('now'))`).run();
    built.store.db.prepare(`INSERT OR REPLACE INTO models (id, provider_id, name, api_name, profile_id, tokenizer, context_window, practical_budget, strategy, size_class, is_local, modalities, strengths, typical_q4_gib, notes, source, enabled) VALUES ('model_qwen_test', 'prov_llama', 'Qwen3.6 Test', 'qwen3.6', 'qwen3.6', 'qwen', 131072, 120000, 'default', 'large', 1, '["text"]', '["general"]', 24, '', 'llama-server', 1)`).run();

    const agent = (await built.app.inject({ method: 'POST', url: '/api/agents', cookies, payload: { name: 'CacheTester', systemPrompt: 'Static base persona instructions.', toolAllowlist: ['web_search', 'read_file', 'browse'], modelId: 'model_qwen_test' } })).json().agent as { id: string; ownerId: string };

    const s1 = built.store.createSession({ agentId: agent.id, ownerId: agent.ownerId });
    const r1 = await built.engine.startTurn({ sessionId: s1.id, agentId: agent.id, content: 'hello' });
    while (!['completed', 'failed'].includes(built.store.getRun(r1.id)?.status ?? '')) await new Promise((r) => setTimeout(r, 15));

    // Modify volatile memory_file and run a second turn: everything BEFORE memory_file must stay byte-identical.
    writeMemoryFile(built.store, agent.id, 'notes', 'Brand new volatile memory note added after turn 1.');
    const s2 = built.store.createSession({ agentId: agent.id, ownerId: agent.ownerId });
    const r2 = await built.engine.startTurn({ sessionId: s2.id, agentId: agent.id, content: 'hello again' });
    while (!['completed', 'failed'].includes(built.store.getRun(r2.id)?.status ?? '')) await new Promise((r) => setTimeout(r, 15));

    expect(seen).toHaveLength(2);
    const marker = '\n\nYour memory files';
    const cut2 = seen[1]!.system.indexOf(marker);
    expect(cut2).toBeGreaterThan(50);
    // Date is at the very tail, AFTER memory files.
    const dateIdx = seen[1]!.system.indexOf('\n\nCurrent date:');
    expect(dateIdx).toBeGreaterThan(cut2);
    // Everything before memory files is 100% identical across both runs!
    expect(seen[1]!.system.slice(0, cut2)).toBe(seen[0]!.system.slice(0, cut2));
    // Canonical alphabetical tool ordering:
    expect(seen[0]!.tools).toEqual([...seen[0]!.tools].sort((a, b) => a.localeCompare(b)));

    await built.app.close();
  });

  it('skips llama warmup when slot is busy and sends cache_prompt warmup when idle', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-warmup-')); dirs.push(dir);
    let busy = true;
    const warmBodies: Record<string, unknown>[] = [];
    const mockFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/slots')) {
        return new Response(JSON.stringify([{ id: 0, is_processing: busy }]), { status: 200 });
      }
      if (url.endsWith('/chat/completions')) {
        warmBodies.push(JSON.parse(String(init?.body || '{}')));
        return new Response(JSON.stringify({ usage: { prompt_tokens: 1850 } }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const built = await buildApp({ dataDir: dir, startScheduler: false, serveWeb: false, fetchImpl: mockFetch });
    const setupRes = await built.app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'asaf', password: ['fixture', 'owner', '13'].join('-') } });
    const cookies = { la_session: setupRes.cookies.find((c) => c.name === 'la_session')!.value };

    built.store.db.prepare(`INSERT OR REPLACE INTO providers (id, kind, name, base_url, api_key_env, enabled, created_at) VALUES ('prov_llama', 'openai_compat', 'llama-server', 'http://127.0.0.1:8080/v1', NULL, 1, datetime('now'))`).run();
    built.store.db.prepare(`INSERT OR REPLACE INTO models (id, provider_id, name, api_name, profile_id, tokenizer, context_window, practical_budget, strategy, size_class, is_local, modalities, strengths, typical_q4_gib, notes, source, enabled) VALUES ('model_qwen_test', 'prov_llama', 'Qwen3.6 Test', 'qwen3.6', 'qwen3.6', 'qwen', 131072, 120000, 'default', 'large', 1, '["text"]', '["general"]', 24, '', 'llama-server', 1)`).run();

    const busyRes = await built.engine.warmupLlamaPrefix();
    expect(busyRes).toEqual({ warmed: false, reason: 'busy' });
    expect(warmBodies).toHaveLength(0);

    busy = false;
    const apiRes = await built.app.inject({ method: 'POST', url: '/api/llm/warmup', cookies });
    expect(apiRes.statusCode).toBe(200);
    expect(apiRes.json()).toEqual({ warmed: true, reason: 'warmed', tokens: 1850 });
    expect(warmBodies).toHaveLength(1);
    expect(warmBodies[0]).toMatchObject({ max_tokens: 1, cache_prompt: true, model: 'qwen3.6' });

    await built.app.close();
  });

  it('preserves KV prefix below LA_BOUNDARY_COMPACT_PCT, compacts + saves slot above threshold, and strips old reasoning', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-prewarm-next-')); dirs.push(dir);
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const slotActions: { url: string; body: Record<string, unknown> }[] = [];
    const mockFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/slots')) {
        return new Response(JSON.stringify([{ id: 0, is_processing: false, id_task: 42 }]), { status: 200 });
      }
      if (url.includes('/slots/0?action=')) {
        slotActions.push({ url, body: JSON.parse(String(init?.body || '{}')) as Record<string, unknown> });
        return new Response('ok', { status: 200 });
      }
      if (url.endsWith('/chat/completions')) {
        calls.push({ url, body: JSON.parse(String(init?.body || '{}')) as Record<string, unknown> });
        const sse = [
          'data: {"choices":[{"index":0,"delta":{"content":"ready"},"finish_reason":null}]}',
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":4500,"completion_tokens":1}}',
          'data: [DONE]',
          '',
        ].join('\n\n');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response('ok', { status: 200 });
    }) as typeof fetch;

    const built = await buildApp({ dataDir: dir, startScheduler: false, serveWeb: false, fetchImpl: mockFetch });
    const setupRes = await built.app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'asaf', password: ['fixture', 'owner', '13'].join('-') } });
    const cookies = { la_session: setupRes.cookies.find((c) => c.name === 'la_session')!.value };
    built.store.db.prepare(`INSERT OR REPLACE INTO providers (id, kind, name, base_url, api_key_env, enabled, created_at) VALUES ('prov_llama', 'openai_compat', 'llama-server', 'http://127.0.0.1:8080/v1', NULL, 1, datetime('now'))`).run();
    built.store.db.prepare(`INSERT OR REPLACE INTO models (id, provider_id, name, api_name, profile_id, tokenizer, context_window, practical_budget, strategy, size_class, is_local, modalities, strengths, typical_q4_gib, notes, source, enabled) VALUES ('model_qwen_test', 'prov_llama', 'Qwen3.6 Test', 'qwen3.6', 'qwen3.6', 'qwen', 131072, 120000, 'default', 'large', 1, '["text"]', '["general"]', 24, '', 'llama-server', 1)`).run();

    const agent = (await built.app.inject({ method: 'POST', url: '/api/agents', cookies, payload: { name: 'PrewarmTester', systemPrompt: 'Static base persona instructions.', toolAllowlist: ['read_file', 'shell'], modelId: 'model_qwen_test' } })).json().agent as { id: string; ownerId: string };
    const session = built.store.createSession({ agentId: agent.id, ownerId: agent.ownerId });
    const created = built.store.createRun({ sessionId: session.id, agentId: agent.id, configVersion: 1, cursor: { phase: 'done', turn: 1 } });
    const endedRun = built.store.updateRun(created.id, { status: 'completed', modelId: 'model_qwen_test' })!;
    built.store.insertMessage({ sessionId: session.id, role: 'user', content: 'run build', toolCallId: null, toolName: null, toolCalls: null, agentId: agent.id, runId: endedRun.id, imageUrl: null, routingNote: null });
    built.store.insertMessage({ sessionId: session.id, role: 'tool', content: `BUILD_START\n${'log output line\n'.repeat(160)}BUILD_END`, toolCallId: 'sh1', toolName: 'shell', toolCalls: null, agentId: agent.id, runId: endedRun.id, imageUrl: null, routingNote: null });
    built.store.insertMessage({ sessionId: session.id, role: 'assistant', thinking: 'Internal old thought that should be stripped next turn.', content: 'Build complete.', toolCallId: null, toolName: null, toolCalls: null, agentId: agent.id, runId: endedRun.id, imageUrl: null, routingNote: null });

    // 1. Below 60% threshold: keep prior tool output intact so KV cache stays 100% hit.
    const res1 = await built.engine.prewarmSessionNextTurn(endedRun);
    expect(res1).toEqual({ warmed: true, reason: 'warmed', tokens: 4500 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toMatchObject({ max_tokens: 1, cache_prompt: true, model: 'qwen3.6' });
    const sent1 = calls[0]!.body.messages as { role: string; content: string; reasoning_content?: string }[];
    expect(sent1.some((m) => m.role === 'tool' && m.content.includes('BUILD_START'))).toBe(true);
    expect(sent1.some((m) => m.role === 'tool' && m.content.includes('digest:'))).toBe(false);
    expect(sent1.some((m) => Boolean(m.reasoning_content))).toBe(false);
    expect(slotActions.some((s) => s.url.includes('action=save') && String(s.body.filename).includes(session.id))).toBe(true);

    // 2. Above threshold: compact prior tool outputs AND save slot.
    const prevPct = process.env.LA_BOUNDARY_COMPACT_PCT;
    process.env.LA_BOUNDARY_COMPACT_PCT = '1';
    try {
      const res2 = await built.engine.prewarmSessionNextTurn(endedRun);
      expect(res2).toEqual({ warmed: true, reason: 'warmed', tokens: 4500 });
      expect(calls).toHaveLength(2);
      const sent2 = calls[1]!.body.messages as { role: string; content: string }[];
      expect(sent2.some((m) => m.role === 'tool' && m.content.includes('digest:'))).toBe(true);
    } finally {
      if (prevPct === undefined) delete process.env.LA_BOUNDARY_COMPACT_PCT;
      else process.env.LA_BOUNDARY_COMPACT_PCT = prevPct;
    }

    // Ensure prewarm did not leave phantom run_steps rows behind:
    expect(built.store.listSteps(`prewarm_${endedRun.id}`)).toHaveLength(0);

    await built.app.close();
  });

  it('restores saved KV slot on turn 0 when external llama-server id_task changes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-slot-restore-')); dirs.push(dir);
    let currentTaskId = 10;
    const slotCalls: { url: string; body: Record<string, unknown> }[] = [];
    const mockFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/slots')) {
        return new Response(JSON.stringify([{ id: 0, is_processing: false, id_task: currentTaskId }]), { status: 200 });
      }
      if (url.includes('/slots/0?action=')) {
        slotCalls.push({ url, body: JSON.parse(String(init?.body || '{}')) as Record<string, unknown> });
        return new Response('ok', { status: 200 });
      }
      if (url.endsWith('/chat/completions')) {
        const sse = [
          'data: {"choices":[{"index":0,"delta":{"content":"done"},"finish_reason":null}]}',
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":120,"completion_tokens":1}}',
          'data: [DONE]',
          '',
        ].join('\n\n');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response('ok', { status: 200 });
    }) as typeof fetch;

    const built = await buildApp({ dataDir: dir, startScheduler: false, serveWeb: false, fetchImpl: mockFetch });
    const setupRes = await built.app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'asaf', password: ['fixture', 'owner', '13'].join('-') } });
    const cookies = { la_session: setupRes.cookies.find((c) => c.name === 'la_session')!.value };
    built.store.db.prepare(`INSERT OR REPLACE INTO providers (id, kind, name, base_url, api_key_env, enabled, created_at) VALUES ('prov_llama', 'openai_compat', 'llama-server', 'http://127.0.0.1:8080/v1', NULL, 1, datetime('now'))`).run();
    built.store.db.prepare(`INSERT OR REPLACE INTO models (id, provider_id, name, api_name, profile_id, tokenizer, context_window, practical_budget, strategy, size_class, is_local, modalities, strengths, typical_q4_gib, notes, source, enabled) VALUES ('model_qwen_test', 'prov_llama', 'Qwen3.6 Test', 'qwen3.6', 'qwen3.6', 'qwen', 131072, 120000, 'default', 'large', 1, '["text"]', '["general"]', 24, '', 'llama-server', 1)`).run();
    const agent = (await built.app.inject({ method: 'POST', url: '/api/agents', cookies, payload: { name: 'SlotRestorer', systemPrompt: 'Static base prompt.', toolAllowlist: ['read_file'], modelId: 'model_qwen_test' } })).json().agent as { id: string; ownerId: string };
    const session = built.store.createSession({ agentId: agent.id, ownerId: agent.ownerId });

    const r1 = await built.engine.startTurn({ sessionId: session.id, agentId: agent.id, content: 'turn 1' });
    while (!['completed', 'failed'].includes(built.store.getRun(r1.id)?.status ?? '')) await new Promise((r) => setTimeout(r, 15));

    // External eviction happened (id_task changed on llama-server): next turn on same session must restore saved slot.
    currentTaskId = 99;
    const r2 = await built.engine.startTurn({ sessionId: session.id, agentId: agent.id, content: 'continue' });
    while (!['completed', 'failed'].includes(built.store.getRun(r2.id)?.status ?? '')) await new Promise((r) => setTimeout(r, 15));

    expect(slotCalls.some((s) => s.url.includes('action=restore') && String(s.body.filename).includes(session.id))).toBe(true);
    await built.app.close();
  });
});
