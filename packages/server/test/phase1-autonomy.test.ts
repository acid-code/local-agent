import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CODING_TOOLS } from '../src/coding.js';
import { auditDeliverables, parseFastCriticJson, runFastCritic } from '../src/critic.js';
import { createToolTool, loadCustomTools } from '../src/custom-tools.js';
import { Store } from '../src/db.js';
import type { ModelProvider } from '../src/providers.js';
import type { ToolContext } from '../src/tools.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('Phase 1 self-sufficiency: batch plan, create_tool, and critic QA gate', () => {
  it('updates multiple plan items in one call via updates[]', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-p1-plan-')); dirs.push(dir);
    const store = new Store(path.join(dir, 'db.sqlite'));
    const session = store.createSession({ agentId: 'agt_1', ownerId: 'owner' });
    const planTool = CODING_TOOLS.find((t) => t.name === 'plan')!;
    const ctx = { store, sessionId: session.id, runId: 'run_1', workspace: dir } as unknown as ToolContext;

    await planTool.execute({ items: ['Inspect code', 'Apply patch', 'Run tests'] }, ctx);
    const out = await planTool.execute({
      updates: [
        { itemId: '1', status: 'done', evidence: 'Checked src/app.ts' },
        { itemId: '2', status: 'done', evidence: 'Patched handler' },
        { itemId: '3', status: 'doing' },
      ],
    }, ctx);

    expect(out).toContain('1. [done] Inspect code (Checked src/app.ts)');
    expect(out).toContain('2. [done] Apply patch (Patched handler)');
    expect(out).toContain('3. [doing] Run tests');
    store.close();
  });

  it('creates, smoke-tests, runs, lists, deletes, and registers verified custom tools while blocking unsafe/reserved ones', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-p1-ct-')); dirs.push(dir);
    fs.mkdirSync(path.join(dir, 'workspaces'), { recursive: true });
    const tool = createToolTool(() => dir);
    const ctx = {
      workspace: path.join(dir, 'workspaces'),
      sandbox: 'host',
      agent: { name: 'Coder' },
      docker: { available: () => false },
    } as unknown as ToolContext;

    // Rejected collisions & dangerous commands
    await expect(tool.execute({ action: 'save', name: 'shell', description: 'override', code: 'echo hi' }, ctx)).rejects.toThrow(/conflicts/i);
    await expect(tool.execute({ action: 'save', name: 'bad_wipe', description: 'wipe', code: 'rm -rf /' }, ctx)).rejects.toThrow(/blocked|protected/i);

    // Failing smoke test marks unverified and keeps it out of loadCustomTools()
    const failRes = await tool.execute({
      action: 'save',
      name: 'failing_tool',
      description: 'Should fail smoke test',
      runtime: 'bash',
      code: '#!/usr/bin/env bash\necho "boom" >&2\nexit 2\n',
    }, ctx);
    expect(failRes).toContain('unverified');
    expect(loadCustomTools(dir)).toEqual([]);

    // Working Node custom tool passes smoke test, runs via create_tool({ action: 'run' }), and loads as native Tool
    const passRes = await tool.execute({
      action: 'save',
      name: 'greet_custom',
      description: 'Greet by name using LA_TOOL_ARGS',
      runtime: 'node',
      parameters: { type: 'object', properties: { who: { type: 'string' } }, required: ['who'] },
      code: 'const args = JSON.parse(process.env.LA_TOOL_ARGS || "{}"); console.log("HELLO:" + (args.who || "anon"));',
      test_args: { who: 'smoke' },
    }, ctx);
    expect(passRes).toContain('Created & verified custom tool "greet_custom"');
    expect(passRes).toContain('HELLO:smoke');

    const runOut = await tool.execute({ action: 'run', name: 'greet_custom', args: { who: 'asaf' } }, ctx);
    expect(runOut).toContain('exit 0');
    expect(runOut).toContain('HELLO:asaf');

    const listed = await tool.execute({ action: 'list' }, ctx);
    expect(listed).toContain('failing_tool [unverified]');
    expect(listed).toContain('greet_custom [verified]');

    const registered = loadCustomTools(dir);
    expect(registered.map((t) => t.name)).toEqual(['greet_custom']);
    const directOut = await registered[0]!.execute({ who: 'native' }, ctx);
    expect(directOut).toContain('HELLO:native');

    const delOut = await tool.execute({ action: 'delete', name: 'greet_custom' }, ctx);
    expect(delOut).toContain('Deleted');
    expect(loadCustomTools(dir)).toEqual([]);
  });

  it('auditDeliverables catches committed binaries, standalone debug APKs, and missing [file:] links', () => {
    const dirtyGitSteps = [
      { kind: 'model', name: 'qwen', status: 'completed', input: null, output: null, error: null },
      {
        kind: 'tool', name: 'shell', status: 'completed', error: null,
        input: { command: 'git commit -m "build"' },
        output: 'exit 0\n[main abc123] build\n create mode 100644 BusNotify.apk\n',
      },
      {
        kind: 'tool', name: 'shell', status: 'completed', error: null,
        input: { command: './gradlew assembleDebug' },
        output: 'exit 0\nBUILD SUCCESSFUL',
      },
      {
        kind: 'tool', name: 'share_file', status: 'completed', error: null,
        input: { path: '/workspaces/bus/app-debug.apk' },
        output: 'Shared [file:file_999] app-debug.apk (12000 bytes). Mention [file:file_999] in the reply.',
      },
    ];
    const flagged = auditDeliverables(dirtyGitSteps, 'All done, install it on your phone!');
    expect(flagged.verdict).toBe('revise');
    expect(flagged.blockers).toHaveLength(3);
    expect(flagged.blockers.some((b) => b.includes('.apk'))).toBe(true);
    expect(flagged.blockers.some((b) => b.includes('assembleDebug'))).toBe(true);
    expect(flagged.blockers.some((b) => b.includes('[file:file_999]'))).toBe(true);

    const cleanReleaseSteps = [
      {
        kind: 'tool', name: 'shell', status: 'completed', error: null,
        input: { command: 'npx expo export && ./gradlew assembleRelease && git commit -m "fix"' },
        output: 'exit 0\n[main def456] fix\n 2 files changed, 10 insertions(+)\nBUILD SUCCESSFUL',
      },
      {
        kind: 'tool', name: 'share_file', status: 'completed', error: null,
        input: { path: '/workspaces/bus/app-release.apk' },
        output: 'Shared [file:file_777] app-release.apk (18000 bytes).',
      },
    ];
    const ok = auditDeliverables(cleanReleaseSteps, 'Built signed release APK: [file:file_777]');
    expect(ok.verdict).toBe('pass');
    expect(ok.blockers).toEqual([]);
  });

  it('runFastCritic parses revise/pass JSON cleanly and fails open on malformed responses', async () => {
    expect(parseFastCriticJson('```json\n{"verdict":"revise","score":3,"blockers":["OSM returns 403"],"warnings":[]}\n```')).toEqual({
      verdict: 'revise', score: 3, blockers: ['OSM returns 403'], warnings: [],
    });

    const reviseProv: ModelProvider = {
      async *complete() {
        yield { type: 'token', text: '{"verdict":"revise","score":4,"blockers":["APK missing JS bundle"],"warnings":["slow build"]}' };
        yield { type: 'done', finishReason: 'stop' };
      },
    };
    const r1 = await runFastCritic({ userRequest: 'Build APK', steps: [], draftReply: 'Done', provider: reviseProv, modelApiName: 'qwen3.5:4b' });
    expect(r1).toMatchObject({ verdict: 'revise', score: 4, blockers: ['APK missing JS bundle'], warnings: ['slow build'] });

    const brokenProv: ModelProvider = {
      async *complete() {
        yield { type: 'token', text: 'not valid json at all' };
        yield { type: 'done', finishReason: 'stop' };
      },
    };
    const r2 = await runFastCritic({ userRequest: 'Build APK', steps: [], draftReply: 'Done', provider: brokenProv, modelApiName: 'qwen3.5:4b' });
    expect(r2).toMatchObject({ verdict: 'pass', blockers: [] });
  });
});
