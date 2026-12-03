import fs from 'node:fs';
import path from 'node:path';
import type { Store } from './db.js';
import type { Tool } from './tools.js';
import { now } from './util.js';
import { git } from './repos.js';

export interface RepoIndexRecord {
  repoLabel: string;
  headSha: string;
  summary: string;
  stack: string[];
  commands: Record<string, string>;
  fileCount: number;
  symbolCount: number;
  indexedAt: string;
}

export interface RepoKnowledgeRecord {
  repoLabel: string;
  architecture: string;
  conventions: string;
  pitfalls: string;
  updatedBy: string | null;
  headSha: string | null;
  updatedAt: string;
}

export interface RepoSearchHit {
  repoLabel: string;
  relPath: string;
  symbols: string[];
  preview: string;
}

const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', '.next', '.turbo', 'target',
  '__pycache__', '.venv', 'venv', 'coverage', '.cache', '.expo',
]);

const TEXT_EXT = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs',
  '.java', '.kt', '.swift', '.rb', '.php', '.sh', '.sql', '.prisma',
  '.md', '.json', '.yml', '.yaml', '.toml',
]);

const MAX_FILES = 1200;
const MAX_FILE_BYTES = 48 * 1024;
const ARCH_CAP = 2500;
const CONV_CAP = 1500;
const PITFALL_CAP = 1500;

function extractSymbolsFromText(ext: string, content: string): string[] {
  const syms = new Set<string>();
  if (ext === '.md') {
    for (const m of content.matchAll(/^#{1,3}\s+([^\n#]{2,60})/gm)) {
      syms.add(m[1]!.trim());
      if (syms.size >= 16) break;
    }
    return [...syms];
  }
  const patterns: RegExp[] = [
    /\bexport\s+(?:async\s+)?function\s+([A-Za-z0-9_$]+)/g,
    /\bexport\s+(?:default\s+)?class\s+([A-Za-z0-9_$]+)/g,
    /\bexport\s+(?:interface|type|enum)\s+([A-Za-z0-9_$]+)/g,
    /\bexport\s+(?:const|let)\s+([A-Za-z0-9_$]+)/g,
    /\b(?:app|router)\.(get|post|put|patch|delete)\(\s*['"`]([^'"`]{1,80})['"`]/gi,
    /^(?:def|async\s+def|class)\s+([A-Za-z0-9_]+)/gm,
    /^func\s+(?:\([^)]+\)\s*)?([A-Za-z0-9_]+)/gm,
    /^(?:pub\s+)?(?:async\s+)?(?:fn|struct|enum|trait)\s+([A-Za-z0-9_]+)/gm,
  ];
  for (const re of patterns) {
    for (const m of content.matchAll(re)) {
      if (m[2]) syms.add(`${m[1]!.toUpperCase()} ${m[2]}`);
      else if (m[1]) syms.add(m[1]);
      if (syms.size >= 30) return [...syms];
    }
  }
  return [...syms];
}

function previewText(ext: string, content: string): string {
  const lines = content
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('import ') && !l.startsWith('//') && !l.startsWith('/*') && !l.startsWith('*'));
  if (ext === '.md') return lines.slice(0, 6).join(' ').slice(0, 260);
  return lines.slice(0, 5).join(' ').slice(0, 260);
}

function detectStackAndCommands(rootPath: string, files: string[]): { stack: string[]; commands: Record<string, string>; docs: string[] } {
  const stack = new Set<string>();
  const commands: Record<string, string> = {};
  const docs: string[] = [];

  const has = (name: string) => files.some((f) => f === name || f.endsWith(`/${name}`));
  if (has('tsconfig.json')) stack.add('TypeScript');
  if (has('package.json')) stack.add('Node.js');
  if (has('Dockerfile') || has('docker-compose.yml') || has('docker-compose.yaml')) stack.add('Docker');
  if (has('turbo.json')) stack.add('Turborepo');
  if (has('pyproject.toml') || has('requirements.txt') || files.some((f) => f.endsWith('.py'))) stack.add('Python');
  if (has('Cargo.toml')) stack.add('Rust');
  if (has('go.mod')) stack.add('Go');

  const findFirstSubFile = (name: string): string | null => {
    const direct = path.join(rootPath, name);
    if (fs.existsSync(direct)) return direct;
    try {
      for (const entry of fs.readdirSync(rootPath, { withFileTypes: true })) {
        if (!entry.isDirectory() || SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        const nested = path.join(rootPath, entry.name, name);
        if (fs.existsSync(nested)) return nested;
      }
    } catch { /* ignore unreadable dirs */ }
    return null;
  };

  const pkgPath = findFirstSubFile('package.json');
  if (pkgPath) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
      if (deps.next) stack.add('Next.js');
      if (deps.react) stack.add('React');
      if (deps.fastify) stack.add('Fastify');
      if (deps.express) stack.add('Express');
      if (deps.vitest) stack.add('Vitest');
      if (deps.vite) stack.add('Vite');
      if (deps['better-sqlite3'] || files.some((f) => /sqlite|db\.ts/i.test(f))) stack.add('SQLite');
      for (const [k, v] of Object.entries(pkg.scripts ?? {})) {
        if (['dev', 'build', 'test', 'typecheck', 'lint', 'start'].includes(k)) {
          commands[k] = `npm run ${k} (${String(v).slice(0, 60)})`;
        }
      }
    } catch { /* ignore invalid package.json */ }
  }

  for (const docName of ['AGENTS.md', 'CLAUDE.md', 'ARCHITECTURE.md', 'README.md']) {
    const p = findFirstSubFile(docName);
    if (p) {
      const text = fs.readFileSync(p, 'utf8').slice(0, 1200).replace(/\s+/g, ' ').trim();
      if (text) docs.push(`${docName}: ${text.slice(0, 320)}`);
    }
  }

  return { stack: [...stack], commands, docs };
}

function walkRepoFiles(rootPath: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, relBase: string) => {
    if (out.length >= MAX_FILES) return;
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= MAX_FILES) break;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        walk(path.join(dir, entry.name), relBase ? `${relBase}/${entry.name}` : entry.name);
      } else if (entry.isFile()) {
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
        const ext = path.extname(entry.name).toLowerCase();
        if (TEXT_EXT.has(ext) || entry.name === 'Dockerfile' || entry.name === 'Makefile' || entry.name === 'requirements.txt') {
          out.push(rel);
        }
      }
    }
  };
  walk(rootPath, '');
  return out;
}

/** deterministically index a shared repo: stack, scripts, symbols into SQLite FTS5, and seed shared architecture notes. */
export async function indexSharedRepo(
  store: Store,
  repo: { label: string; path: string; remote?: string | null },
): Promise<RepoIndexRecord> {
  if (!fs.existsSync(repo.path)) throw new Error(`Repo folder not found: ${repo.path}`);
  const shaRaw = await git(repo.path, ['rev-parse', '--short', 'HEAD']).catch(() => '');
  const shaMatch = /\b([0-9a-f]{7,40})\b/i.exec(shaRaw);
  const headSha = shaMatch?.[1] ?? 'nogit';

  const relFiles = walkRepoFiles(repo.path);
  const { stack, commands, docs } = detectStackAndCommands(repo.path, relFiles);

  const ftsRows: { relPath: string; symbols: string; preview: string }[] = [];
  const topDirs = new Map<string, number>();
  let symbolCount = 0;

  for (const rel of relFiles) {
    const top = rel.includes('/') ? rel.split('/')[0]! : '(root)';
    topDirs.set(top, (topDirs.get(top) ?? 0) + 1);
    const full = path.join(repo.path, rel);
    let stat: fs.Stats;
    try { stat = fs.statSync(full); } catch { continue; }
    if (stat.size > MAX_FILE_BYTES) continue;
    let content = '';
    try { content = fs.readFileSync(full, 'utf8'); } catch { continue; }
    const ext = path.extname(rel).toLowerCase();
    const syms = extractSymbolsFromText(ext, content);
    symbolCount += syms.length;
    ftsRows.push({
      relPath: rel,
      symbols: syms.join(', '),
      preview: previewText(ext, content),
    });
  }

  const dirsText = [...topDirs.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([d, n]) => `${d}(${n})`)
    .join(', ');
  const cmdText = Object.entries(commands)
    .map(([k, v]) => `${k}: ${v}`)
    .join('; ');
  const summary = [
    stack.length ? `Stack: ${stack.join(', ')}` : '',
    dirsText ? `Layout: ${dirsText}` : '',
    cmdText ? `Commands: ${cmdText}` : '',
  ].filter(Boolean).join('\n').slice(0, 1400);

  const ts = now();
  store.db.exec('BEGIN IMMEDIATE');
  try {
    store.db.prepare('DELETE FROM repo_symbols_fts WHERE repo_label = ?').run(repo.label);
    const ins = store.db.prepare('INSERT INTO repo_symbols_fts (repo_label, rel_path, symbols, preview) VALUES (?, ?, ?, ?)');
    for (const row of ftsRows) {
      ins.run(repo.label, row.relPath, row.symbols, row.preview);
    }
    store.db.prepare(`
      INSERT INTO repo_index (repo_label, head_sha, summary, stack_json, commands_json, file_count, symbol_count, indexed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(repo_label) DO UPDATE SET
        head_sha = excluded.head_sha,
        summary = excluded.summary,
        stack_json = excluded.stack_json,
        commands_json = excluded.commands_json,
        file_count = excluded.file_count,
        symbol_count = excluded.symbol_count,
        indexed_at = excluded.indexed_at
    `).run(repo.label, headSha, summary, JSON.stringify(stack), JSON.stringify(commands), relFiles.length, symbolCount, ts);
    store.db.exec('COMMIT');
  } catch (err) {
    store.db.exec('ROLLBACK');
    throw err;
  }

  // Seed initial shared architecture knowledge once if empty so all agents immediately have repo context.
  const existingKnow = store.db.prepare('SELECT repo_label FROM repo_knowledge WHERE repo_label = ?').get(repo.label);
  if (!existingKnow) {
    const seedArch = [summary, docs.slice(0, 2).join('\n')].filter(Boolean).join('\n').slice(0, ARCH_CAP);
    if (seedArch) {
      store.db.prepare(`
        INSERT INTO repo_knowledge (repo_label, architecture, conventions, pitfalls, updated_by, head_sha, updated_at)
        VALUES (?, ?, '', '', 'indexer', ?, ?)
      `).run(repo.label, seedArch, headSha, ts);
    }
  }

  return {
    repoLabel: repo.label,
    headSha,
    summary,
    stack,
    commands,
    fileCount: relFiles.length,
    symbolCount,
    indexedAt: ts,
  };
}

export function getRepoBrain(store: Store, label: string): { index: RepoIndexRecord | null; knowledge: RepoKnowledgeRecord | null } {
  const idxRow = store.db.prepare('SELECT * FROM repo_index WHERE repo_label = ?').get(label) as Record<string, unknown> | undefined;
  const knowRow = store.db.prepare('SELECT * FROM repo_knowledge WHERE repo_label = ?').get(label) as Record<string, unknown> | undefined;
  const index: RepoIndexRecord | null = idxRow
    ? {
        repoLabel: String(idxRow.repo_label),
        headSha: String(idxRow.head_sha),
        summary: String(idxRow.summary),
        stack: JSON.parse(String(idxRow.stack_json || '[]')) as string[],
        commands: JSON.parse(String(idxRow.commands_json || '{}')) as Record<string, string>,
        fileCount: Number(idxRow.file_count),
        symbolCount: Number(idxRow.symbol_count),
        indexedAt: String(idxRow.indexed_at),
      }
    : null;
  const knowledge: RepoKnowledgeRecord | null = knowRow
    ? {
        repoLabel: String(knowRow.repo_label),
        architecture: String(knowRow.architecture || ''),
        conventions: String(knowRow.conventions || ''),
        pitfalls: String(knowRow.pitfalls || ''),
        updatedBy: knowRow.updated_by ? String(knowRow.updated_by) : null,
        headSha: knowRow.head_sha ? String(knowRow.head_sha) : null,
        updatedAt: String(knowRow.updated_at),
      }
    : null;
  return { index, knowledge };
}

export function updateRepoKnowledge(
  store: Store,
  input: { label: string; architecture?: string; conventions?: string; pitfalls?: string; updatedBy?: string; headSha?: string | null },
): RepoKnowledgeRecord {
  const prev = getRepoBrain(store, input.label).knowledge;
  const architecture = (input.architecture !== undefined ? input.architecture : prev?.architecture ?? '').trim().slice(0, ARCH_CAP);
  const conventions = (input.conventions !== undefined ? input.conventions : prev?.conventions ?? '').trim().slice(0, CONV_CAP);
  const pitfalls = (input.pitfalls !== undefined ? input.pitfalls : prev?.pitfalls ?? '').trim().slice(0, PITFALL_CAP);
  const updatedBy = input.updatedBy ?? prev?.updatedBy ?? null;
  const headSha = input.headSha !== undefined ? input.headSha : (prev?.headSha ?? null);
  const ts = now();

  store.db.prepare(`
    INSERT INTO repo_knowledge (repo_label, architecture, conventions, pitfalls, updated_by, head_sha, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(repo_label) DO UPDATE SET
      architecture = excluded.architecture,
      conventions = excluded.conventions,
      pitfalls = excluded.pitfalls,
      updated_by = excluded.updated_by,
      head_sha = excluded.head_sha,
      updated_at = excluded.updated_at
  `).run(input.label, architecture, conventions, pitfalls, updatedBy, headSha, ts);

  return getRepoBrain(store, input.label).knowledge!;
}

export function searchRepoIndex(store: Store, query: string, opts?: { label?: string; limit?: number }): RepoSearchHit[] {
  const limit = Math.min(25, Math.max(1, Number(opts?.limit || 10)));
  const tokens = query.toLowerCase().match(/[a-z0-9_./-]{2,}/g) ?? [];
  if (!tokens.length) return [];
  const ftsQuery = tokens.slice(0, 6).map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');

  let rows: Record<string, unknown>[] = [];
  try {
    if (opts?.label) {
      rows = store.db.prepare(
        `SELECT repo_label, rel_path, symbols, preview FROM repo_symbols_fts WHERE repo_label = ? AND repo_symbols_fts MATCH ? ORDER BY bm25(repo_symbols_fts) LIMIT ?`,
      ).all(opts.label, ftsQuery, limit) as Record<string, unknown>[];
    } else {
      rows = store.db.prepare(
        `SELECT repo_label, rel_path, symbols, preview FROM repo_symbols_fts WHERE repo_symbols_fts MATCH ? ORDER BY bm25(repo_symbols_fts) LIMIT ?`,
      ).all(ftsQuery, limit) as Record<string, unknown>[];
    }
  } catch {
    const like = `%${tokens[0]}%`;
    rows = (opts?.label
      ? store.db.prepare(`SELECT repo_label, rel_path, symbols, preview FROM repo_symbols_fts WHERE repo_label = ? AND (rel_path LIKE ? OR symbols LIKE ? OR preview LIKE ?) LIMIT ?`).all(opts.label, like, like, like, limit)
      : store.db.prepare(`SELECT repo_label, rel_path, symbols, preview FROM repo_symbols_fts WHERE rel_path LIKE ? OR symbols LIKE ? OR preview LIKE ? LIMIT ?`).all(like, like, like, limit)
    ) as Record<string, unknown>[];
  }

  return rows.map((r) => ({
    repoLabel: String(r.repo_label),
    relPath: String(r.rel_path),
    symbols: String(r.symbols || '').split(',').map((s) => s.trim()).filter(Boolean),
    preview: String(r.preview || ''),
  }));
}

/** Compact, cache-friendly brief included in sharedRepoBrief so all personas share indexed repo knowledge. */
export function repoBrainBrief(store: Store, label: string): string {
  const { index, knowledge } = getRepoBrain(store, label);
  if (!index && !knowledge) return '';
  const lines: string[] = [];
  if (index) {
    lines.push(`indexed@${index.headSha} (${index.fileCount} files, ${index.symbolCount} symbols)${index.stack.length ? ` · ${index.stack.join('/')}` : ''}`);
  }
  if (knowledge?.architecture) lines.push(`architecture: ${knowledge.architecture.replace(/\s+/g, ' ').slice(0, 420)}`);
  if (knowledge?.conventions) lines.push(`conventions: ${knowledge.conventions.replace(/\s+/g, ' ').slice(0, 240)}`);
  if (knowledge?.pitfalls) lines.push(`pitfalls: ${knowledge.pitfalls.replace(/\s+/g, ' ').slice(0, 240)}`);
  return lines.join('\n  ');
}

const resolveRepoArg = (store: Store, raw: string) => {
  const key = raw.trim().toLowerCase();
  const rows = store.db.prepare('SELECT id, label, path, remote FROM shared_repos ORDER BY label').all() as { id: string; label: string; path: string; remote: string | null }[];
  return rows.find((r) => r.label.toLowerCase() === key || path.basename(r.path).toLowerCase() === key);
};

export function repoMemoryTool(): Tool {
  return {
    name: 'repo_memory',
    description: 'Built-in native tool (NOT a CLI or MCP tool) to read, update, or re-index (action="index") shared architectural knowledge & FTS5 symbol index for a local/cloned repo across ALL personas.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['read', 'update', 'index'] },
        repo: { type: 'string', description: 'Shared repo label or folder name (e.g. "local-agent").' },
        architecture: { type: 'string', description: 'Concise system architecture, data flow, entry points (for action="update").' },
        conventions: { type: 'string', description: 'Build/test/deploy commands & coding rules (for action="update").' },
        pitfalls: { type: 'string', description: 'Gotchas, forbidden paths, runtime caveats (for action="update").' },
      },
      required: ['action', 'repo'],
      additionalProperties: false,
    },
    mutates: () => false,
    approval: () => null,
    async execute(args, ctx) {
      const labelInput = String(args.repo || '').trim();
      const repo = resolveRepoArg(ctx.store, labelInput);
      const label = repo?.label ?? labelInput.toLowerCase();
      if (args.action === 'index') {
        if (!repo) throw new Error(`Shared repo "${labelInput}" is not registered.`);
        const rec = await indexSharedRepo(ctx.store, repo);
        return `Indexed ${rec.repoLabel} at ${rec.headSha}: ${rec.fileCount} files, ${rec.symbolCount} symbols.\n${rec.summary}`;
      }
      if (args.action === 'update') {
        const updated = updateRepoKnowledge(ctx.store, {
          label,
          architecture: args.architecture !== undefined ? String(args.architecture) : undefined,
          conventions: args.conventions !== undefined ? String(args.conventions) : undefined,
          pitfalls: args.pitfalls !== undefined ? String(args.pitfalls) : undefined,
          updatedBy: ctx.agent.name || ctx.agent.slug || ctx.agent.id,
          headSha: getRepoBrain(ctx.store, label).index?.headSha ?? null,
        });
        return `Saved shared architecture memory for ${updated.repoLabel} (updated by ${updated.updatedBy || 'agent'}). All personas can now see it.`;
      }
      const { index, knowledge } = getRepoBrain(ctx.store, label);
      if (!index && !knowledge) return `No indexed knowledge yet for "${label}". Call repo_memory({ action: "index", repo: "${label}" }) first.`;
      const sections: string[] = [`# Repo Brain: ${label}`];
      if (index) sections.push(`## Index (commit ${index.headSha}, ${index.fileCount} files, ${index.symbolCount} symbols)\n${index.summary}`);
      if (knowledge?.architecture) sections.push(`## Architecture\n${knowledge.architecture}`);
      if (knowledge?.conventions) sections.push(`## Conventions & Commands\n${knowledge.conventions}`);
      if (knowledge?.pitfalls) sections.push(`## Pitfalls\n${knowledge.pitfalls}`);
      return sections.join('\n\n');
    },
  };
}

export function repoSearchTool(): Tool {
  return {
    name: 'repo_search',
    description: 'Fast full-text & exported-symbol search across indexed shared repos (routes, functions, classes, types, docs). Use before grepping broadly.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Symbol, route path, keyword, or concept to search.' },
        repo: { type: 'string', description: 'Optional shared repo label filter.' },
        limit: { type: 'integer', description: 'Max hits (default 10, max 25).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    mutates: () => false,
    approval: () => null,
    async execute(args, ctx) {
      const repoLabel = args.repo ? (resolveRepoArg(ctx.store, String(args.repo))?.label ?? String(args.repo).trim().toLowerCase()) : undefined;
      const registered = ctx.store.db.prepare('SELECT label, path, remote FROM shared_repos ORDER BY label').all() as { label: string; path: string; remote: string | null }[];
      const candidates = repoLabel ? registered.filter((r) => r.label === repoLabel) : registered;
      for (const candidate of candidates) {
        const brain = getRepoBrain(ctx.store, candidate.label).index;
        if ((!brain || brain.fileCount === 0) && fs.existsSync(candidate.path)) {
          await indexSharedRepo(ctx.store, candidate).catch(() => undefined);
        }
      }
      const hits = searchRepoIndex(ctx.store, String(args.query || ''), { label: repoLabel, limit: args.limit ? Number(args.limit) : 10 });
      if (!hits.length) return `No indexed symbol/file matches for "${args.query}". Run repo_memory({ action: "index", repo: "..." }) if the repo was not indexed yet.`;
      return hits.map((h) => `- [${h.repoLabel}] ${h.relPath}${h.symbols.length ? ` — symbols: ${h.symbols.slice(0, 8).join(', ')}` : ''}${h.preview ? `\n  ${h.preview.slice(0, 160)}` : ''}`).join('\n');
    },
  };
}
