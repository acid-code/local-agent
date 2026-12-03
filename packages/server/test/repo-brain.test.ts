import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { getRepoBrain, indexSharedRepo, repoMemoryTool, repoSearchTool, searchRepoIndex } from '../src/repo-brain.js';
import { registerSharedRepo, sharedRepoBrief } from '../src/repos.js';
import type { ToolContext } from '../src/tools.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function mkTmp(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe('shared Repo Brain (indexer, FTS5 symbol search, cross-agent memory)', () => {
  it('indexes stack, scripts, exported symbols/routes, and shares architecture notes across personas', async () => {
    const dataDir = mkTmp('la-rb-data-');
    const repoDir = mkTmp('la-rb-repo-');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({
      name: 'demo-app',
      scripts: { build: 'tsc', test: 'vitest run' },
      dependencies: { fastify: '^5.0.0', react: '^19.0.0' },
    }));
    fs.writeFileSync(path.join(repoDir, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(repoDir, 'Dockerfile'), 'FROM node:22\n');
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo App\nFastify API + React UI for widgets.\n');
    fs.writeFileSync(path.join(repoDir, 'src', 'server.ts'), `
export interface WidgetSpec { id: string; label: string }
export function createWidgetServer() { return null; }
app.get('/api/widgets', async () => []);
app.post('/api/widgets', async () => ({ ok: true }));
`);

    const built = await buildApp({ dataDir, startScheduler: false, serveWeb: false });
    const setupRes = await built.app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'asaf', password: ['fixture', 'owner', '13'].join('-') } });
    const cookies = { la_session: setupRes.cookies.find((c) => c.name === 'la_session')!.value };

    const repo = registerSharedRepo(built.store, { label: 'demo-app', path: repoDir, remote: 'https://github.com/org/demo-app.git' });
    const indexed = await indexSharedRepo(built.store, repo);
    expect(indexed.stack).toEqual(expect.arrayContaining(['TypeScript', 'Node.js', 'Docker', 'Fastify', 'React']));
    expect(indexed.commands.test).toContain('npm run test');
    expect(indexed.symbolCount).toBeGreaterThanOrEqual(4);

    const symHits = searchRepoIndex(built.store, 'createWidgetServer');
    expect(symHits.length).toBeGreaterThan(0);
    expect(symHits[0]!.relPath).toBe('src/server.ts');

    const routeHits = searchRepoIndex(built.store, 'widgets');
    expect(routeHits.some((h) => h.symbols.some((s) => s.includes('/api/widgets')))).toBe(true);

    const coder = built.store.createAgent({ name: 'Coder', systemPrompt: 'code', toolAllowlist: [], workspacePath: dataDir, modelId: 'model_rehearsal' });
    const assistant = built.store.createAgent({ name: 'Assistant', systemPrompt: 'assist', toolAllowlist: [], workspacePath: dataDir, modelId: 'model_rehearsal' });
    const memTool = repoMemoryTool();
    const searchTool = repoSearchTool();

    const upd = await memTool.execute({
      action: 'update',
      repo: 'demo-app',
      architecture: 'Fastify API in src/server.ts serves /api/widgets to React UI.',
      conventions: 'Always run npm run test before committing.',
      pitfalls: 'Never edit generated dist files directly.',
    }, { agent: coder, store: built.store } as unknown as ToolContext);
    expect(upd).toContain('Coder');

    // A completely different persona reads the exact same shared knowledge & FTS search results.
    const readByAssistant = await memTool.execute({ action: 'read', repo: 'demo-app' }, { agent: assistant, store: built.store } as unknown as ToolContext);
    expect(readByAssistant).toContain('Fastify API in src/server.ts');
    expect(readByAssistant).toContain('Never edit generated dist files directly.');

    const toolSearchOut = await searchTool.execute({ query: 'WidgetSpec', repo: 'demo-app' }, { agent: assistant, store: built.store } as unknown as ToolContext);
    expect(toolSearchOut).toContain('src/server.ts');

    const brief = sharedRepoBrief(built.store);
    expect(brief).toContain('demo-app');
    expect(brief).toContain('architecture: Fastify API in src/server.ts');
    expect(brief).toContain('pitfalls: Never edit generated dist files directly.');

    // API endpoints work for owner
    const apiBrain = await built.app.inject({ method: 'GET', url: '/api/repos/demo-app/brain', cookies });
    expect(apiBrain.statusCode).toBe(200);
    expect(apiBrain.json().index.fileCount).toBeGreaterThanOrEqual(4);
    expect(getRepoBrain(built.store, 'demo-app').knowledge?.pitfalls).toContain('dist');

    const apiPut = await built.app.inject({
      method: 'PUT', url: '/api/repos/demo-app/knowledge', cookies,
      payload: { pitfalls: 'Keep migrations additive only.' },
    });
    expect(apiPut.statusCode).toBe(200);
    expect(apiPut.json().knowledge.pitfalls).toBe('Keep migrations additive only.');

    // Auto-indexing on repo_search for a registered repo with 1-level nested Python project
    const pyRepoDir = mkTmp('la-rb-py-');
    fs.mkdirSync(path.join(pyRepoDir, 'bot-sub', 'core'), { recursive: true });
    fs.writeFileSync(path.join(pyRepoDir, 'bot-sub', 'requirements.txt'), 'fastapi\n');
    fs.writeFileSync(path.join(pyRepoDir, 'bot-sub', 'core', 'signals.py'), 'def scan_for_signals():\n    return []\n');
    registerSharedRepo(built.store, { label: 'py-bot', path: pyRepoDir });
    const autoHits = await searchTool.execute({ query: 'scan_for_signals', repo: 'py-bot' }, { agent: assistant, store: built.store } as unknown as ToolContext);
    expect(autoHits).toContain('bot-sub/core/signals.py');
    expect(getRepoBrain(built.store, 'py-bot').index?.stack).toContain('Python');

    await built.app.close();
  });
});
