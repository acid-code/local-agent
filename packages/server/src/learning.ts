import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { hebrewVariants, stripNiqqud } from '@local-agent/shared';
import { discoverRules, rulesBrief } from './rules.js';
import { OWNER_ID } from './accounts.js';
import type { Store } from './db.js';
import { listSkills, renderSkillMd, saveSkill } from './skills.js';
import type { Tool } from './tools.js';
import { now } from './util.js';
import { revertBatches } from './coding.js';

/**
 * Ideas borrowed from Hermes Agent: capped memory files, a skill learning loop, full-text search of past chats,
 * project rule files loaded from workspaces, and rollback of a reply's edits.
 */

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });

// ── Capped memory files ──────────────────────────────────────────────────────

export const MEMORY_CAPS = {
  user: 1500,
  taste: 1500,
  lessons: 2500,
  notes: 3000,
  goals: 2500,
  heartbeat: 2000,
  autonomy: 2000,
} as const;
export type MemoryKind = keyof typeof MEMORY_CAPS;
export const PERSONA_MEMORY_KINDS = ['user', 'taste', 'lessons', 'notes'] as const;
export const SHARED_BRAIN_KINDS = ['user', 'taste', 'lessons', 'goals', 'heartbeat', 'autonomy'] as const;
export type SharedBrainKind = (typeof SHARED_BRAIN_KINDS)[number];
const PROMPT_BRIEF_KINDS: readonly MemoryKind[] = ['user', 'taste', 'lessons', 'goals', 'autonomy', 'notes'];
const MEMORY_TITLES: Record<MemoryKind, string> = {
  user: 'USER',
  taste: 'TASTE',
  lessons: 'LESSONS',
  notes: 'NOTES',
  goals: 'GOALS',
  heartbeat: 'HEARTBEAT',
  autonomy: 'AUTONOMY',
};

export function isMemoryKind(value: string): value is MemoryKind {
  return Object.prototype.hasOwnProperty.call(MEMORY_CAPS, value);
}

export function isSharedBrainKind(value: string): value is SharedBrainKind {
  return (SHARED_BRAIN_KINDS as readonly string[]).includes(value);
}

export function sharedBrainId(ownerId: string): string {
  return `__brain__:${ownerId || OWNER_ID}`;
}

export function brainDir(dataDir: string): string {
  return path.join(dataDir, 'brain');
}

export function syncBrainFileToDisk(dataDir: string | undefined, ownerId: string, kind: SharedBrainKind, content: string): void {
  if (!dataDir || (ownerId || OWNER_ID) !== OWNER_ID) return;
  try {
    const dir = brainDir(dataDir);
    fsSync.mkdirSync(dir, { recursive: true });
    fsSync.writeFileSync(path.join(dir, `${MEMORY_TITLES[kind]}.md`), content ? `${content}\n` : '', 'utf8');
  } catch { /* disk mirror is best-effort */ }
}

export function seedBrainFromDisk(store: Store, ownerId: string, kind: SharedBrainKind, dataDir?: string): string {
  const targetId = sharedBrainId(ownerId);
  const existing = readMemoryFile(store, targetId, kind);
  if (existing || !dataDir || (ownerId || OWNER_ID) !== OWNER_ID) return existing;
  try {
    const file = path.join(brainDir(dataDir), `${MEMORY_TITLES[kind]}.md`);
    if (!fsSync.existsSync(file)) return '';
    const raw = fsSync.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').trim();
    if (!raw) return '';
    const trimmed = raw.slice(0, MEMORY_CAPS[kind]).trim();
    writeMemoryFile(store, targetId, kind, trimmed);
    return trimmed;
  } catch {
    return '';
  }
}

function ensureMemory(store: Store) {
  store.db.exec('CREATE TABLE IF NOT EXISTS memory_files (agent_id TEXT NOT NULL, kind TEXT NOT NULL, content TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (agent_id, kind))');
}

export function readMemoryFile(store: Store, agentId: string, kind: MemoryKind): string {
  ensureMemory(store);
  return (store.db.prepare('SELECT content FROM memory_files WHERE agent_id = ? AND kind = ?').get(agentId, kind) as { content: string } | undefined)?.content ?? '';
}

export function writeMemoryFile(store: Store, agentId: string, kind: MemoryKind, content: string) {
  ensureMemory(store);
  const text = content.replace(/\r\n/g, '\n').trim();
  if (text.length > MEMORY_CAPS[kind]) throw Object.assign(new Error(`${MEMORY_TITLES[kind]} holds at most ${MEMORY_CAPS[kind]} characters (got ${text.length}). Shorten it first.`), { statusCode: 400 });
  store.db.prepare('INSERT INTO memory_files (agent_id, kind, content, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(agent_id, kind) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at').run(agentId, kind, text, now());
  return text;
}

export function readSharedBrainFile(store: Store, ownerId: string, kind: SharedBrainKind, dataDir?: string): string {
  return seedBrainFromDisk(store, ownerId, kind, dataDir);
}

export function writeSharedBrainFile(store: Store, ownerId: string, kind: SharedBrainKind, content: string, dataDir?: string): string {
  const saved = writeMemoryFile(store, sharedBrainId(ownerId), kind, content);
  syncBrainFileToDisk(dataDir, ownerId, kind, saved);
  return saved;
}

export function sharedBrainFiles(store: Store, ownerId: string, dataDir?: string) {
  return SHARED_BRAIN_KINDS.map((kind) => ({
    kind,
    title: MEMORY_TITLES[kind],
    filename: `${MEMORY_TITLES[kind]}.md`,
    cap: MEMORY_CAPS[kind],
    content: readSharedBrainFile(store, ownerId, kind, dataDir),
  }));
}

export function memoryFiles(store: Store, agentId: string) {
  return PERSONA_MEMORY_KINDS.map((kind) => ({ kind, title: MEMORY_TITLES[kind], cap: MEMORY_CAPS[kind], content: readMemoryFile(store, agentId, kind) }));
}

export function combinedMemory(store: Store, agentId: string, kind: MemoryKind, opts: { ownerId?: string; dataDir?: string } = {}): string {
  const persona = readMemoryFile(store, agentId, kind);
  const shared = isSharedBrainKind(kind) && opts.ownerId ? readSharedBrainFile(store, opts.ownerId, kind, opts.dataDir) : '';
  if (!shared) return persona;
  if (!persona) return shared;
  const seen = new Set(shared.split('\n').map((l) => l.trim()).filter(Boolean));
  const extra = persona.split('\n').filter((l) => {
    const trimmed = l.trim();
    return !trimmed || !seen.has(trimmed);
  });
  return [shared, ...extra].filter(Boolean).join('\n').trim();
}

/** Always in the system prompt (they are small by design). */
export function memoryBrief(store: Store, agentId: string, opts: { ownerId?: string; dataDir?: string } = {}): string {
  const parts = PROMPT_BRIEF_KINDS
    .map((kind) => ({ kind, title: MEMORY_TITLES[kind], cap: MEMORY_CAPS[kind], content: combinedMemory(store, agentId, kind, opts) }))
    .filter((file) => file.content);
  if (!parts.length) {
    return '\n\nYour memory files are empty. Use memory_file to keep durable facts: USER (person & environment), TASTE (quality bar & preferences), LESSONS (pitfalls & fixes), GOALS (standing goals), AUTONOMY (permission boundaries), NOTES (working knowledge).';
  }
  return `\n\nYour memory files (keep them short; consolidate when near the cap):\n${parts.map((file) => `## ${file.title} (${file.content.length}/${file.cap})\n${file.content}`).join('\n')}`;
}

export function memoryFileTool(): Tool {
  return {
    name: 'memory_file',
    description: `Structured capped memory files. USER (${MEMORY_CAPS.user} chars): durable facts about the person & environment. TASTE (${MEMORY_CAPS.taste} chars): quality bar, UI/engineering standards & dislikes. LESSONS (${MEMORY_CAPS.lessons} chars): pitfalls and fixes. GOALS (${MEMORY_CAPS.goals} chars): standing goals & monitors. HEARTBEAT (${MEMORY_CAPS.heartbeat} chars): idle watchlist. AUTONOMY (${MEMORY_CAPS.autonomy} chars): action boundaries. NOTES (${MEMORY_CAPS.notes} chars): your own working knowledge. Pass scope="shared" to update account-wide Brain files across all personas, or omit/scope="persona" for this persona. action: read | append (text) | replace (text, to consolidate).`,
    parameters: obj({
      file: { type: 'string', enum: ['user', 'taste', 'lessons', 'goals', 'heartbeat', 'autonomy', 'notes'] },
      action: { type: 'string', enum: ['read', 'append', 'replace'] },
      text: { type: 'string' },
      scope: { type: 'string', enum: ['persona', 'shared'] },
    }, ['file', 'action']),
    mutates: () => false,
    approval: () => null,
    async execute(args, ctx) {
      const kind = (isMemoryKind(String(args.file)) ? String(args.file) : 'notes') as MemoryKind;
      const scope = args.scope === 'shared' ? 'shared' : 'persona';
      if (scope === 'shared' && !isSharedBrainKind(kind)) {
        return 'Refused: NOTES is persona-scoped only. Use scope="persona" for notes, or scope="shared" for user, taste, or lessons.';
      }
      const ownerId = ctx.agent.ownerId || OWNER_ID;
      const current = scope === 'shared' && isSharedBrainKind(kind)
        ? readSharedBrainFile(ctx.store, ownerId, kind, ctx.libraryDir)
        : readMemoryFile(ctx.store, ctx.agent.id, kind);
      const label = scope === 'shared' ? `Shared ${MEMORY_TITLES[kind]}` : MEMORY_TITLES[kind];
      if (args.action === 'read') return current ? `${label} (${current.length}/${MEMORY_CAPS[kind]}):\n${current}` : `${label} is empty.`;
      const text = String(args.text || '').trim();
      if (!text) throw new Error('Pass text.');
      const next = args.action === 'replace' ? text : (current ? `${current}\n${text}` : text);
      if (next.length > MEMORY_CAPS[kind]) {
        return `Refused: ${label} would be ${next.length}/${MEMORY_CAPS[kind]} characters. Consolidate: merge duplicates, drop stale lines, then call replace with the shorter whole file.\nCurrent ${label}:\n${current}`;
      }
      if (scope === 'shared' && isSharedBrainKind(kind)) {
        writeSharedBrainFile(ctx.store, ownerId, kind, next, ctx.libraryDir);
      } else {
        writeMemoryFile(ctx.store, ctx.agent.id, kind, next);
      }
      return `${label} saved (${next.length}/${MEMORY_CAPS[kind]}).`;
    },
  };
}

// ── Skill learning loop ──────────────────────────────────────────────────────

export function proposeSkillTool(): Tool {
  return {
    name: 'propose_skill',
    description: 'Create or update a shared skill (and optionally attach a reusable executable script) so EVERY persona can use it via load_skill and run_skill_script. The user approves it first. Pass name, description (when to use it, one line), body (Markdown steps, commands, pitfalls), optional slug to update an existing skill, and optional scriptName + scriptBody to create a shared script/tool.',
    parameters: obj({
      name: { type: 'string' },
      description: { type: 'string' },
      body: { type: 'string' },
      slug: { type: 'string' },
      scriptName: { type: 'string', description: 'Optional filename (e.g. build-deck.py or check.sh) saved under this skill\'s scripts/ folder for all personas to run via run_skill_script.' },
      scriptBody: { type: 'string', description: 'Optional script source code when scriptName is provided.' },
    }, ['name', 'description', 'body']),
    mutates: () => true,
    approval: (args, ctx) => {
      const existing = args.slug && ctx ? listSkills(ctx.store).find((skill) => skill.slug === String(args.slug)) : null;
      const head = existing ? `Update skill “${existing.name}” to v${existing.version + 1}` : `Save new skill “${String(args.name || '').slice(0, 60)}”`;
      const scriptTag = args.scriptName ? ` (+ script ${String(args.scriptName).slice(0, 40)})` : '';
      return `${head}${scriptTag}: ${String(args.description || '').slice(0, 160)}`;
    },
    async execute(args, ctx) {
      const name = String(args.name || '').trim().slice(0, 80);
      const description = String(args.description || '').trim().replace(/\s+/g, ' ').slice(0, 300);
      const body = String(args.body || '').trim().slice(0, 20_000);
      if (!name || !description || !body) throw new Error('name, description and body are all needed.');
      if (body.length < 40) throw new Error('Skill body is too short; include concrete steps, commands, or pitfalls.');
      const existing = listSkills(ctx.store);
      let targetSlug = args.slug ? String(args.slug).trim() : undefined;
      if (!targetSlug) {
        const dup = existing.find((s) => s.name.toLowerCase() === name.toLowerCase());
        if (dup) targetSlug = dup.slug;
      }
      const skill = await saveSkill(ctx.store, ctx.libraryDir || '', renderSkillMd({ name, description, body }), targetSlug);
      let scriptNote = '';
      if (args.scriptName && args.scriptBody && ctx.libraryDir) {
        const safeName = path.basename(String(args.scriptName).trim()).replace(/[^a-zA-Z0-9._-]+/g, '_');
        if (safeName && !safeName.startsWith('.')) {
          const scriptDir = path.join(ctx.libraryDir, 'skills', skill.slug, 'scripts');
          await fs.mkdir(scriptDir, { recursive: true });
          const scriptPath = path.join(scriptDir, safeName);
          await fs.writeFile(scriptPath, String(args.scriptBody).slice(0, 40_000), { encoding: 'utf8', mode: 0o755 });
          scriptNote = ` Attached shared script skills/${skill.slug}/scripts/${safeName} (any persona can run it with run_skill_script).`;
        }
      }
      return `Saved shared skill ${skill.slug} v${skill.version}.${scriptNote} Every persona can now load and use it.`;
    },
  };
}

/**
 * Nudge after a task that took many steps and worked: once per run, skipped when a skill was already saved this run
 * or the latest tool step failed. New text-only skills save without asking; the chat shows "Saved skill X" with Edit/Delete.
 */
export function skillNudge(turn: number, toolNames: string[], run: { proposed?: boolean; lastFailed?: boolean; loaded?: string[] } = {}): string {
  if (turn < 4 || !toolNames.includes('propose_skill') || run.proposed || run.lastFailed) return '';
  const update = run.loaded?.length ? ` You used the skill ${run.loaded.join(', ')}: if you learned something new, update it with propose_skill and its slug instead.` : '';
  return `\n\nThis task has taken several steps. Before your final answer, if it worked and the steps would help next time, call propose_skill once with concrete steps, commands and pitfalls. The user sees a notice and can edit or delete it. Skip it for one-off work.${update}`;
}

// ── Search past chats ────────────────────────────────────────────────────────

const ftsReady = new WeakSet<Store>();
/**
 * Past-chat search index. Trigram tokens match inside words, which Hebrew needs (prefixes are glued on: הבית holds בית)
 * and English does not mind. The older unicode61 table is dropped once.
 */
function syncFts(store: Store) {
  if (!ftsReady.has(store)) {
    store.db.exec('DROP TABLE IF EXISTS messages_fts; DROP TABLE IF EXISTS messages_fts_state');
    store.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS messages_tri USING fts5(content, message_id UNINDEXED, session_id UNINDEXED, tokenize = 'trigram remove_diacritics 1')`);
    store.db.exec('CREATE TABLE IF NOT EXISTS messages_tri_state (id INTEGER PRIMARY KEY CHECK (id = 1), last_rowid INTEGER NOT NULL)');
    ftsReady.add(store);
  }
  const last = (store.db.prepare('SELECT last_rowid AS r FROM messages_tri_state WHERE id = 1').get() as { r: number } | undefined)?.r ?? 0;
  const rows = store.db.prepare(`SELECT rowid AS r, id, session_id, content FROM messages WHERE rowid > ? AND role IN ('user', 'assistant') ORDER BY rowid LIMIT 5000`).all(last) as { r: number; id: string; session_id: string; content: string }[];
  if (!rows.length) return;
  const insert = store.db.prepare('INSERT INTO messages_tri (content, message_id, session_id) VALUES (?, ?, ?)');
  for (const row of rows) insert.run(stripNiqqud(row.content.slice(0, 20_000)), row.id, row.session_id);
  store.db.prepare('INSERT INTO messages_tri_state (id, last_rowid) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET last_rowid = excluded.last_rowid').run(rows[rows.length - 1]!.r);
  if (rows.length === 5000) syncFts(store);
}

/** Trigram MATCH terms: words of 3+ letters, Hebrew ones also without their prefixes. Shorter words cannot match a trigram index. */
export function ftsQuery(text: string) {
  const words = stripNiqqud(text.toLowerCase()).match(/[\p{L}\p{N}_]{3,}/gu) ?? [];
  const terms = new Set<string>();
  for (const word of words.slice(0, 8)) {
    for (const form of /[\u05D0-\u05EA]/.test(word) ? hebrewVariants(word) : [word]) if (form.length >= 3) terms.add(form);
  }
  return [...terms].map((term) => `"${term.replace(/"/g, '""')}"`).join(' OR ');
}

/** A short window around the first match, whole words, with matches wrapped in «». Works for Hebrew prefixes too. */
export function snippetOf(body: string, terms: string[], width = 90) {
  const lower = body.toLowerCase();
  const at = terms.map((term) => lower.indexOf(term)).filter((index) => index >= 0).sort((a, b) => a - b)[0] ?? 0;
  let start = Math.max(0, at - width / 2);
  let end = Math.min(body.length, at + width);
  while (start > 0 && /\S/.test(body[start - 1]!)) start -= 1;
  while (end < body.length && /\S/.test(body[end]!)) end += 1;
  let text = body.slice(start, end).replace(/\s+/g, ' ').trim();
  if (terms.length) {
    const pattern = new RegExp(`(${terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'giu');
    text = text.replace(pattern, '«$1»');
  }
  return `${start > 0 ? '… ' : ''}${text}${end < body.length ? ' …' : ''}`;
}

export function searchChats(store: Store, opts: { query: string; ownerId: string; exclude?: string | null; limit?: number }) {
  syncFts(store);
  const match = ftsQuery(opts.query);
  const ftsHits = match
    ? (store.db.prepare(`SELECT f.session_id AS sid, f.message_id AS mid, f.content AS body, bm25(messages_tri) AS score
        FROM messages_tri f JOIN chat_sessions s ON s.id = f.session_id
        WHERE messages_tri MATCH ? AND s.owner_id = ? AND s.archived = 0 AND (? IS NULL OR f.session_id <> ?)
        ORDER BY score LIMIT 60`).all(match, opts.ownerId, opts.exclude ?? null, opts.exclude ?? null) as { sid: string; mid: string; body: string; score: number }[])
    : [];
  const terms = [...new Set((match.match(/"((?:[^"]|"")+)"/g) ?? []).map((term) => term.slice(1, -1).replace(/""/g, '"')))].sort((a, b) => b.length - a.length);
  // Hybrid RRF fusion: combine FTS5 lexical hits with token-similarity scoring over recent summaries/messages.
  const k = 60;
  const rrf = new Map<string, { sid: string; hits: { mid: string; snip: string }[]; score: number }>();
  ftsHits.forEach((hit, rank) => {
    const group = rrf.get(hit.sid) ?? { sid: hit.sid, hits: [], score: 0 };
    group.score += 1 / (k + rank + 1);
    if (group.hits.length < 3 && !group.hits.some((h) => h.mid === hit.mid)) {
      group.hits.push({ mid: hit.mid, snip: snippetOf(hit.body, terms) });
    }
    rrf.set(hit.sid, group);
  });
  const qWords = new Set(stripNiqqud(opts.query.toLowerCase()).match(/[\p{L}\p{N}_]{2,}/gu) ?? []);
  if (qWords.size > 0) {
    const recent = store.db.prepare(`SELECT m.session_id AS sid, m.id AS mid, m.content AS body
      FROM messages m JOIN chat_sessions s ON s.id = m.session_id
      WHERE s.owner_id = ? AND s.archived = 0 AND m.role IN ('user','assistant') AND (? IS NULL OR m.session_id <> ?)
      ORDER BY m.rowid DESC LIMIT 200`).all(opts.ownerId, opts.exclude ?? null, opts.exclude ?? null) as { sid: string; mid: string; body: string }[];
    const semScored = recent.map((row) => {
      const words = new Set(stripNiqqud(row.body.toLowerCase()).match(/[\p{L}\p{N}_]{2,}/gu) ?? []);
      let overlap = 0;
      for (const w of qWords) if (words.has(w)) overlap += 1;
      const score = overlap / Math.sqrt(qWords.size * Math.max(1, words.size));
      return { ...row, score };
    }).filter((r) => r.score > 0.08).sort((a, b) => b.score - a.score).slice(0, 30);
    semScored.forEach((hit, rank) => {
      const group = rrf.get(hit.sid) ?? { sid: hit.sid, hits: [], score: 0 };
      group.score += 0.85 / (k + rank + 1);
      if (group.hits.length < 3 && !group.hits.some((h) => h.mid === hit.mid)) {
        group.hits.push({ mid: hit.mid, snip: snippetOf(hit.body, [...qWords]) });
      }
      rrf.set(hit.sid, group);
    });
  }
  return [...rrf.values()].sort((a, b) => b.score - a.score).slice(0, Math.min(10, opts.limit ?? 5)).map((group) => {
    const session = store.getSession(group.sid)!;
    const summaries = store.listSummaries(group.sid);
    const summary = summaries.at(-1)?.content || session.summary || '';
    return { sessionId: group.sid, title: session.title, updatedAt: session.updatedAt, summary: summary.slice(0, 600), hits: group.hits };
  });
}

export function searchChatsTool(): Tool {
  return {
    name: 'search_chats',
    description: 'Full-text search across your past chats with this person. Returns matching chats with their summary and the best snippets. Cite as [msg:<id>]; read a whole message with find_context id.',
    parameters: obj({ query: { type: 'string' }, limit: { type: 'number' } }, ['query']),
    mutates: () => false,
    approval: () => null,
    async execute(args, ctx) {
      const results = searchChats(ctx.store, { query: String(args.query || ''), ownerId: ctx.agent.ownerId || OWNER_ID, exclude: ctx.sessionId, limit: Number(args.limit) || 5 });
      if (!results.length) return 'No past chat matches.';
      return results.map((row) => `• “${row.title}” (${row.updatedAt.slice(0, 10)})${row.summary ? `\n  Summary: ${row.summary}` : ''}\n${row.hits.map((hit) => `  [msg:${hit.mid}] ${hit.snip}`).join('\n')}`).join('\n');
    },
  };
}

// ── Project rule files ───────────────────────────────────────────────────────

/** Kept for callers that only have roots: every rule file on. See rules.ts for discovery and per-chat switches. */
export function projectRules(roots: { label: string; path: string }[], disabled?: Set<string>): string {
  return rulesBrief(discoverRules(roots, disabled));
}

// ── Rollback ─────────────────────────────────────────────────────────────────

/** Undo every edit checkpoint a reply made, newest first. */
export async function rollbackRun(store: Store, runId: string) {
  const rows = store.db.prepare('SELECT id FROM edit_batches WHERE run_id = ? AND reverted_at IS NULL ORDER BY created_at DESC, rowid DESC').all(runId) as { id: string }[];
  return rows.length ? revertBatches(store, rows.map((row) => row.id)) : 0;
}
