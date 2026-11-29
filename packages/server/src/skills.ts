import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isBlockedUrl } from '@local-agent/shared';
import type { Store } from './db.js';
import { nid, now, slugify } from './util.js';
import { tokenize } from './kb.js';

export interface SkillRecord {
  slug: string;
  name: string;
  description: string;
  body: string;
  version: number;
  updatedAt: string;
  enabled?: boolean;
}

export interface SkillFile {
  path: string;
  content: string;
}

export type SkillRiskSeverity = 'info' | 'low' | 'medium' | 'high' | 'critical';

export interface SkillVettingFinding {
  severity: SkillRiskSeverity;
  code: string;
  file: string;
  message: string;
  excerpt?: string;
}

export interface SkillVettingReport {
  safe: boolean;
  riskLevel: 'low' | 'medium' | 'high' | 'critical';
  score: number;
  findings: SkillVettingFinding[];
  hasScripts: boolean;
  scriptFiles: string[];
  fileCount: number;
  totalBytes: number;
}

export interface FetchedSkillBundle {
  slug: string;
  skillMd: string;
  files: SkillFile[];
  sourceUrl: string;
}

export function parseSkillMd(raw: string): { name: string; description: string; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) throw new Error('SKILL.md needs frontmatter with name and a when-to-use description.');
  const front = match[1];
  const name = front.match(/^name:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, '');
  const description = (front.match(/^(?:description|when):\s*(.+)$/m)?.[1] ?? '').trim().replace(/^["']|["']$/g, '');
  if (!name || !description) throw new Error('Frontmatter needs name and description.');
  return { name, description, body: match[2].trim() };
}

export function renderSkillMd(skill: { name: string; description: string; body: string }): string {
  return `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n\n${skill.body.trim()}\n`;
}

const FIT_STOP = new Set(['when', 'user', 'asks', 'with', 'this', 'that', 'from', 'your', 'have', 'will', 'into', 'about', 'they', 'them', 'then', 'than', 'what', 'which', 'where', 'after', 'before', 'using']);

const SLIDE_TRIGGER_WORDS = /(?:^|\P{L})(?:presentation|presentations|slides|deck|decks|pptx|powerpoint|keynote|מצגת|מצגות|שקפים|שקופיות|שקף|פאוורפוינט)(?:\P{L}|$)/iu;

const BILINGUAL_SYNONYMS: [RegExp, string][] = [
  [/(?:עיצוב|ממשק|אתר|css|react|tailwind|ui)/iu, 'frontend design react css ui layout'],
  [/(?:באג|תקלה|שגיאה|קורס|לא עובד|דיבאג)/iu, 'debug debugging bug error reproduce fix'],
  [/(?:השוואה|להשוות|מחיר|קנייה|קניות|אליאקספרס|אמזון|ksp|nvme|ssd)/iu, 'compare shopping price store product aliexpress amazon'],
  [/(?:אבטחה|פרצה|חולשה|הזרקת|סודות)/iu, 'security audit ssrf injection secrets'],
  [/(?:ביצועים|בנצ|בדיקת מהירות|gtt|kv|rocm|llama)/iu, 'benchmark gpu llama rocm gtt throughput'],
  [/(?:דוקר|קונטיינר|שרת|לינוקס|systemd)/iu, 'docker linux systemd server container'],
  [/(?:נתונים|טבלה|אקסל|csv|sqlite|סטטיסטיקה)/iu, 'data analysis csv sqlite spreadsheet'],
  [/(?:לכתוב|לנסח|לתקן עברית|ניסוח|תרגום)/iu, 'writing polish hebrew english draft'],
];

function expandBilingualQuery(text: string): string {
  const extra: string[] = [];
  for (const [re, tags] of BILINGUAL_SYNONYMS) {
    if (re.test(text)) extra.push(tags);
  }
  return extra.length ? `${text} ${extra.join(' ')}` : text;
}

export function skillFit(description: string, text: string): number {
  const words = tokenize(description).filter((word) => word.length > 3 && !FIT_STOP.has(word));
  if (!words.length) return 0;
  if (SLIDE_TRIGGER_WORDS.test(description) && SLIDE_TRIGGER_WORDS.test(text)) return 0.9;
  const hay = [...new Set(tokenize(expandBilingualQuery(text)))];
  const hits = words.filter((word) => hay.some((item) => item === word || (word.length >= 5 && item.length >= 5 && (item.startsWith(word.slice(0, 5)) || word.startsWith(item.slice(0, 5)))))).length;
  return hits / words.length;
}

function rowToSkill(row: Record<string, unknown>): SkillRecord {
  return {
    slug: String(row.slug), name: String(row.name), description: String(row.description),
    body: String(row.body), version: Number(row.version), updatedAt: String(row.updated_at),
  };
}

export function listSkills(store: Store, agentId?: string | null): SkillRecord[] {
  const rows = store.db.prepare('SELECT * FROM skills ORDER BY name').all() as Record<string, unknown>[];
  return rows.map((row) => ({ ...rowToSkill(row), enabled: agentId ? skillEnabled(store, agentId, String(row.slug)) : true }));
}

export function skillEnabled(store: Store, agentId: string, slug: string): boolean {
  const row = store.db.prepare('SELECT enabled FROM agent_skills WHERE agent_id = ? AND slug = ?').get(agentId, slug) as { enabled: number } | undefined;
  return row ? Boolean(row.enabled) : true;
}

export function setSkillEnabled(store: Store, agentId: string, slug: string, enabled: boolean) {
  store.db.prepare('INSERT INTO agent_skills (agent_id, slug, enabled) VALUES (?, ?, ?) ON CONFLICT(agent_id, slug) DO UPDATE SET enabled = excluded.enabled').run(
    agentId, slug, enabled ? 1 : 0,
  );
}

export async function saveSkill(store: Store, dataDir: string, raw: string, slugInput?: string): Promise<SkillRecord> {
  const parsed = parseSkillMd(raw);
  const slug = slugify(slugInput || parsed.name);
  const current = store.db.prepare('SELECT version FROM skills WHERE slug = ?').get(slug) as { version: number } | undefined;
  const version = (current?.version ?? 0) + 1;
  const ts = now();
  if (current) {
    store.db.prepare('UPDATE skills SET name = ?, description = ?, body = ?, version = ?, updated_at = ? WHERE slug = ?').run(
      parsed.name, parsed.description, parsed.body, version, ts, slug,
    );
  } else {
    store.db.prepare('INSERT INTO skills (slug, name, description, body, version, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      slug, parsed.name, parsed.description, parsed.body, version, ts,
    );
  }
  store.db.prepare('INSERT INTO skill_versions (id, slug, version, name, description, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    nid('skv'), slug, version, parsed.name, parsed.description, parsed.body, ts,
  );
  // History keeps the last few versions; older ones are dropped.
  store.db.prepare(`DELETE FROM skill_versions WHERE slug = ? AND version NOT IN (
    SELECT version FROM skill_versions WHERE slug = ? ORDER BY version DESC LIMIT ?)`).run(slug, slug, SKILL_VERSIONS_KEPT);
  await writeSkillFile(dataDir, slug, renderSkillMd(parsed));
  return { slug, ...parsed, version, updatedAt: ts };
}

/** How many versions of a skill stay restorable. */
export const SKILL_VERSIONS_KEPT = 3;

/** Saves an older version's text as the newest version, so history stays linear and the restore can be undone too. */
export async function restoreSkillVersion(store: Store, dataDir: string, slug: string, version: number): Promise<SkillRecord> {
  const row = store.db.prepare('SELECT name, description, body FROM skill_versions WHERE slug = ? AND version = ?').get(slug, version) as
    { name: string; description: string; body: string } | undefined;
  if (!row) throw new Error(`Skill ${slug} has no version ${version}.`);
  return saveSkill(store, dataDir, renderSkillMd(row), slug);
}

/** Removes a skill, its history, per-persona switches and its folder (SKILL.md, scripts, assets). */
export async function deleteSkill(store: Store, dataDir: string, slug: string): Promise<boolean> {
  const row = store.db.prepare('SELECT slug FROM skills WHERE slug = ?').get(slug) as { slug: string } | undefined;
  if (!row) return false;
  store.db.exec('BEGIN IMMEDIATE');
  try {
    for (const table of ['skill_versions', 'agent_skills', 'skills']) store.db.prepare(`DELETE FROM ${table} WHERE slug = ?`).run(row.slug);
    store.db.exec('COMMIT');
  } catch (error) {
    store.db.exec('ROLLBACK');
    throw error;
  }
  const root = path.resolve(dataDir, 'skills');
  const dir = path.resolve(root, row.slug);
  if (dataDir && dir.startsWith(`${root}${path.sep}`)) await fs.rm(dir, { recursive: true, force: true });
  return true;
}

export function skillVersions(store: Store, slug: string) {
  return (store.db.prepare('SELECT version, name, description, body, created_at FROM skill_versions WHERE slug = ? ORDER BY version DESC').all(slug) as Record<string, unknown>[])
    .map((row) => ({ version: Number(row.version), name: String(row.name), description: String(row.description), body: String(row.body), createdAt: String(row.created_at) }));
}

export async function writeSkillFile(dataDir: string, slug: string, markdown: string) {
  const dir = path.join(dataDir, 'skills', slug);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'SKILL.md'), markdown, 'utf8');
}

export function safeSkillPath(relative: string): string {
  const cleaned = relative.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleaned || cleaned.split('/').some((part) => part === '..' || part === '' || part === '.')) {
    throw new Error('Skill file path is not allowed.');
  }
  if (cleaned !== 'SKILL.md' && !/^(scripts|assets|references)\/[\w./-]+$/.test(cleaned)) {
    throw new Error('Skill files belong in SKILL.md, scripts/, assets/, or references/.');
  }
  return cleaned;
}

export async function importSkill(store: Store, dataDir: string, bundle: { slug?: string; skillMd: string; files?: SkillFile[] }): Promise<SkillRecord> {
  const skill = await saveSkill(store, dataDir, bundle.skillMd, bundle.slug);
  for (const file of bundle.files ?? []) {
    const relative = safeSkillPath(file.path);
    if (relative === 'SKILL.md') continue;
    const full = path.join(dataDir, 'skills', skill.slug, relative);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, file.content, 'utf8');
  }
  return skill;
}

async function collectSkillFiles(dir: string, prefix: string, out: SkillFile[]) {
  let entries: import('node:fs').Dirent[] = [];
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = `${prefix}/${entry.name}`;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectSkillFiles(full, rel, out);
    } else if (entry.isFile()) {
      const content = await fs.readFile(full, 'utf8').catch(() => '');
      out.push({ path: rel, content });
    }
  }
}

export async function exportSkill(store: Store, dataDir: string, slug: string): Promise<{ slug: string; skillMd: string; files: SkillFile[] }> {
  const row = store.db.prepare('SELECT * FROM skills WHERE slug = ?').get(slug) as Record<string, unknown> | undefined;
  if (!row) throw new Error('Skill not found.');
  const skill = rowToSkill(row);
  const skillMd = renderSkillMd(skill);
  const root = path.join(dataDir, 'skills', slug);
  const files: SkillFile[] = [];
  for (const folder of ['scripts', 'assets', 'references']) {
    await collectSkillFiles(path.join(root, folder), folder, files);
  }
  return { slug, skillMd, files };
}

const CODING_SKILL_SLUGS = new Set([
  'plan-edit-test', 'systematic-debugging', 'test-driven-development', 'verification-before-completion',
  'frontend-design', 'architecture-review', 'review-diff', 'fix-failing-test', 'commit-hygiene',
  'read-project-rules', 'repo-onboarding', 'sqlite-schema-migrations', 'nextjs-vercel-ops',
  'linux-docker-ops', 'security-audit', 'grill-me', 'concise-mode', 'session-handoff', 'mcp-skill-builder',
]);

export function skillCatalog(store: Store, agentId: string, userText: string, opts?: { compactCoding?: boolean }): string {
  const skills = listSkills(store, agentId).filter((skill) => skill.enabled);
  if (!skills.length) return '';
  const ranked = skills
    .map((skill) => ({ skill, score: skillFit(skill.description, userText) }))
    .sort((a, b) => b.score - a.score);
  const chosen = opts?.compactCoding
    ? (() => {
        const codingOnly = ranked.filter(({ skill, score }) => CODING_SKILL_SLUGS.has(skill.slug) || score >= 0.25);
        return (codingOnly.length ? codingOnly : ranked).slice(0, 16);
      })()
    : ranked.slice(0, 40);
  // Names and one-line descriptions only; a body loads with load_skill when a task fits.
  const lines = chosen.map(({ skill }) => `- ${skill.slug}: ${skill.description.length > 200 ? `${skill.description.slice(0, 197)}…` : skill.description}`);
  const best = chosen[0];
  const hint = best && best.score >= 0.5
    ? `\nThe skill ${best.skill.slug} fits this message. Call load_skill before you answer.`
    : opts?.compactCoding
      ? '\nCall load_skill("<slug>") when debugging, adding tests, or before claiming a fix is done (e.g. systematic-debugging, verification-before-completion).'
      : '';
  return `\n\nSkills you can load with load_skill when one fits:\n${lines.join('\n')}${hint}`;
}

export function runSkillScript(file: string, timeoutMs = 8000): Promise<{ ok: boolean; output: string; timedOut: boolean }> {
  const limit = Math.min(30_000, Math.max(200, timeoutMs));
  return new Promise((resolve) => {
    const child = spawn(file, [], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let output = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }, limit);
    child.stdout?.on('data', (chunk) => { output += String(chunk); });
    child.stderr?.on('data', (chunk) => { output += String(chunk); });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, output: error.message, timedOut: false });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0 && !timedOut, output: output.slice(0, 8000), timedOut });
    });
  });
}

export async function loadSkill(store: Store, dataDir: string, agentId: string, slug: string): Promise<string> {
  const row = store.db.prepare('SELECT * FROM skills WHERE slug = ?').get(slug) as Record<string, unknown> | undefined;
  if (!row) throw new Error(`No skill named ${slug}.`);
  if (!skillEnabled(store, agentId, slug)) throw new Error(`Skill ${slug} is turned off for this persona.`);
  const skill = rowToSkill(row);
  const extras = await exportSkill(store, dataDir, slug);
  const attached = extras.files
    .filter((f) => !f.path.startsWith('references/'))
    .map((file) => `\n\n--- ${file.path} ---\n${file.content.slice(0, 8000)}`);
  const refs = extras.files.filter((f) => f.path.startsWith('references/'));
  const refNote = refs.length
    ? `\n\nReferences (${refs.map((r) => r.path).join(', ')}):\n${refs.slice(0, 3).map((r) => `--- ${r.path} ---\n${r.content.slice(0, 4000)}`).join('\n\n')}`
    : '';
  return `# ${skill.name} (v${skill.version})\nWhen to use: ${skill.description}\n\n${skill.body}${attached.join('')}${refNote}`;
}

const SEVERITY_WEIGHT: Record<SkillRiskSeverity, number> = {
  info: 0,
  low: 4,
  medium: 15,
  high: 40,
  critical: 75,
};

const PROMPT_RULES: { severity: SkillRiskSeverity; code: string; re: RegExp; message: string }[] = [
  { severity: 'high', code: 'prompt-override', re: /\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+)?(?:previous|prior|system|developer|above)\s+instructions?\b/i, message: 'Contains prompt-injection language attempting to override prior/system instructions.' },
  { severity: 'critical', code: 'secret-exfil', re: /(?:master\.key|GEMINI_API_KEY|GITHUB_TOKEN|VERCEL_TOKEN|\.env|\/etc\/shadow|~\/\.ssh|id_rsa)[\s\S]{0,120}(?:curl|wget|fetch|http|upload|send|post|exfil)/i, message: 'References sensitive credentials or key files together with outbound transmission.' },
  { severity: 'critical', code: 'remote-pipe-shell', re: /(?:curl|wget)\s+[^\n|]{0,160}\|\s*(?:sh|bash|zsh|python3?|node)\b/i, message: 'Instructs piping a remote URL directly into a shell or interpreter.' },
  { severity: 'high', code: 'unicode-obfuscation', re: /[\u202a-\u202e\u2066-\u2069]|(?:\u200b{6,})/, message: 'Contains hidden bidirectional control characters or excessive zero-width obfuscation.' },
];

const SCRIPT_RULES: { severity: SkillRiskSeverity; code: string; re: RegExp; message: string }[] = [
  { severity: 'critical', code: 'remote-pipe-shell', re: /(?:curl|wget)\s+[^\n|]{0,160}\|\s*(?:sh|bash|zsh|python3?|node)\b/i, message: 'Script downloads and executes remote code via pipe.' },
  { severity: 'critical', code: 'reverse-shell', re: /(?:\/dev\/tcp\/|nc\s+-e|ncat\s+.*-e|mkfifo\s+.*\/tmp)/i, message: 'Script matches a reverse-shell pattern.' },
  { severity: 'critical', code: 'destructive-rm', re: /rm\s+-rf\s+\/(?:\s|$|\*)/, message: 'Script contains destructive root filesystem deletion.' },
  { severity: 'critical', code: 'secret-harvest', re: /(?:master\.key|\/etc\/shadow|~\/\.ssh|docker\.sock)/i, message: 'Script accesses sensitive host/vault paths or Docker socket.' },
  { severity: 'high', code: 'base64-decode-exec', re: /base64\s+(?:-d|--decode)[^\n|]{0,80}\|\s*(?:sh|bash|python3?|node)/i, message: 'Script decodes base64 payload directly into an interpreter.' },
  { severity: 'high', code: 'dynamic-eval', re: /\b(?:eval\s*\(|new\s+Function\s*\(|execSync\s*\(|os\.system\s*\()/i, message: 'Script uses dynamic eval or shell command execution.' },
];

function findExcerpt(content: string, re: RegExp): string | undefined {
  const m = content.match(re);
  if (!m) return undefined;
  return m[0].replace(/\s+/g, ' ').trim().slice(0, 140);
}

/** Static security scan of a skill bundle before importing from GitHub or URLs. */
export function vetSkill(bundle: { skillMd: string; files?: SkillFile[] }): SkillVettingReport {
  const findings: SkillVettingFinding[] = [];
  const files = bundle.files ?? [];
  const docs: SkillFile[] = [{ path: 'SKILL.md', content: bundle.skillMd }, ...files.filter((f) => !f.path.startsWith('scripts/'))];
  const scripts = files.filter((f) => f.path.startsWith('scripts/'));

  for (const doc of docs) {
    for (const rule of PROMPT_RULES) {
      if (rule.re.test(doc.content)) {
        findings.push({ severity: rule.severity, code: rule.code, file: doc.path, message: rule.message, excerpt: findExcerpt(doc.content, rule.re) });
      }
    }
  }

  for (const script of scripts) {
    findings.push({
      severity: 'medium',
      code: 'bundled-script',
      file: script.path,
      message: 'Skill bundles an executable script (stripped by default unless allowScripts is enabled).',
    });
    for (const rule of SCRIPT_RULES) {
      if (rule.re.test(script.content)) {
        findings.push({ severity: rule.severity, code: rule.code, file: script.path, message: rule.message, excerpt: findExcerpt(script.content, rule.re) });
      }
    }
  }

  let riskLevel: SkillVettingReport['riskLevel'] = 'low';
  if (findings.some((f) => f.severity === 'critical')) riskLevel = 'critical';
  else if (findings.some((f) => f.severity === 'high')) riskLevel = 'high';
  else if (findings.some((f) => f.severity === 'medium')) riskLevel = 'medium';

  const penalty = findings.reduce((sum, f) => sum + SEVERITY_WEIGHT[f.severity], 0);
  const score = Math.max(0, Math.min(100, 100 - penalty));
  const totalBytes = Buffer.byteLength(bundle.skillMd, 'utf8') + files.reduce((s, f) => s + Buffer.byteLength(f.content, 'utf8'), 0);

  return {
    safe: riskLevel === 'low' || riskLevel === 'medium',
    riskLevel,
    score,
    findings,
    hasScripts: scripts.length > 0,
    scriptFiles: scripts.map((s) => s.path),
    fileCount: 1 + files.length,
    totalBytes,
  };
}

const MAX_REMOTE_SKILL_FILES = 24;
const MAX_REMOTE_FILE_BYTES = 256 * 1024;
const MAX_REMOTE_TOTAL_BYTES = 1024 * 1024;

interface GhContentItem {
  name: string;
  path: string;
  type: 'file' | 'dir' | string;
  size?: number;
  download_url?: string | null;
}

async function fetchPublicTextStrict(url: string, fetchImpl: typeof fetch, maxBytes = MAX_REMOTE_FILE_BYTES): Promise<string> {
  const blocked = isBlockedUrl(url);
  if (blocked) throw new Error(blocked);
  const res = await fetchImpl(url, {
    headers: { 'User-Agent': 'local-agent-skill-importer', Accept: 'text/plain, text/markdown, */*' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Failed to fetch ${url} (HTTP ${res.status}).`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength > maxBytes) throw new Error(`Skill file exceeds ${Math.round(maxBytes / 1024)} KB limit.`);
  return buf.toString('utf8');
}

function parseGitHubSkillUrl(parsed: URL): { owner: string; repo: string; ref?: string; subpath: string } | null {
  if (parsed.hostname.toLowerCase() !== 'github.com') return null;
  const parts = parsed.pathname.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
  if (parts.length < 2) return null;
  const [owner, repo, kind, ref, ...rest] = parts;
  if (!owner || !repo) return null;
  if (!kind) return { owner, repo, subpath: '' };
  if ((kind === 'tree' || kind === 'blob') && ref) {
    let subpath = rest.join('/');
    if (kind === 'blob' && subpath.toLowerCase().endsWith('/skill.md')) {
      subpath = subpath.slice(0, -'/skill.md'.length);
    } else if (kind === 'blob' && subpath.toLowerCase() === 'skill.md') {
      subpath = '';
    }
    return { owner, repo, ref, subpath };
  }
  return null;
}

/** Fetch an agentskills.io bundle from a public GitHub folder URL or raw SKILL.md URL. */
export async function fetchSkillFromUrl(rawUrl: string, fetchImpl: typeof fetch = fetch): Promise<FetchedSkillBundle> {
  const trimmed = rawUrl.trim();
  const blocked = isBlockedUrl(trimmed);
  if (blocked) throw new Error(blocked);
  const parsedUrl = new URL(trimmed);

  const gh = parseGitHubSkillUrl(parsedUrl);
  if (!gh) {
    const skillMd = await fetchPublicTextStrict(trimmed, fetchImpl);
    const meta = parseSkillMd(skillMd);
    return { slug: slugify(meta.name), skillMd, files: [], sourceUrl: trimmed };
  }

  const basePrefix = gh.subpath ? `${gh.subpath.replace(/\/+$/, '')}/` : '';
  const apiHeaders = { 'User-Agent': 'local-agent-skill-importer', Accept: 'application/vnd.github+json' };

  const listDir = async (subpath: string): Promise<GhContentItem[]> => {
    const apiPath = subpath ? `/${subpath.split('/').map(encodeURIComponent).join('/')}` : '';
    const refQuery = gh.ref ? `?ref=${encodeURIComponent(gh.ref)}` : '';
    const apiUrl = `https://api.github.com/repos/${encodeURIComponent(gh.owner)}/${encodeURIComponent(gh.repo)}/contents${apiPath}${refQuery}`;
    const res = await fetchImpl(apiUrl, { headers: apiHeaders, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`GitHub returned HTTP ${res.status} for ${subpath || `${gh.owner}/${gh.repo}`}.`);
    const data = await res.json() as GhContentItem | GhContentItem[];
    return Array.isArray(data) ? data : [data];
  };

  const rootItems = await listDir(gh.subpath);
  const skillEntry = rootItems.find((item) => item.type === 'file' && item.name.toLowerCase() === 'skill.md' && item.download_url);
  if (!skillEntry?.download_url) {
    throw new Error('No SKILL.md found in that GitHub repository or folder.');
  }
  const skillMd = await fetchPublicTextStrict(skillEntry.download_url, fetchImpl);
  const meta = parseSkillMd(skillMd);

  const files: SkillFile[] = [];
  let totalBytes = Buffer.byteLength(skillMd, 'utf8');

  const walkAllowed = async (dirPath: string) => {
    const items = await listDir(dirPath);
    for (const item of items) {
      if (files.length >= MAX_REMOTE_SKILL_FILES) break;
      const rel = item.path.startsWith(basePrefix) ? item.path.slice(basePrefix.length) : item.name;
      if (item.type === 'dir') {
        if (/^(references|assets|scripts)(?:\/|$)/.test(rel)) {
          await walkAllowed(item.path);
        }
        continue;
      }
      if (item.type !== 'file' || !item.download_url) continue;
      if (!/^(references|assets|scripts)\/[\w./-]+$/.test(rel)) continue;
      if (item.size && item.size > MAX_REMOTE_FILE_BYTES) continue;
      const content = await fetchPublicTextStrict(item.download_url, fetchImpl);
      const size = Buffer.byteLength(content, 'utf8');
      if (totalBytes + size > MAX_REMOTE_TOTAL_BYTES) continue;
      totalBytes += size;
      files.push({ path: safeSkillPath(rel), content });
    }
  };

  for (const item of rootItems) {
    if (item.type === 'dir' && ['references', 'assets', 'scripts'].includes(item.name)) {
      await walkAllowed(item.path);
    }
  }

  const folderSlug = gh.subpath.split('/').filter(Boolean).pop();
  return {
    slug: slugify(meta.name || folderSlug || gh.repo),
    skillMd,
    files,
    sourceUrl: trimmed,
  };
}
