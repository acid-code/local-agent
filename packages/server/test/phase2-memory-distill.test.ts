import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatMessage, ToolCall } from '@local-agent/shared';
import { buildApp } from '../src/app.js';
import { runFastCritic } from '../src/critic.js';
import type { StepRow } from '../src/db.js';
import {
  distillCompletedRun,
  extractDeterministicLessons,
  mergeBrainBullets,
  shouldDistillRun,
} from '../src/distill.js';
import {
  MEMORY_CAPS,
  brainDir,
  memoryBrief,
  memoryFileTool,
  readMemoryFile,
  readSharedBrainFile,
  sharedBrainFiles,
} from '../src/learning.js';
import type { ModelProvider } from '../src/providers.js';
import type { ToolContext } from '../src/tools.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-p2-'));
  dirs.push(dir);
  return dir;
};
const pw = (tag: string) => ['fixture', tag, '22'].join('-');

class ScriptProvider implements ModelProvider {
  steps: { text?: string; toolCalls?: ToolCall[] }[] = [];
  seen: { system: string }[] = [];
  async *complete(req: { messages: ChatMessage[] }) {
    this.seen.push({ system: String(req.messages.find((m) => m.role === 'system')?.content ?? '') });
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

describe('Phase 2: USER / TASTE / LESSONS Brain files, Taste-aware Critic, and Post-Run Distillation', () => {
  it('supports 4 memory kinds (persona + shared scope), mirrors owner Brain to disk, seeds from disk, and isolates members', async () => {
    const dir = tmp();
    // Pre-seed USER.md on disk before DB initialization reads it.
    fs.mkdirSync(brainDir(dir), { recursive: true });
    fs.writeFileSync(path.join(brainDir(dir), 'USER.md'), '- Prefers release APKs only\n', 'utf8');

    const provider = new ScriptProvider();
    const built = await buildApp({
      dataDir: dir,
      startScheduler: false,
      serveWeb: false,
      providerOverride: () => provider as unknown as ModelProvider,
    });
    const cookie = (res: { cookies: { name: string; value: string }[] }) => ({
      la_session: res.cookies.find((c) => c.name === 'la_session')!.value,
    });
    const owner = cookie(await built.app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'asaf', password: pw('owner') } }));
    await built.app.inject({ method: 'POST', url: '/api/members', cookies: owner, payload: { username: 'noa', displayName: 'Noa', password: pw('member') } });
    const member = cookie(await built.app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'noa', password: pw('member') } }));

    // Seeded USER.md is returned by GET /api/brain
    const initialBrain = await built.app.inject({ method: 'GET', url: '/api/brain', cookies: owner });
    expect(initialBrain.statusCode).toBe(200);
    expect(initialBrain.json().files.find((f: { kind: string }) => f.kind === 'user').content).toContain('Prefers release APKs only');

    // Owner updates TASTE.md over HTTP -> mirrored to <dataDir>/brain/TASTE.md
    const tastePut = await built.app.inject({
      method: 'PUT',
      url: '/api/brain/taste',
      cookies: owner,
      payload: { content: '- Never ship cluttered UIs\n- Verify HTTP endpoints return 200' },
    });
    expect(tastePut.statusCode).toBe(200);
    expect(fs.readFileSync(path.join(brainDir(dir), 'TASTE.md'), 'utf8')).toContain('Never ship cluttered UIs');

    // Member writes their own shared brain -> isolated in DB and does NOT overwrite owner's <dataDir>/brain/TASTE.md
    const memberPut = await built.app.inject({
      method: 'PUT',
      url: '/api/brain/taste',
      cookies: member,
      payload: { content: '- Member private preference' },
    });
    expect(memberPut.statusCode).toBe(200);
    expect(fs.readFileSync(path.join(brainDir(dir), 'TASTE.md'), 'utf8')).not.toContain('Member private preference');
    const memberBrain = await built.app.inject({ method: 'GET', url: '/api/brain', cookies: member });
    expect(memberBrain.json().files.find((f: { kind: string }) => f.kind === 'taste').content).toBe('- Member private preference');
    expect(memberBrain.json().files.find((f: { kind: string }) => f.kind === 'user').content).toBe('');

    // Persona-level memory-files accept 'taste' and 'lessons'
    const ada = (await built.app.inject({
      method: 'POST',
      url: '/api/agents',
      cookies: owner,
      payload: { name: 'Ada', systemPrompt: 'Base prompt.', toolAllowlist: ['read_file'], modelId: 'model_rehearsal' },
    })).json().agent as { id: string; ownerId: string; workspacePath: string };
    const bob = (await built.app.inject({
      method: 'POST',
      url: '/api/agents',
      cookies: owner,
      payload: { name: 'Bob', systemPrompt: 'Base prompt.', toolAllowlist: ['read_file'], modelId: 'model_rehearsal' },
    })).json().agent as { id: string; ownerId: string; workspacePath: string };

    const personaLesson = await built.app.inject({
      method: 'PUT',
      url: `/api/agents/${ada.id}/memory-files/lessons`,
      cookies: owner,
      payload: { content: '- Avoid OSM tile server (403)' },
    });
    expect(personaLesson.statusCode).toBe(200);

    // memory_file tool with scope="shared" writes account-wide Brain and rejects 'notes'
    const tool = memoryFileTool();
    const ctx = {
      agent: built.store.getAgent(ada.id)!,
      workspace: ada.workspacePath,
      signal: new AbortController().signal,
      store: built.store,
      depth: 0,
      sessionId: 'ses_test',
      libraryDir: dir,
    } as unknown as ToolContext;
    expect(await tool.execute({ file: 'notes', action: 'append', text: 'nope', scope: 'shared' }, ctx)).toMatch(/Refused: NOTES is persona-scoped/);
    expect(await tool.execute({ file: 'lessons', action: 'append', text: '- Keep *.apk out of git', scope: 'shared' }, ctx)).toMatch(/Shared LESSONS saved/);
    expect(sharedBrainFiles(built.store, ada.ownerId, dir).find((f) => f.kind === 'lessons')!.content).toContain('Keep *.apk out of git');

    // Both Ada and Bob receive the shared USER, TASTE, LESSONS in memoryBrief(), while keeping Ada's persona lesson scoped to Ada
    const adaBrief = memoryBrief(built.store, ada.id, { ownerId: ada.ownerId, dataDir: dir });
    const bobBrief = memoryBrief(built.store, bob.id, { ownerId: bob.ownerId, dataDir: dir });
    expect(adaBrief.startsWith('\n\nYour memory files')).toBe(true);
    expect(adaBrief).toContain('## USER');
    expect(adaBrief).toContain('## TASTE');
    expect(adaBrief).toContain('## LESSONS');
    expect(adaBrief).toContain('Avoid OSM tile server (403)');
    expect(bobBrief).toContain('Never ship cluttered UIs');
    expect(bobBrief).toContain('Keep *.apk out of git');
    expect(bobBrief).not.toContain('Avoid OSM tile server (403)');

    await built.app.close();
  });

  it('passes USER QUALITY STANDARDS (TASTE) and KNOWN PITFALLS (LESSONS) to runFastCritic', async () => {
    const seenPrompts: string[] = [];
    const mockProvider: ModelProvider = {
      async *complete(req) {
        seenPrompts.push(req.messages.map((m) => m.content).join('\n'));
        yield { type: 'token', text: '{"verdict":"revise","score":4,"blockers":["Violates TASTE: UI still has 4 redundant cards"],"warnings":[]}' };
        yield { type: 'done', finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 10 } };
      },
    };
    const res = await runFastCritic({
      userRequest: 'Build mobile dashboard',
      steps: [],
      draftReply: 'Built 4 stacked cards for the mobile view.',
      taste: '- Keep phone views compact; never stack duplicate cards',
      lessons: '- Always verify mobile viewport spacing',
      provider: mockProvider,
      modelApiName: 'qwen3.5:4b',
    });
    expect(seenPrompts[0]).toContain('USER QUALITY STANDARDS (TASTE):');
    expect(seenPrompts[0]).toContain('Keep phone views compact');
    expect(seenPrompts[0]).toContain('KNOWN PITFALLS (LESSONS):');
    expect(seenPrompts[0]).toContain('Always verify mobile viewport spacing');
    expect(res.verdict).toBe('revise');
    expect(res.blockers[0]).toContain('Violates TASTE');
  });

  it('deduplicates bullets, trims FIFO past cap, and extracts deterministic lessons + fast-model distillation cleanly', async () => {
    // 1. mergeBrainBullets deduplication + FIFO cap trim
    const merged = mergeBrainBullets(
      '- [2026-11-01] Oldest rule that gets evicted first\n- [2026-11-02] Keep gradle release builds signed',
      ['Keep Gradle release builds signed!', 'Brand new important lesson on timeouts'],
      115,
      '2026-11-30',
    );
    expect(merged.added).toEqual(['Brand new important lesson on timeouts']);
    expect(merged.content.length).toBeLessThanOrEqual(115);
    expect(merged.content).toContain('Brand new important lesson on timeouts');
    expect(merged.content).not.toContain('Oldest rule that gets evicted first');

    // 2. Trivial run does not distill; preference cue or recovered failure does
    expect(shouldDistillRun({ userRequest: 'What is 2+2?', steps: [{ kind: 'model', name: 'q', status: 'completed', input: null, output: '4', error: null }] })).toBe(false);
    expect(shouldDistillRun({ userRequest: 'Never use debug builds for release', steps: [] })).toBe(true);

    // 3. Deterministic extraction: Critic blocker + recovered shell error + repeated shell workflow
    const steps: Pick<StepRow, 'kind' | 'name' | 'status' | 'input' | 'output' | 'error'>[] = [
      { kind: 'contract', name: 'critic', status: 'completed', input: {}, output: 'REVISE · Binary APKs were committed to git', error: null },
      { kind: 'tool', name: 'shell', status: 'completed', input: { command: './gradlew assembleRelease' }, output: 'FAILURE: keystore password wrong\nexit 1', error: null },
      { kind: 'tool', name: 'shell', status: 'completed', input: { command: './gradlew assembleRelease' }, output: 'BUILD SUCCESSFUL\nexit 0', error: null },
      { kind: 'tool', name: 'shell', status: 'completed', input: { command: 'npx expo export' }, output: 'ok\nexit 0', error: null },
      { kind: 'tool', name: 'shell', status: 'completed', input: { command: 'apksigner sign release.apk' }, output: 'ok\nexit 0', error: null },
      { kind: 'tool', name: 'shell', status: 'completed', input: { command: 'git push origin main' }, output: 'ok\nexit 0', error: null },
    ];
    const det = extractDeterministicLessons(steps);
    expect(det.lessons.some((l) => l.includes('Binary APKs were committed to git'))).toBe(true);
    expect(det.lessons.some((l) => l.includes('gradlew assembleRelease'))).toBe(true);
    expect(det.toolOpportunity).toContain('create_tool');

    // Ephemeral inline python/curl diagnostics should not pollute memory lessons.
    const noisySteps: Partial<StepRow>[] = [
      { kind: 'tool', name: 'shell', status: 'completed', input: { command: 'cd /workspaces/bot && python3 << \'EOF\'\nprint(1)\nEOF' }, output: 'exit 1\nAttributeError: bad' },
      { kind: 'tool', name: 'shell', status: 'completed', input: { command: 'curl -s http://localhost:8000/api/stats' }, output: 'exit 7\nFailed to connect' },
      { kind: 'tool', name: 'shell', status: 'completed', input: { command: 'echo ok' }, output: 'exit 0\nok' },
    ];
    expect(extractDeterministicLessons(noisySteps as StepRow[]).lessons).toEqual([]);

    // 4. Full distillCompletedRun with mock fast model persists lessons + shared taste, and fails open on bad JSON
    const dir = tmp();
    const built = await buildApp({ dataDir: dir, startScheduler: false, serveWeb: false });
    const setupRes = await built.app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'asaf', password: pw('owner') } });
    const cookies = { la_session: setupRes.cookies.find((c) => c.name === 'la_session')!.value };
    const agent = (await built.app.inject({
      method: 'POST',
      url: '/api/agents',
      cookies,
      payload: { name: 'Coder', systemPrompt: 'Code', toolAllowlist: ['shell'], modelId: 'model_rehearsal' },
    })).json().agent as { id: string; ownerId: string };

    const fastProvider: ModelProvider = {
      async *complete() {
        yield {
          type: 'token',
          text: '{"lessons":["Use CartoDB tiles because OSM returns 403"],"taste":["Always attach release APKs inside zip archives"],"toolOpportunity":null}',
        };
        yield { type: 'done', finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 10 } };
      },
    };
    const out = await distillCompletedRun({
      store: built.store,
      agentId: agent.id,
      ownerId: agent.ownerId,
      dataDir: dir,
      runId: 'run_d1',
      userRequest: 'Always attach release APKs inside zip archives and fix map tiles',
      steps: steps as StepRow[],
      finalReply: 'Fixed tiles and built signed APK.',
      fastProvider: { provider: fastProvider, modelApiName: 'qwen3.5:4b' },
    });
    expect(out.addedLessons.some((l) => l.includes('CartoDB'))).toBe(true);
    expect(out.addedTaste).toContain('Always attach release APKs inside zip archives');
    expect(readMemoryFile(built.store, agent.id, 'lessons').length).toBeLessThanOrEqual(MEMORY_CAPS.lessons);
    expect(readSharedBrainFile(built.store, agent.ownerId, 'taste', dir)).toContain('Always attach release APKs inside zip archives');

    // Malformed fast-model output fails open without throwing
    const badProvider: ModelProvider = {
      async *complete() {
        yield { type: 'token', text: 'not valid json {{{' };
        yield { type: 'done', finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 5 } };
      },
    };
    const outBad = await distillCompletedRun({
      store: built.store,
      agentId: agent.id,
      ownerId: agent.ownerId,
      dataDir: dir,
      runId: 'run_d2',
      userRequest: 'Always verify tests first',
      steps: [],
      finalReply: 'Done',
      fastProvider: { provider: badProvider, modelApiName: 'qwen3.5:4b' },
    });
    expect(outBad.addedLessons).toEqual([]);
    expect(outBad.addedTaste).toEqual([]);

    await built.app.close();
  });

  it('automatically triggers post-run distillation on Engine completion when a run recovers from a failure', async () => {
    const dir = tmp();
    const provider = new ScriptProvider();
    const built = await buildApp({
      dataDir: dir,
      startScheduler: false,
      serveWeb: false,
      providerOverride: () => provider as unknown as ModelProvider,
    });
    const setupRes = await built.app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'asaf', password: pw('owner') } });
    const cookies = { la_session: setupRes.cookies.find((c) => c.name === 'la_session')!.value };
    const agent = (await built.app.inject({
      method: 'POST',
      url: '/api/agents',
      cookies,
      payload: { name: 'Coder', systemPrompt: 'Code cleanly.', toolAllowlist: ['shell', 'read_file'], modelId: 'model_rehearsal' },
    })).json().agent as { id: string; ownerId: string };
    const session = built.store.createSession({ agentId: agent.id, ownerId: agent.ownerId });

    // Simulate a run that hits a shell failure then recovers with a succeeding shell command.
    provider.steps = [
      { toolCalls: [{ id: 's1', name: 'shell', arguments: JSON.stringify({ command: 'npm run nonexistent_script' }) }] },
      { toolCalls: [{ id: 's2', name: 'shell', arguments: JSON.stringify({ command: 'echo recovered_ok' }) }] },
      { text: 'Recovered and completed.' },
    ];
    const run = await built.engine.startTurn({
      sessionId: session.id,
      agentId: agent.id,
      content: 'Run the build script',
    });
    await waitFor(() => built.store.getRun(run.id)?.status === 'completed');

    const distillStep = built.store.listSteps(run.id).find((s) => s.kind === 'contract' && s.name === 'distill');
    expect(distillStep).toBeTruthy();
    expect(distillStep!.output).toContain('nonexistent_script');
    expect(readMemoryFile(built.store, agent.id, 'lessons')).toContain('nonexistent_script');

    await built.app.close();
  });
});
