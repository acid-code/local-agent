import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { applySearchReplace, RollbackConflict, revertBatch, revertBatchFile } from '../src/coding.js';
import { allContracts } from '../src/contracts.js';
import { contractAllows } from '../src/engine.js';
import type { ModelProvider } from '../src/providers.js';
import {
  buildNativeToolManifest,
  enrichToolError,
  rewriteSandboxCommand,
  shellWorkaroundTip,
  suggestClosestTools,
  validateAndCoerceToolArgs,
} from '../src/tool-guidance.js';
import { parseRouterJson, routeToolsWithFastModel } from '../src/tool-router.js';
import type { Tool } from '../src/tools.js';
import { Workbench } from '../src/workbench.js';
import { projectPath } from '../src/workshops.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const makeTool = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []): Tool => ({
  name,
  description,
  parameters: { type: 'object', properties, required },
  mutates: () => false,
  approval: () => null,
  execute: async () => 'ok',
});

describe('tool invocation & awareness hardening', () => {
  it('ensures every non-destructive built-in tool has a valid schema and is permitted by every persona contract', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-toolinv-'));
    dirs.push(dir);
    const built = await buildApp({ dataDir: dir, startScheduler: false, serveWeb: false });
    try {
      await built.app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'asaf', password: ['fixture', 'only', '09'].join('-') } });
      const agent = built.store.listAgents()[0]!;
      const allowAll = (built.engine as unknown as {
        allowedTools: (a: typeof agent, mode?: string, stage?: string, subset?: string[], helper?: boolean, stable?: boolean) => { tools: Tool[]; servers: Map<string, string> };
      }).allowedTools(agent, 'code', 'implement', undefined, false, true);

      // Tools intentionally restricted to specific personas / destructive operations:
      const intentionallyRestricted = new Set(['docker_ps', 'docker_inspect', 'docker_run', 'docker_rm', 'handoff_cli', 'request_folder', 'consult_agent', 'send_message', 'handoff']);
      const contracts = allContracts();

      for (const tool of allowAll.tools) {
        expect(tool.description.trim().length, `${tool.name} description`).toBeGreaterThan(5);
        expect((tool.parameters as { type?: string }).type, `${tool.name} parameters.type`).toBe('object');
        if (intentionallyRestricted.has(tool.name)) continue;
        for (const contract of contracts) {
          expect(
            contractAllows(contract, tool.name, allowAll.servers),
            `contract "${contract.slug}" must allow platform tool "${tool.name}"`,
          ).toBe(true);
        }
      }
    } finally {
      await built.app.close();
    }
  });

  it('validates & coerces schema aliases, types, and enums for any tool (current or future)', () => {
    const repoMemory = makeTool(
      'repo_memory',
      'Read or index repo memory',
      {
        action: { type: 'string', enum: ['read', 'update', 'index'] },
        repo: { type: 'string' },
        limit: { type: 'integer' },
        force: { type: 'boolean' },
      },
      ['action', 'repo'],
    );

    const coerced = validateAndCoerceToolArgs(repoMemory, {
      action: 'REINDEX',
      label: 'local-agent',
      limit: '15',
      force: 'true',
    });
    expect(coerced.ok).toBe(true);
    if (coerced.ok) {
      expect(coerced.args.action).toBe('index');
      expect(coerced.args.repo).toBe('local-agent');
      expect(coerced.args.limit).toBe(15);
      expect(coerced.args.force).toBe(true);
    }

    const searchTool = makeTool('web_search', 'Search the web', { query: { type: 'string' } }, ['query']);
    expect(validateAndCoerceToolArgs(searchTool, { q: 'hello' })).toEqual({ ok: true, args: { q: 'hello', query: 'hello' } });

    const missing = validateAndCoerceToolArgs(repoMemory, { action: 'read' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error).toContain('missing required "repo"');
      expect(missing.error).toContain('Expected signature:');
      expect(missing.error).toContain('repo: string');
    }

    const badEnum = validateAndCoerceToolArgs(repoMemory, { action: 'destroy', repo: 'local-agent' });
    expect(badEnum.ok).toBe(false);
    if (!badEnum.ok) {
      expect(badEnum.error).toContain('invalid action "destroy"');
      expect(badEnum.error).toContain('read | update | index');
    }

    // Intentionally empty write_file content stays valid
    const writeFile = makeTool('write_file', 'Write file', { path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']);
    expect(validateAndCoerceToolArgs(writeFile, { path: 'empty.txt', content: '' }).ok).toBe(true);
  });

  it('prefers single attached primary root over other shared repos, and names param when ambiguous', () => {
    const roots = [
      { label: 'local-agent', path: '/tmp/ws-local-agent', primary: true },
      { label: 'other-repo', path: '/tmp/ws-other-repo', primary: false },
    ];
    expect(projectPath(roots, undefined, '/tmp/agent-ws', 'ls -la', 'cwd')).toBe('/tmp/ws-local-agent');

    const ambiguous = [
      { label: 'server', path: '/tmp/server', primary: true },
      { label: 'apk', path: '/tmp/apk', primary: true },
    ];
    expect(() => projectPath(ambiguous, undefined, '/tmp/agent-ws', 'npm test', 'cwd')).toThrow(/Name the project by passing cwd="server"/);
    expect(() => projectPath(ambiguous, undefined, '/tmp/agent-ws', 'git status', 'project')).toThrow(/Name the project by passing project="server"/);
  });

  it('rewrites host repo path to /work inside throwaway shell containers', () => {
    expect(rewriteSandboxCommand('cd /data/repos/local-agent && ls -la /data/repos/local-agent/packages', '/data/repos/local-agent'))
      .toBe('cd /work && ls -la /work/packages');
    expect(rewriteSandboxCommand('ls /data/repos/local-agent-extra', '/data/repos/local-agent'))
      .toBe('ls /data/repos/local-agent-extra');
  });

  it('suggests closest valid tools, builds dynamic manifest, and enriches sandbox errors', () => {
    const catalog = [
      makeTool('read_file', 'Read a file', { path: { type: 'string' } }, ['path']),
      makeTool('repo_memory', 'Read or index repo memory', { action: { type: 'string' }, repo: { type: 'string' } }, ['action', 'repo']),
      makeTool('repo_search', 'Search indexed repo symbols', { query: { type: 'string' } }, ['query']),
      makeTool('future_custom_tool', 'Automatically summarize telemetry.', { target: { type: 'string' } }, ['target']),
    ];

    expect(suggestClosestTools('repo_index', catalog)).toContain('repo_memory');

    const fullManifest = buildNativeToolManifest(catalog, { compactCoding: false });
    expect(fullManifest).toContain('future_custom_tool(target)');
    expect(fullManifest).not.toContain('read_file');

    const compactManifest = buildNativeToolManifest(catalog, {
      compactCoding: true,
      discoverable: [makeTool('make_slides', 'Build slides deck', {}, [])],
      servers: new Map([['custom_mcp', 'myserver']]),
    });
    expect(compactManifest).toContain('Native tools active for this turn');
    expect(compactManifest).toContain('repo_memory(action, repo)');
    expect(compactManifest).toContain('future_custom_tool(target)');
    expect(compactManifest).toContain('Other built-in/MCP tools');
    expect(compactManifest).toContain('make_slides');

    expect(shellWorkaroundTip('curl -sL "https://html.duckduckgo.com/html/?q=test"', new Set(['web_search', 'shell']))).toContain('web_search');
    expect(shellWorkaroundTip('curl -fsS http://127.0.0.1:8787/api/health', new Set(['web_search', 'shell']))).toBe('');
    expect(shellWorkaroundTip('curl -sL "https://www.google.com/search?q=x"', new Set(['shell']))).toBe('');

    const shellErr = enrichToolError(makeTool('shell', 'Run command', { command: { type: 'string' } }, ['command']), 'bash: line 1: cd: /data/repos/local-agent: No such file or directory');
    expect(shellErr).toContain('[shell path]');
    expect(shellErr).toContain('cwd="<label>"');

    const npxErr = enrichToolError(makeTool('shell', 'Run command', { command: { type: 'string' } }, ['command']), 'npm error code EAI_AGAIN registry.npmjs.org');
    expect(npxErr).toContain('[shell sandbox]');
  });

  it('parses & validates fast router JSON, runs routeToolsWithFastModel safely, maps /repos in Workbench, and clarifies empty search', async () => {
    const allowedTools = new Set(['repo_memory', 'repo_search', 'make_slides']);
    const allowedSkills = new Set(['repo-onboarding', 'hebrew-slides']);

    expect(parseRouterJson(
      '```json\n{"tools":["repo_memory","fake_tool","repo_memory"],"skills":["repo-onboarding","missing-skill"],"hint":"Call repo_memory directly."}\n```',
      allowedTools,
      allowedSkills,
    )).toEqual({
      tools: ['repo_memory'],
      skills: ['repo-onboarding'],
      hint: 'Call repo_memory directly.',
    });
    expect(parseRouterJson('not json at all', allowedTools, allowedSkills)).toEqual({ tools: [], skills: [], hint: '' });

    const okProvider: ModelProvider = {
      async *complete() {
        yield { type: 'token', text: '{"tools":["repo_memory"],"skills":["repo-onboarding"],"hint":"Call repo_memory directly."}' };
        yield { type: 'done', finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 10 } };
      },
    };
    const picked = await routeToolsWithFastModel({
      provider: okProvider,
      modelApiName: 'qwen3.5:4b',
      request: 'please re-index this repository',
      workspaces: ['local-agent'],
      discoverable: [makeTool('repo_memory', 'Index repo', { action: { type: 'string' }, repo: { type: 'string' } }, ['action', 'repo'])],
      skills: [{ slug: 'repo-onboarding', name: 'Repo Onboarding', description: 'Index and map repo architecture' }],
    });
    expect(picked).toEqual({
      tools: ['repo_memory'],
      skills: ['repo-onboarding'],
      hint: 'Call repo_memory directly.',
    });

    const failingProvider: ModelProvider = {
      async *complete() {
        throw new Error('Ollama unreachable');
        yield { type: 'done', finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0 } };
      },
    };
    const fallback = await routeToolsWithFastModel({
      provider: failingProvider,
      modelApiName: 'qwen3.5:4b',
      request: 'index repo',
      workspaces: [],
      discoverable: [makeTool('repo_memory', 'Index repo', {}, [])],
      skills: [],
    });
    expect(fallback).toBeNull();

    const wb = new Workbench(null as never, '/data/workspaces', () => null, (p) => p, '/data/repos');
    expect(wb.containerPath('/data/workspaces/agent1/foo')).toBe('/workspaces/agent1/foo');
    expect(wb.containerPath('/data/repos/local-agent')).toBe('/repos/local-agent');
    expect(wb.containerPath('/etc/passwd')).toBeNull();

    expect(rewriteSandboxCommand('cd /data/repos/local-agent && grep foo /data/repos/local-agent/README.md', '/data/repos/local-agent', '/repos/local-agent'))
      .toBe('cd /repos/local-agent && grep foo /repos/local-agent/README.md');

    expect(() => applySearchReplace('existing content\n', '', 'new content\n')).toThrow(/write_file with overwrite=true/);
  });

  it('treats undo/rollback as idempotent when file is already in before-state, while preserving conflict checks', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-undo-'));
    dirs.push(dir);
    const built = await buildApp({ dataDir: dir, startScheduler: false, serveWeb: false });
    try {
      await built.app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'asaf', password: ['fixture', 'only', '10'].join('-') } });
      const agent = built.store.listAgents()[0]!;
      const session = built.store.createSession({ agentId: agent.id, ownerId: agent.ownerId });

      // 1) Batch creates newFile with before: null, after: 'abc'; later user/agent deletes newFile via rm -> undo succeeds!
      const deletedPath = path.join(dir, 'deleted.py');
      built.store.db.prepare('INSERT INTO edit_batches (id, session_id, run_id, label, files, diff, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        'edit_deleted', session.id, null, 'deleted.py',
        JSON.stringify([{ path: deletedPath, before: null, after: 'abc\n' }]), '', new Date().toISOString(),
      );
      await revertBatch(built.store, 'edit_deleted');
      const row1 = built.store.db.prepare('SELECT reverted_at FROM edit_batches WHERE id = ?').get('edit_deleted') as { reverted_at: string | null };
      expect(row1.reverted_at).toBeTruthy();

      // 2) Single-file undo also succeeds if file already equals `before`, while true conflict still throws RollbackConflict.
      const cleanPath = path.join(dir, 'clean.py');
      fs.writeFileSync(cleanPath, 'orig\n');
      const modifiedPath = path.join(dir, 'conflict.py');
      fs.writeFileSync(modifiedPath, 'later-user-edit\n');
      built.store.db.prepare('INSERT INTO edit_batches (id, session_id, run_id, label, files, diff, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        'edit_two', session.id, null, 'two files',
        JSON.stringify([
          { path: cleanPath, before: 'orig\n', after: 'agent\n' },
          { path: modifiedPath, before: 'orig\n', after: 'agent\n' },
        ]), '', new Date().toISOString(),
      );
      await revertBatchFile(built.store, 'edit_two', cleanPath);
      await expect(revertBatchFile(built.store, 'edit_two', modifiedPath)).rejects.toBeInstanceOf(RollbackConflict);
    } finally {
      await built.app.close();
    }
  });
});
