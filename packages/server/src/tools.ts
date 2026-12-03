import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { assessCommand, isBlockedUrl, isInside, resolveInside, riskOf, type WorkPhase } from '@local-agent/shared';
import { formatCitations, searchKnowledge } from './kb.js';
import { loadSkill } from './skills.js';
import { lineDiff } from './coding.js';
import { runPostEditDiagnostics } from './diagnostics.js';
import { nid, now } from './util.js';
import { locatePath, projectPath } from './workshops.js';
import { rewriteSandboxCommand } from './tool-guidance.js';
import type { Agent } from './db.js';
import type { DockerCtl } from './docker.js';
import { workbenchEnabled } from './workbench.js';
import type { Store } from './db.js';
import type { Settings } from './settings.js';

export interface ToolContext {
  agent: Agent;
  workspace: string;
  signal: AbortSignal;
  docker: DockerCtl;
  /** Shared long-lived shell container (LA_SHELL=workbench, the default). */
  workbench?: import('./workbench.js').Workbench | null;
  browser?: import('./browser.js').ManagedBrowser | null;
  computer?: import('./live-computer.js').ComputerControl | null;
  vpn?: import('./vpn.js').VpnManager | null;
  fetchImpl: typeof fetch;
  searxngUrl: string;
  sandbox: Settings['sandbox'];
  store: Store;
  depth: number;
  sessionId?: string;
  runId?: string;
  codeApproval?: Settings['codeApproval'];
  secretEnv?: () => Record<string, string>;
  consult?: (name: string, question: string) => Promise<string>;
  sendPersonaMessage?: (to: string, text: string, files?: string[]) => Promise<string>;
  handoffToPersona?: (to: string, task: string, files?: string[]) => Promise<string>;
  libraryDir?: string;
  roots?: { label: string; path: string; write?: boolean; primary?: boolean }[];
  gitIdentity?: { name?: string; email?: string; sshKey?: string; token?: string | null };
  toolCallId?: string;
  setFocus?: (focus: string, phase?: WorkPhase) => void;
  enterPlanMode?: (goal?: string, reason?: string) => void;
  exitPlanMode?: (input: { steps?: string[]; checks?: string[]; summary?: string }) => void;
  autoDiagnostics?: boolean;
  onOutput?: (chunk: string) => void;
}

export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  mutates: (args: Record<string, unknown>) => boolean;
  approval: (args: Record<string, unknown>, ctx?: ToolContext) => string | null;
  execute: (args: Record<string, unknown>, ctx: ToolContext) => Promise<string>;
}

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

export interface SearchHit {
  title: string;
  url: string;
  content: string;
}

export interface SearchResult {
  hits: SearchHit[];
  /** Engines SearXNG could not reach, with the reason it gave. */
  unresponsive: string[];
  partial: boolean;
}

/** SearXNG JSON search with the details a person needs when it goes wrong. No cloud search API. */
export async function searxngQuery(base: string, query: string, fetchImpl: typeof fetch, signal?: AbortSignal, limit = 6): Promise<SearchResult> {
  const root = base.replace(/\/$/, '');
  if (!root) throw new Error('SearXNG is not configured. Start it from Setup, or set its URL in Settings.');
  const q = query.trim();
  if (!q) throw new Error('web_search needs a non-empty query.');
  let response: Response;
  try {
    response = await fetchImpl(`${root}/search?q=${encodeURIComponent(q)}&format=json`, {
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(12_000)]) : AbortSignal.timeout(12_000),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    const timedOut = error instanceof Error && /timeout|aborted/i.test(`${error.name} ${error.message}`);
    throw new Error(timedOut ? `SearXNG at ${root} did not answer within 12 seconds.` : `SearXNG is not reachable at ${root}. Start it from Setup.`);
  }
  if (response.status === 403) throw new Error(`SearXNG at ${root} refused JSON (403). Turn on the json format in its settings.yml, or restart it from Setup.`);
  if (response.status === 429) throw new Error(`SearXNG at ${root} rate-limited the request (429). Turn its limiter off, or restart it from Setup.`);
  if (!response.ok) throw new Error(`SearXNG at ${root} returned ${response.status}.`);
  let json: { results?: { title?: string; url?: string; content?: string }[]; unresponsive_engines?: unknown[] };
  try {
    json = await response.json() as typeof json;
  } catch {
    throw new Error(`SearXNG at ${root} did not return JSON. Check that the json format is on.`);
  }
  const unresponsive = (json.unresponsive_engines ?? []).map((item) => Array.isArray(item) ? `${item[0]}${item[1] ? ` (${item[1]})` : ''}` : String(item));
  const validUrl = (raw?: string) => {
    if (!raw) return false;
    try {
      const u = new URL(raw);
      return (u.protocol === 'http:' || u.protocol === 'https:') && Boolean(u.hostname) && u.hostname.includes('.');
    } catch {
      return false;
    }
  };
  const hits = (json.results ?? [])
    .filter((result) => validUrl(result.url))
    .slice(0, Math.max(1, limit))
    .map((result) => ({
      title: result.title ?? '',
      url: result.url ?? '',
      content: result.content ?? '',
    }));
  return { hits, unresponsive, partial: unresponsive.length > 0 };
}

/** Hits only. Used by reputation checks. */
export async function searxngSearch(base: string, query: string, fetchImpl: typeof fetch, signal?: AbortSignal, limit = 6): Promise<SearchHit[]> {
  return (await searxngQuery(base, query, fetchImpl, signal, limit)).hits;
}

/** A real JSON query, so health means web_search will work, not just that a URL is set. */
export async function searxngHealth(base: string, fetchImpl: typeof fetch): Promise<{ ok: boolean; detail: string }> {
  if (!base.trim()) return { ok: false, detail: 'SearXNG is not configured. Start it from Setup.' };
  try {
    const result = await searxngQuery(base, 'local-agent health check', fetchImpl, undefined, 3);
    if (!result.hits.length) {
      return { ok: false, detail: `SearXNG answered at ${base.replace(/\/$/, '')}, but returned no search results.${result.unresponsive.length ? ` ${result.unresponsive.length} engine${result.unresponsive.length === 1 ? '' : 's'} did not answer.` : ''}` };
    }
    const partial = result.partial ? ` ${result.unresponsive.length} engine${result.unresponsive.length === 1 ? '' : 's'} did not answer.` : '';
    return { ok: true, detail: `SearXNG answered JSON at ${base.replace(/\/$/, '')} with ${result.hits.length} result${result.hits.length === 1 ? '' : 's'}.${partial}` };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : 'SearXNG failed.' };
  }
}

/** What web_search hands the model. */
export function formatSearch(query: string, result: SearchResult): string {
  const note = result.partial ? `Partial results: ${result.unresponsive.length} engine${result.unresponsive.length === 1 ? '' : 's'} did not answer: ${result.unresponsive.join(', ')}.` : '';
  if (!result.hits.length) {
    return [`No results for "${query.trim()}".`, note, 'Try fewer or different words.'].filter(Boolean).join(' ');
  }
  const body = result.hits.map((hit, index) => `${index + 1}. ${hit.title}\n${hit.url}\n${hit.content}`).join('\n\n');
  return note ? `${note}\n\n${body}` : body;
}

/** Public page fetch used by the web_fetch tool. Strips comments, styles, nav/footer chrome, and (by default) scripts. */
export async function fetchPublicText(
  url: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
  opts: { includeScripts?: boolean } = {},
): Promise<string> {
  const blocked = isBlockedUrl(url);
  if (blocked) throw new Error(blocked);
  const response = await fetchImpl(url, {
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
    headers: { 'user-agent': 'local-agent/0.1' },
  });
  if (!response.ok) throw new Error(`Fetch returned ${response.status}.`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  let raw = new TextDecoder().decode(bytes.slice(0, 500_000))
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<(nav|footer|aside)\b[\s\S]*?<\/\1>/gi, ' ');
  if (!opts.includeScripts) {
    raw = raw.replace(/<script[\s\S]*?<\/script>/gi, ' ');
  }
  const text = raw
    .replace(/<(?:br\s*\/?|\/p|\/div|\/li|\/tr|\/h[1-6]|\/pre|\/blockquote|\/section|\/article)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&#x27;/gi, "'")
    .replace(/[ \t\f\v\r]+/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!text) return '(empty page)';
  if (text.length > 14_000) return `${text.slice(0, 14_000)}\n…[truncated at 14,000 of ${text.length} characters]`;
  return text;
}

const BROWSE_PREFERRED_HOSTS = /(?:^|\.)(?:(?:aliexpress|amazon|ebay|airbnb|skyscanner)\.[a-z.]{2,}|temu\.com|shein\.com|walmart\.com|bestbuy\.com|newegg\.com|etsy\.com|target\.com|ksp\.co\.il|ivory\.co\.il|zap\.co\.il|booking\.com|expedia\.com|kayak\.com|x\.com|twitter\.com|instagram\.com|facebook\.com|tiktok\.com|linkedin\.com|reddit\.com|youtube\.com|tradingview\.com|zillow\.com)$/i;
const JS_OR_BOT_WALL = /\b(enable javascript|javascript is required|turn on javascript|please enable cookies|verify you are human|are you a robot|just a moment|access denied|attention required|checking your browser)\b/i;

/** Returns a steering hint toward `browse` when `web_fetch` hits a store/JS/interactive domain, bot wall, or thin shell. */
export function shouldSteerToBrowse(url: string, text: string): string | null {
  let reason: string | null = null;
  try {
    const host = new URL(url).hostname;
    if (BROWSE_PREFERRED_HOSTS.test(host)) {
      reason = `${host} is a dynamic/interactive site whose real prices and listings require live browser rendering`;
    }
  } catch { /* ignore invalid URL parsing */ }
  const trimmed = text.trim();
  if (!reason) {
    if (trimmed === '(empty page)' || !trimmed) {
      reason = 'web_fetch returned an empty page shell';
    } else if (JS_OR_BOT_WALL.test(trimmed.slice(0, 2000))) {
      reason = 'page returned a JavaScript or bot-protection challenge to plain HTTP fetch';
    } else if (trimmed.length < 220) {
      reason = `web_fetch returned very little text (${trimmed.length} chars, likely JS-rendered)`;
    }
  }
  if (!reason) return null;
  return `\n\n[Hint: ${reason}. Use browse({ url: ${JSON.stringify(url)} }) to open this page in the live browser (renders JS, real prices/listings, scrolling/clicking) instead of calling web_fetch again.]`;
}

export const READ_FILE_MAX_CHARS = 20_000;
const OUTLINE_CODE_EXT = /\.(?:[cm]?[jt]sx?|py|kt|kts|java|go|rs|c|cc|cpp|h|hpp)$/i;
const OUTLINE_MD_EXT = /\.(?:md|mdx|markdown)$/i;

/** Compact section/symbol outline with 1-based line numbers so large files can be navigated without reading everything. */
export function extractFileOutline(raw: string, filePath: string, maxItems = 40): string {
  const lines = raw.split('\n');
  const out: string[] = [];
  const isMd = OUTLINE_MD_EXT.test(filePath);
  const isCode = OUTLINE_CODE_EXT.test(filePath);
  if (!isMd && !isCode) return '';
  for (let i = 0; i < lines.length && out.length < maxItems; i += 1) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) continue;
    if (isMd) {
      if (/^#{1,3}\s+\S/.test(trimmed)) out.push(`L${i + 1}: ${trimmed.slice(0, 90)}`);
      continue;
    }
    const isSymbol = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function|class|interface|type|enum)\s+[A-Za-z_$][\w$]*/.test(trimmed)
      || /^export\s+const\s+[A-Za-z_$][\w$]*\s*=/.test(trimmed)
      || /^(?:public|private|internal|protected|open|abstract|sealed|data|suspend|override|\s)*(?:fun|class|data\s+class|sealed\s+class|object|interface|enum\s+class)\s+[A-Za-z_]\w*/.test(rawLine)
      || /^(?:async\s+)?def\s+[A-Za-z_]\w*/.test(trimmed)
      || /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl)\s+[A-Za-z_]\w*/.test(trimmed)
      || /^func\s+(?:\([^)]+\)\s+)?[A-Za-z_]\w*/.test(trimmed);
    if (isSymbol) out.push(`L${i + 1}: ${trimmed.slice(0, 90)}`);
  }
  return out.join('\n');
}

function boundedLineSlice(lines: string[], startIndex: number, maxLinesEndIndex: number, maxChars = READ_FILE_MAX_CHARS) {
  const out: string[] = [];
  let chars = 0;
  let lastIndex = startIndex - 1;
  for (let i = startIndex; i <= maxLinesEndIndex; i += 1) {
    const entry = `${i + 1}: ${lines[i] ?? ''}`;
    const addLen = entry.length + (out.length > 0 ? 1 : 0);
    if (out.length > 0 && chars + addLen > maxChars) break;
    if (out.length === 0 && entry.length > maxChars) {
      out.push(`${entry.slice(0, maxChars)}…`);
      lastIndex = i;
      break;
    }
    out.push(entry);
    chars += addLen;
    lastIndex = i;
  }
  return { body: out.join('\n'), endLine: lastIndex + 1, charCapped: lastIndex < maxLinesEndIndex };
}

async function writeWorkspaceTarget(args: Record<string, unknown>, ctx: ToolContext, verb: 'Created' | 'Wrote'): Promise<string> {
  const target = String(args.path || '');
  const hit = locatePath({ workspace: ctx.workspace, roots: ctx.roots, target });
  if (!hit) throw new Error('That file is not in a writable project.');
  if (!hit.write) {
    throw new Error('That file is not in a writable project (shared repos are read-only outside implement/code mode — call exit_plan_mode, switch the chat to code mode, or spawn a coder helper in a worktree).');
  }
  const append = args.append === true;
  let before: string | null = null;
  try { before = await fs.readFile(hit.full, 'utf8'); } catch { before = null; }
  if (!append && before != null && args.overwrite !== true) {
    const existingLines = before.split('\n').length;
    if (existingLines > 100) {
      throw new Error(`File ${target} already has ${existingLines} lines. Use apply_patch with a non-empty exact search block for targeted edits, or call write_file({ path: "${target}", content: "...", overwrite: true }) if a full rewrite is intended.`);
    }
  }
  const content = String(args.content ?? '');
  const next = append && before != null ? `${before}${content}` : content;
  if (ctx.sessionId) {
    const rel = path.relative(ctx.workspace, hit.full);
    ctx.store.db.prepare('INSERT INTO edit_batches (id, session_id, run_id, label, files, diff, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      nid('edit'), ctx.sessionId, ctx.runId ?? null, target, JSON.stringify([{ path: hit.full, before, after: next }]), lineDiff(rel, before ?? '', next), now(),
    );
  }
  await fs.mkdir(path.dirname(hit.full), { recursive: true });
  await fs.writeFile(hit.full, next, 'utf8');
  const diag = !append
    ? await runPostEditDiagnostics([hit.full], {
        workspace: ctx.workspace,
        root: hit.root,
        workbench: ctx.workbench,
        enabled: ctx.autoDiagnostics,
      }).catch(() => '')
    : '';
  const labelRel = `${hit.label ? `${hit.label}/` : ''}${path.relative(hit.root, hit.full)}`;
  const containerLoc = ctx.workbench?.containerPath(hit.full);
  const pathHint = containerLoc && containerLoc !== labelRel ? ` [shell path: ${containerLoc}]` : '';
  return append
    ? `Appended ${content.length} bytes to ${labelRel} (total ${next.length} bytes).${pathHint}`
    : `${verb} ${labelRel} (${next.length} bytes).${pathHint}${diag}`;
}

/** True when a shell call will run inside a Docker container (workbench or ephemeral) scoped to the workspace/projects. */
export function isSandboxedShellContext(args: Record<string, unknown>, ctx?: ToolContext): boolean {
  if (!ctx || ctx.sandbox === 'host' || !ctx.docker?.available()) return false;
  const command = String(args.command || '');
  let cwd: string;
  try {
    cwd = (ctx.roots?.length ?? 0) > 0
      ? projectPath(ctx.roots!, args.cwd ? String(args.cwd) : undefined, ctx.workspace, command, 'cwd')
      : ctx.workspace;
  } catch {
    return false;
  }
  if (ctx.workbench) return ctx.workbench.containerPath(cwd) !== null;
  return isInside(ctx.workspace, cwd);
}

export const BUILTIN_TOOLS: Tool[] = [
  {
    name: 'create_file',
    description: 'Create or replace a text file in the agent workspace (alias for write_file). Keep each call under ~150 lines / ~6,000 chars so tool JSON does not truncate; for larger outputs, split into modular files or write the first chunk and call again with append=true.',
    parameters: obj({
      path: { type: 'string' },
      content: { type: 'string' },
      append: { type: 'boolean', description: 'When true, append content to the end of the file instead of replacing it (ideal for building large files in chunks).' },
      overwrite: { type: 'boolean', description: 'Set true only when intentionally replacing an existing file of >100 lines.' },
    }, ['path', 'content']),
    mutates: () => true,
    approval: (args) => `Write ${args.path}`,
    async execute(args, ctx) {
      return writeWorkspaceTarget(args, ctx, 'Created');
    },
  },
  {
    name: 'list_dir',
    description: 'List files in the workspace, or in a workshop project when you pass its label (server, apk) or a path under it.',
    parameters: obj({ path: { type: 'string', description: 'Project label, or a directory under it. Defaults to the only project, or lists every project.' } }),
    mutates: () => false,
    approval: () => null,
    async execute(args, ctx) {
      const target = String(args.path || '');
      if ((!target || target === '.') && (ctx.roots?.length ?? 0) > 1) {
        return ctx.roots!.map((root) => `project ${root.label} ${root.path}`).join('\n');
      }
      const hit = locatePath({ workspace: ctx.workspace, roots: ctx.roots, target: target || '.' });
      if (!hit) throw new Error('That folder is not in this workshop.');
      const entries = await fs.readdir(hit.full, { withFileTypes: true });
      return entries.slice(0, 200).map((entry) => `${entry.isDirectory() ? 'dir ' : 'file'} ${entry.name}`).join('\n') || '(empty)';
    },
  },
  {
    name: 'read_file',
    description: 'Read a text file with 1-based line numbers (N: ...; up to 1 MB; slices cap at 400 lines / 16,000 chars per call). Prefix with project label if needed, pass startLine/endLine or ranges: [{ startLine, endLine }, ...] to inspect several error locations in one call, or outlineOnly=true to view headings/symbols first.',
    parameters: obj({
      path: { type: 'string' },
      startLine: { type: 'number', description: 'Optional 1-based starting line.' },
      endLine: { type: 'number', description: 'Optional 1-based ending line (inclusive).' },
      ranges: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            startLine: { type: 'number', description: '1-based starting line.' },
            endLine: { type: 'number', description: 'Optional 1-based ending line (inclusive).' },
          },
          required: ['startLine'],
        },
        description: 'Optional list of up to 8 line windows to read in one call (ideal for jump-to-lint/error lines).',
      },
      outlineOnly: { type: 'boolean', description: 'When true, return only line count and section/symbol outline.' },
    }, ['path']),
    mutates: () => false,
    approval: () => null,
    async execute(args, ctx) {
      const hit = locatePath({ workspace: ctx.workspace, roots: ctx.roots, target: String(args.path || '') });
      if (!hit) throw new Error('That file is not in this workshop.');
      const stat = await fs.stat(hit.full);
      if (stat.isDirectory()) {
        const entries = await fs.readdir(hit.full, { withFileTypes: true });
        const list = entries.slice(0, 200).map((entry) => `${entry.isDirectory() ? 'dir ' : 'file'} ${entry.name}`).join('\n') || '(empty)';
        return `Directory ${args.path} (tip: use list_dir for folders):\n${list}`;
      }
      if (stat.size > 1_000_000) throw new Error('File is larger than 1 MB.');
      const raw = await fs.readFile(hit.full, 'utf8');
      const lines = raw.split('\n');
      const outline = extractFileOutline(raw, hit.full);
      if (args.outlineOnly) {
        return `File ${args.path} (${lines.length} lines, ${stat.size} bytes):\n${outline ? `Outline:\n${outline}` : '(no outline headings or declarations detected)'}`;
      }
      if (Array.isArray(args.ranges) && args.ranges.length > 0) {
        const windows = (args.ranges as Array<{ startLine?: unknown; endLine?: unknown }>).slice(0, 8);
        const perWindowCap = Math.max(1200, Math.floor(READ_FILE_MAX_CHARS / windows.length));
        const sections: string[] = [];
        for (const win of windows) {
          const start = Math.max(1, Math.min(lines.length, Math.floor(Number(win?.startLine || 1))));
          const end = Math.min(lines.length, Math.max(start, Math.floor(Number(win?.endLine || start + 39))));
          const slice = boundedLineSlice(lines, start - 1, end - 1, perWindowCap);
          sections.push(`Lines ${start}-${slice.endLine} of ${lines.length}:\n${slice.body}`);
        }
        return sections.join('\n---\n');
      }
      const hasRange = args.startLine != null || args.endLine != null;
      if (hasRange) {
        const start = Math.max(1, Math.floor(Number(args.startLine || 1)));
        const end = Math.min(lines.length, Math.max(start, Math.floor(Number(args.endLine || start + 399))));
        const slice = boundedLineSlice(lines, start - 1, end - 1);
        const capNote = slice.charCapped ? ` (char cap ${READ_FILE_MAX_CHARS.toLocaleString('en-US')} reached — pass startLine=${slice.endLine + 1} to read more)` : '';
        return `Lines ${start}-${slice.endLine} of ${lines.length}${capNote}:\n${slice.body}${slice.charCapped && outline ? `\n\nOutline:\n${outline}` : ''}`;
      }
      if (lines.length > 400 || raw.length > READ_FILE_MAX_CHARS || stat.size > 200_000) {
        const maxIdx = Math.min(400, lines.length) - 1;
        const slice = boundedLineSlice(lines, 0, Math.max(0, maxIdx));
        return `Lines 1-${slice.endLine} of ${lines.length} (truncated — pass startLine=${slice.endLine + 1} to read more):\n${slice.body}${outline ? `\n\nOutline:\n${outline}` : ''}`;
      }
      if (lines.length <= 1) return raw;
      const slice = boundedLineSlice(lines, 0, Math.max(0, lines.length - 1));
      return `Lines 1-${slice.endLine} of ${lines.length}:\n${slice.body}`;
    },
  },
  {
    name: 'write_file',
    description: 'Write a text file in the agent workspace (needs approval; existing files >100 lines require apply_patch or overwrite=true). Keep each call under ~150 lines / ~6,000 chars; for larger files, write the initial part and append chunks with append=true.',
    parameters: obj({
      path: { type: 'string' },
      content: { type: 'string' },
      append: { type: 'boolean', description: 'When true, append content to the end of the file instead of replacing it (ideal for building large files in chunks).' },
      overwrite: { type: 'boolean', description: 'Set true only when intentionally replacing an existing file of >100 lines.' },
    }, ['path', 'content']),
    mutates: () => true,
    approval: (args) => `Write ${args.path}`,
    async execute(args, ctx) {
      return writeWorkspaceTarget(args, ctx, 'Wrote');
    },
  },
  {
    name: 'shell',
    description: 'Run a shell command (hard limit: 4,000 characters; 64 KB captured output). Runs in the shared workbench container (Debian, node 22, python3, git). Owner vault secrets are injected automatically as env vars ($SECRET_NAME / os.environ — [redacted] in output means the secret IS set); never search disk or ps for a vault process and call request_secret if a needed key is missing. Never embed large files or heredocs (cat << EOF) in shell — use write_file (with append=true for chunks) or apply_patch, then run short commands.',
    parameters: obj({
      command: { type: 'string' },
      cwd: { type: 'string', description: 'Project label (e.g. "local-agent") or "workspace". Your command already starts in that project root — do not cd into /data/repos/....' },
      use_vpn: { type: 'boolean', description: 'Optional (default false). ONLY set true when the user explicitly asks to route through VPN or a site is geo-blocked. Never enable for normal commands or web requests.' },
      timeout_sec: { type: 'number', description: 'Optional timeout in seconds (10-900, default 600). Use higher values for heavy builds like Gradle/Android.' },
      why: { type: 'string', description: 'Optional 3-8 word intent shown in the step log.' },
    }, ['command']),
    mutates: (args) => assessCommand(String(args.command || '')) !== 'ok',
    approval: (args, ctx) => {
      const command = String(args.command || '');
      const assessment = assessCommand(command);
      if (assessment === 'blocked') return null;
      if (/\bapt(-get)?\s+install\b/i.test(command)) return `Installs system packages in the shared workbench (affects all personas): ${command.slice(0, 180)}`;
      if (isSandboxedShellContext(args, ctx) && riskOf('shell', args, null, { sandboxed: true }).tier === 'low') return null;
      if (assessment === 'mutating') return `Shell command looks destructive: ${command.slice(0, 180)}`;
      return null;
    },
    async execute(args, ctx) {
      const command = String(args.command || '').trim();
      if (!command) throw new Error('Missing command.');
      if (command.length > 4000) throw new Error(`Command is too long (${command.length.toLocaleString('en-US')} chars; hard limit is 4,000 chars). Do NOT embed large files or heredocs in shell — write files with write_file (use append=true for chunks) or apply_patch, then run a short command.`);
      if (assessCommand(command) === 'blocked') throw new Error('That command is blocked.');
      const cwd = (ctx.roots?.length ?? 0) > 0 ? projectPath(ctx.roots!, args.cwd ? String(args.cwd) : undefined, ctx.workspace, command, 'cwd') : ctx.workspace;
      if (!(await fs.access(cwd).then(() => true).catch(() => false))) {
        throw new Error(`Directory ${cwd} does not exist. Use your sandbox workspace (${ctx.workspace}) or create/clone a project under /data/workspaces/projects.`);
      }
      let effectiveCommand = command;
      if (args.use_vpn) {
        const proxy = await ctx.vpn?.proxyUrlFor('workbench');
        if (!proxy) {
          throw new Error('VPN is not connected. Configure a WireGuard config or proxy in Settings → VPN first.');
        }
        const safeProxy = proxy.replace(/'/g, "'\\''");
        const noProxy = 'localhost,127.0.0.1,host.docker.internal,.local';
        effectiveCommand = `export HTTP_PROXY='${safeProxy}' HTTPS_PROXY='${safeProxy}' http_proxy='${safeProxy}' https_proxy='${safeProxy}' NO_PROXY='${noProxy}' no_proxy='${noProxy}'; ${command}`;
      }
      const cmdTimeoutMs = typeof args.timeout_sec === 'number' && Number.isFinite(args.timeout_sec)
        ? Math.min(900_000, Math.max(10_000, Math.round(args.timeout_sec * 1000)))
        : shellTimeoutMs();
      const secrets = ctx.secretEnv?.() ?? {};
      if (ctx.sandbox !== 'host' && ctx.docker.available() && ctx.workbench && workbenchEnabled()) {
        const shellId = ctx.computer?.startShell({ runId: ctx.runId ?? null, persona: ctx.agent.name, command });
        try {
          const result = await ctx.workbench.run(effectiveCommand, cwd, cmdTimeoutMs, {
            env: secrets,
            onOutput: (chunk) => {
              ctx.onOutput?.(chunk);
              if (shellId) ctx.computer?.appendShellOutput(shellId, chunk);
            },
          });
          if (result) {
            if (shellId) ctx.computer?.finishShell(shellId, result);
            else ctx.computer?.recordShell({ runId: ctx.runId ?? null, persona: ctx.agent.name, command, output: result.output, code: result.code });
            return `exit ${result.code}\n${clipToolOutput(result.output)}`;
          }
          if (shellId) ctx.computer?.finishShell(shellId, { output: '', code: 1 });
        } catch (error) {
          if (shellId) ctx.computer?.finishShell(shellId, { output: (error as Error).message, code: 1 });
          ctx.store.addLog('warn', `Workbench unavailable, using a throwaway container: ${(error as Error).message}`, undefined, 'workbench');
        }
      }
      if (ctx.sandbox !== 'host' && ctx.docker.available()) {
        if (args.use_vpn) {
          throw new Error('VPN routing for shell requires the shared workbench container.');
        }
        const hostCwd = toHostBindPath(cwd);
        const image = await pickShellImage(cwd, ctx.docker);
        const shellBin = image.startsWith('alpine') ? 'sh' : 'bash';
        const containerCmd = rewriteSandboxCommand(command, cwd);
        const envList = Object.entries(secrets)
          .filter(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof v === 'string')
          .map(([k, v]) => `${k}=${v}`);
        const result = await ctx.docker.runCollect({
          Image: image,
          Cmd: [shellBin, '-lc', containerCmd],
          WorkingDir: '/work',
          ...(envList.length ? { Env: envList } : {}),
          Labels: { 'local-agent.role': 'shell', 'local-agent.agent': ctx.agent.id },
          HostConfig: {
            AutoRemove: false,
            Memory: 2 * 1024 * 1024 * 1024,
            NanoCpus: 4_000_000_000,
            CapDrop: ['ALL'],
            SecurityOpt: ['no-new-privileges:true'],
            NetworkMode: 'none',
            Binds: [`${hostCwd}:/work`],
            PidsLimit: 1024,
            Init: true,
          },
        }, cmdTimeoutMs);
        ctx.computer?.recordShell({ runId: ctx.runId ?? null, persona: ctx.agent.name, command, output: result.output, code: result.code });
        return `exit ${result.code}\n${clipToolOutput(result.output)}`;
      }
      if (ctx.sandbox === 'docker-only') throw new Error('Docker sandbox is required and the Docker socket is not available.');
      return clipToolOutput(await hostJail(effectiveCommand, ctx, cwd));
    },
  },
  {
    name: 'vpn',
    description: 'Optional isolated VPN tool — ONLY use when the user explicitly asks for VPN/proxy routing or a public site is geo-blocked. Never use for normal web lookups (use web_search, browse, or web_fetch instead).',
    parameters: obj({
      action: { type: 'string', enum: ['status', 'fetch'], description: 'status: check whether VPN is connected and show its exit IP; fetch: GET a public http/https URL through the VPN proxy.' },
      url: { type: 'string', description: 'Public http:// or https:// URL to fetch when action="fetch".' },
    }, ['action']),
    mutates: () => false,
    approval: () => null,
    async execute(args, ctx) {
      if (!ctx.vpn) throw new Error('VPN manager is not configured.');
      const action = String(args.action || 'status');
      if (action === 'status') {
        const s = await ctx.vpn.status(true);
        if (!s.configured) return 'VPN is not configured. Ask the user to add a WireGuard .conf or HTTP proxy in Settings → VPN.';
        if (!s.running) return `VPN (${s.mode}) is configured but stopped.${s.error ? ` ${s.error}` : ''} Ask the user to connect it in Settings → VPN.`;
        if (!s.proxyReady) return `VPN (${s.mode}) is running, proxy not ready yet.${s.error ? ` ${s.error}` : ''}`;
        return `VPN connected (${s.mode}) · Exit IP: ${s.ip ?? 'unknown'}${s.country ? ` (${s.country})` : ''}${s.org ? ` · ${s.org}` : ''}${s.error ? ` · Note: ${s.error}` : ''}`;
      }
      if (action === 'fetch') {
        const url = String(args.url || '').trim();
        if (!url) throw new Error('Missing url for vpn fetch.');
        return await ctx.vpn.fetch(url, ctx.signal);
      }
      throw new Error(`Unknown vpn action "${action}". Use "status" or "fetch".`);
    },
  },
  {
    name: 'web_search',
    description: 'Search the web through SearXNG.',
    parameters: obj({
      query: { type: 'string' },
      why: { type: 'string', description: 'Optional 3-8 word intent shown in the step log.' },
    }, ['query']),
    mutates: () => false,
    approval: () => null,
    async execute(args, ctx) {
      const query = String(args.query ?? '');
      const result = await searxngQuery(ctx.searxngUrl, query, ctx.fetchImpl, ctx.signal, ctx.store?.getSettings().searchHits ?? 6);
      return formatSearch(query, result);
    },
  },
  {
    name: 'web_fetch',
    description: 'Lightweight static HTTP text fetch ONLY for simple static pages (articles, docs, manuals, raw text/JSON). Do NOT use for stores/shopping (AliExpress, Amazon, etc.), prices/listings, JS-rendered sites, or when asked to browse/surf a site — use browse instead.',
    parameters: obj({
      url: { type: 'string' },
      include_scripts: { type: 'boolean', description: 'Include inline <script> contents (default false).' },
    }, ['url']),
    mutates: () => false,
    approval: () => null,
    async execute(args, ctx) {
      const url = String(args.url || '');
      const text = await fetchPublicText(url, ctx.fetchImpl, ctx.signal, { includeScripts: Boolean(args.include_scripts) });
      const hint = shouldSteerToBrowse(url, text);
      return hint ? `${text}${hint}` : text;
    },
  },
  {
    name: 'remember',
    description: 'Save a long-term memory note for this agent.',
    parameters: obj({ content: { type: 'string' }, pinned: { type: 'boolean' } }, ['content']),
    mutates: () => false,
    approval: () => null,
    async execute(args, ctx) {
      const note = ctx.store.createNote(ctx.agent.id, String(args.content || '').slice(0, 2000), Boolean(args.pinned));
      return `Remembered ${note.id}${note.pinned ? ' (pinned)' : ''}.`;
    },
  },
  {
    name: 'recall',
    description: 'List this agent\'s memory notes.',
    parameters: obj({}),
    mutates: () => false,
    approval: () => null,
    async execute(_args, ctx) {
      const notes = ctx.store.listNotes(ctx.agent.id);
      if (!notes.length) return 'No notes yet.';
      return notes.map((note) => `${note.pinned ? '[pinned] ' : ''}${note.content}`).join('\n');
    },
  },
  {
    name: 'docker_ps',
    description: 'List Docker containers.',
    parameters: obj({}),
    mutates: () => false,
    approval: () => null,
    async execute(_args, ctx) {
      if (!ctx.docker.available()) return 'Docker socket is not available.';
      const rows = await ctx.docker.list();
      return rows.map((row) => `${row.state}\t${row.name}\t${row.image}`).join('\n') || 'No containers.';
    },
  },
  {
    name: 'docker_inspect',
    description: 'Inspect one container.',
    parameters: obj({ id: { type: 'string' } }, ['id']),
    mutates: () => false,
    approval: () => null,
    async execute(args, ctx) {
      const info = await ctx.docker.inspect(String(args.id));
      return JSON.stringify(info, null, 2).slice(0, 12_000);
    },
  },
  {
    name: 'docker_run',
    description: 'Create a container. Requires approval. Image names are restricted.',
    parameters: obj({ image: { type: 'string' }, cmd: { type: 'array', items: { type: 'string' } } }, ['image']),
    mutates: () => true,
    approval: (args) => `Create a container from ${args.image}`,
    async execute(args, ctx) {
      const image = String(args.image || '');
      if (!/^[a-z0-9._/:@-]{1,160}$/i.test(image)) throw new Error('Refusing that image name.');
      const cmd = Array.isArray(args.cmd) ? args.cmd.map(String).slice(0, 20) : undefined;
      const result = await ctx.docker.runCollect({
        Image: image,
        Cmd: cmd,
        Labels: { 'local-agent.role': 'agent-run', 'local-agent.agent': ctx.agent.id },
        HostConfig: { Memory: 512 * 1024 * 1024, CapDrop: ['ALL'], NetworkMode: 'none', PidsLimit: 64 },
      });
      return `exit ${result.code}\n${result.output}`;
    },
  },
  {
    name: 'docker_rm',
    description: 'Remove a container. Requires approval.',
    parameters: obj({ id: { type: 'string' } }, ['id']),
    mutates: () => true,
    approval: (args) => `Remove container ${args.id}`,
    async execute(args, ctx) {
      await ctx.docker.remove(String(args.id));
      return `Removed ${args.id}.`;
    },
  },
  {
    name: 'consult_agent',
    description: 'Ask another persona in this room a question. One level deep.',
    parameters: obj({ agent: { type: 'string' }, question: { type: 'string' } }, ['agent', 'question']),
    mutates: () => false,
    approval: () => null,
    async execute(args, ctx) {
      if (!ctx.consult || ctx.depth >= 1) throw new Error('Nested consultations are stopped at one level.');
      return ctx.consult(String(args.agent || ''), String(args.question || ''));
    },
  },
  {
    name: 'send_message',
    description: 'Send a note to another persona (by name) in their own chat and optionally start their run. Pass file IDs in files (never copy file contents).',
    parameters: obj({
      to: { type: 'string', description: 'Target persona name or slug.' },
      text: { type: 'string', description: 'Message text to deliver.' },
      files: { type: 'array', items: { type: 'string' }, description: 'Optional file IDs to reference.' },
    }, ['to', 'text']),
    mutates: () => false,
    approval: () => null,
    async execute(args, ctx) {
      if (!ctx.sendPersonaMessage) throw new Error('Persona messaging is not available in this run.');
      const files = Array.isArray(args.files) ? args.files.map(String) : undefined;
      return ctx.sendPersonaMessage(String(args.to || ''), String(args.text || ''), files);
    },
  },
  {
    name: 'handoff',
    description: 'Hand off a task to another persona (by name). Starts a run on the target persona and returns their result when done (or posts it back to your chat). Pass file IDs in files.',
    parameters: obj({
      to: { type: 'string', description: 'Target persona name or slug.' },
      task: { type: 'string', description: 'Clear task description for the target persona.' },
      files: { type: 'array', items: { type: 'string' }, description: 'Optional file IDs to reference.' },
    }, ['to', 'task']),
    mutates: () => false,
    approval: () => null,
    async execute(args, ctx) {
      if (!ctx.handoffToPersona) throw new Error('Persona handoff is not available in this run.');
      const files = Array.isArray(args.files) ? args.files.map(String) : undefined;
      return ctx.handoffToPersona(String(args.to || ''), String(args.task || ''), files);
    },
  },
];

export function kbSearchTool(): Tool {
  return {
    name: 'kb_search',
    description: 'Search the knowledge base. Cite the numbered sources in the answer.',
    parameters: obj({ query: { type: 'string' }, collectionId: { type: 'string' } }, ['query']),
    mutates: () => false,
    approval: () => null,
    async execute(args, ctx) {
      const hits = await searchKnowledge(ctx.store, String(args.query || ''), {
        agentId: ctx.agent.id,
        collectionId: args.collectionId ? String(args.collectionId) : null,
        embed: undefined,
      });
      return formatCitations(hits);
    },
  };
}

export function loadSkillTool(): Tool {
  return {
    name: 'load_skill',
    description: 'Load a shared skill by slug when its when-to-use description fits the task. Returns the instructions and any scripts.',
    parameters: obj({ slug: { type: 'string' } }, ['slug']),
    mutates: () => false,
    approval: () => null,
    async execute(args, ctx) {
      return loadSkill(ctx.store, ctx.libraryDir || '', ctx.agent.id, String(args.slug || ''));
    },
  };
}

export function setFocusTool(): Tool {
  return {
    name: 'set_focus',
    description: 'Update the live 3-8 word focus status and current workflow phase visible to the user while you work.',
    parameters: obj({
      focus: { type: 'string', description: 'Concise present-participle phrase, e.g. "Inspecting auth token flow".' },
      phase: { type: 'string', enum: ['planning', 'investigating', 'editing', 'verifying', 'fixing', 'summarizing'] },
    }, ['focus']),
    mutates: () => false,
    approval: () => null,
    async execute(args, ctx) {
      const focus = String(args.focus || '').trim();
      if (!focus) throw new Error('Pass a non-empty focus phrase.');
      const phase = args.phase ? String(args.phase) as WorkPhase : undefined;
      ctx.setFocus?.(focus, phase);
      return `Focus set: ${focus}${phase ? ` (${phase})` : ''}.`;
    },
  };
}

export function toolsFor(allow: string[]): Tool[] {
  const wanted = new Set(allow);
  return BUILTIN_TOOLS.filter((tool) => wanted.has(tool.name));
}

async function realInside(root: string, relative: string) {
  const target = resolveInside(root, relative);
  if (!target) throw new Error('Path escapes the workspace.');
  try {
    const realRoot = await fs.realpath(root);
    const real = await fs.realpath(target);
    if (resolveInside(realRoot, path.relative(realRoot, real)) == null && real !== realRoot) throw new Error('Path escapes the workspace.');
    return real;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const parent = path.dirname(target);
    const realRoot = await fs.realpath(root);
    const realParent = await fs.realpath(parent);
    if (!realParent.startsWith(realRoot)) throw new Error('Path escapes the workspace.');
    return target;
  }
}

function hostJail(command: string, ctx: ToolContext, cwd = ctx.workspace): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', ['-lc', command], {
      cwd,
      env: { PATH: process.env.PATH || '/usr/bin:/bin', HOME: ctx.workspace, LANG: 'C.UTF-8', ...(ctx.secretEnv?.() ?? {}) },
      timeout: 20_000,
    });
    let output = '';
    const take = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      output += text;
      if (output.length > 64_000) output = output.slice(0, 64_000);
      ctx.onOutput?.(text);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', reject);
    child.on('close', (code) => resolve(`exit ${code ?? 1}\n${output}`));
    ctx.signal.addEventListener('abort', () => child.kill('SIGKILL'));
  });
}

export async function listWorkspace(root: string) {
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  return Promise.all(entries.slice(0, 200).map(async (entry) => {
    const full = path.join(root, entry.name);
    const stat = await fs.stat(full).catch(() => null);
    return { name: entry.name, kind: entry.isDirectory() ? 'dir' : 'file', bytes: stat?.size ?? 0 };
  }));
}

export async function readWorkspaceFile(root: string, relative: string) {
  const file = await realInside(root, relative);
  const stat = await fs.stat(file);
  if (stat.size > 200_000) throw new Error('File is too large to preview.');
  return fs.readFile(file, 'utf8');
}

/** Map container paths (/data, /projects) to host paths when launching sibling Docker containers. */
export function toHostBindPath(containerPath: string): string {
  const resolved = path.resolve(containerPath);
  const dataDir = path.resolve(process.env.DATA_DIR || '/data');
  const hostData = process.env.LA_HOST_DATA_DIR?.trim();
  if (hostData && (resolved === dataDir || resolved.startsWith(`${dataDir}${path.sep}`))) {
    return path.join(hostData, path.relative(dataDir, resolved));
  }
  const projDir = path.resolve(process.env.LA_PROJECTS_DIR || '/projects');
  const hostProj = process.env.LA_HOST_PROJECTS_DIR?.trim();
  if (hostProj && (resolved === projDir || resolved.startsWith(`${projDir}${path.sep}`))) {
    return path.join(hostProj, path.relative(projDir, resolved));
  }
  return resolved;
}

/** Pick a locally cached dev image matching the project so shell commands have node/python/git. */
async function pickShellImage(cwd: string, docker: DockerCtl): Promise<string> {
  const has = async (file: string) => fs.access(path.join(cwd, file)).then(() => true).catch(() => false);
  const candidates: string[] = [process.env.LA_WORKBENCH_IMAGE || 'la-workbench:latest'];
  if (await has('package.json')) candidates.push('node:22-bookworm-slim', 'node:22-alpine');
  if (await has('pyproject.toml') || await has('requirements.txt')) candidates.push('python:3.11-slim');
  candidates.push('alpine:3.20');
  for (const image of candidates) {
    if (await docker.hasImage(image).catch(() => false)) return image;
  }
  return 'alpine:3.20';
}

/** Keep shell outputs from flooding the context window: preserve head + tail when output is huge. */
export function clipToolOutput(text: string, maxChars = 12_000): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.45);
  const tail = Math.floor(maxChars * 0.45);
  const omitted = text.length - head - tail;
  return `${text.slice(0, head)}\n\n... [${omitted.toLocaleString('en-US')} characters omitted to protect context] ...\n\n${text.slice(-tail)}`;
}

/** Shell commands (tests, builds, installs) often need minutes; default 10m. LA_SHELL_TIMEOUT_MS to change. */
export function shellTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.LA_SHELL_TIMEOUT_MS);
  return Number.isFinite(value) && value >= 5_000 ? Math.min(value, 60 * 60_000) : 10 * 60_000;
}
