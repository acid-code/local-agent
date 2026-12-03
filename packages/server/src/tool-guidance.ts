import path from 'node:path';
import type { Tool } from './tools.js';
import { catalogHint, compactSchema, rankTools } from './toolsearch.js';

const ALIAS_MAP: Record<string, string[]> = {
  repo: ['label', 'project', 'repository', 'repo_label', 'name'],
  project: ['repo', 'label', 'cwd', 'repository'],
  cwd: ['project', 'repo', 'dir', 'directory'],
  query: ['q', 'pattern', 'search', 'keywords', 'text'],
  path: ['file', 'file_path', 'filepath', 'target'],
  url: ['href', 'link', 'uri'],
  action: ['op', 'operation', 'mode', 'cmd'],
  command: ['cmd', 'script'],
};

const ACTION_SYNONYMS: Record<string, string[]> = {
  index: ['reindex', 're-index', 'refresh', 'scan', 'rebuild'],
  read: ['get', 'show', 'view', 'inspect'],
  update: ['save', 'write', 'set', 'edit'],
  status: ['list', 'ls'],
};

const EMPTY_STRING_ALLOWED = new Set([
  'write_file:content',
  'create_file:content',
  'apply_patch:search',
  'apply_patch:replace',
]);

const BASIC_PRIMITIVES = new Set([
  'read_file', 'write_file', 'create_file', 'apply_patch', 'list_dir', 'grep', 'glob',
  'shell', 'git', 'plan', 'tasks', 'enter_plan_mode', 'exit_plan_mode',
  'read_output', 'set_focus', 'think', 'time_now', 'find_tools',
]);

/** Baseline built-ins already well-covered by tool schemas & prompt rules in full mode (keeps small context budgets tight). */
const FULL_MODE_BASELINE = new Set([
  ...BASIC_PRIMITIVES,
  'web_search', 'web_fetch', 'remember', 'recall', 'kb_search', 'load_skill',
  'memory_file', 'search_chats', 'manage_timer', 'manage_routine', 'manage_trigger', 'request_secret',
  'run_skill_script', 'run_tool_script', 'find_context', 'share_file', 'slide_draft',
  'repo_sync', 'sqlite_query', 'vpn', 'helpers', 'spawn_agent', 'consult_agent',
  'send_message', 'handoff', 'request_folder', 'handoff_cli', 'docker_ps',
  'docker_inspect', 'docker_run', 'docker_rm',
]);

function firstSentence(text: string, maxLen = 120): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  const dot = clean.search(/[.!?](?:\s|$)/);
  const head = dot > 0 && dot <= maxLen ? clean.slice(0, dot + 1) : clean;
  return head.length > maxLen ? `${head.slice(0, maxLen - 1)}…` : head;
}

function isBlank(val: unknown): boolean {
  return val === undefined || val === null || (typeof val === 'string' && !val.trim());
}

function normalizeActionValue(raw: string, allowed: string[]): string {
  const exactCi = allowed.find((item) => item.toLowerCase() === raw.toLowerCase());
  if (exactCi) return exactCi;
  const low = raw.trim().toLowerCase();
  for (const [target, synonyms] of Object.entries(ACTION_SYNONYMS)) {
    if (allowed.includes(target) && synonyms.includes(low)) return target;
  }
  return raw;
}

export function validateAndCoerceToolArgs(
  tool: Tool,
  rawArgs: Record<string, unknown>,
): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  const params = (tool.parameters ?? {}) as {
    properties?: Record<string, { type?: string; enum?: unknown[] }>;
    required?: string[];
  };
  const props = params.properties ?? {};
  const declared = new Set(Object.keys(props));
  const required = new Set(params.required ?? []);
  const next: Record<string, unknown> = { ...(rawArgs ?? {}) };

  // Process required properties first, then optional ones, applying safe alias mapping only for undeclared alias keys.
  const orderedKeys = [...required, ...Object.keys(props).filter((k) => !required.has(k))];
  for (const key of orderedKeys) {
    if (!declared.has(key)) continue;
    if (isBlank(next[key])) {
      for (const alias of ALIAS_MAP[key] ?? []) {
        if (!declared.has(alias) && !isBlank(next[alias])) {
          next[key] = next[alias];
          break;
        }
      }
    }
    const spec = props[key];
    if (!spec || next[key] === undefined || next[key] === null) continue;

    if ((spec.type === 'integer' || spec.type === 'number') && typeof next[key] === 'string') {
      const trimmed = (next[key] as string).trim();
      if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
        const num = Number(trimmed);
        if (Number.isFinite(num) && (spec.type !== 'integer' || Number.isInteger(num))) {
          next[key] = num;
        }
      }
    } else if (spec.type === 'boolean' && typeof next[key] === 'string') {
      const low = (next[key] as string).trim().toLowerCase();
      if (low === 'true') next[key] = true;
      else if (low === 'false') next[key] = false;
    }

    if (Array.isArray(spec.enum) && spec.enum.length > 0 && typeof next[key] === 'string') {
      const strEnums = spec.enum.filter((v): v is string => typeof v === 'string');
      if (strEnums.length === spec.enum.length) {
        next[key] = normalizeActionValue(next[key] as string, strEnums);
      }
    }
  }

  const issues: string[] = [];
  for (const key of required) {
    const val = next[key];
    const allowEmpty = EMPTY_STRING_ALLOWED.has(`${tool.name}:${key}`);
    if (val === undefined || val === null) {
      issues.push(`missing required "${key}"`);
      continue;
    }
    if (props[key]?.type === 'string' && typeof val === 'string' && !allowEmpty && !val.trim()) {
      issues.push(`empty required string "${key}"`);
    }
  }

  for (const [key, spec] of Object.entries(props)) {
    const val = next[key];
    if (val === undefined || val === null) continue;
    if (Array.isArray(spec.enum) && spec.enum.length > 0 && !spec.enum.includes(val)) {
      issues.push(`invalid ${key} "${String(val)}" (expected: ${spec.enum.map(String).join(' | ')})`);
    }
  }

  if (issues.length > 0) {
    return {
      ok: false,
      error: `Invalid arguments for ${tool.name}: ${issues.join('; ')}.\nExpected signature:\n${compactSchema(tool)}`,
    };
  }
  return { ok: true, args: next };
}

export function buildNativeToolManifest(
  menuTools: Tool[],
  opts: { compactCoding: boolean; alreadyDescribed?: Set<string>; discoverable?: Tool[]; servers?: Map<string, string> },
): string {
  const skip = opts.compactCoding ? BASIC_PRIMITIVES : FULL_MODE_BASELINE;
  const candidates = menuTools.filter(
    (tool) => !skip.has(tool.name) && !opts.alreadyDescribed?.has(tool.name),
  );
  const extraHint = opts.compactCoding && opts.discoverable?.length
    ? `\nOther built-in/MCP tools (call find_tools({ query }) to inspect args, or call directly): ${catalogHint(opts.discoverable, opts.servers ?? new Map(), 600)}`
    : '';
  if (candidates.length === 0) {
    return opts.compactCoding
      ? `\n\nNative tools first: always call built-in tools directly (or find_tools) before scripting workarounds in shell.${extraHint}`
      : '';
  }
  const lines = candidates.map((tool) => {
    const req = ((tool.parameters as { required?: string[] } | undefined)?.required ?? []).join(', ');
    return `- ${tool.name}(${req}): ${firstSentence(tool.description, 120)}`;
  });
  if (opts.compactCoding) {
    return `\n\nNative tools active for this turn (ALWAYS call these built-in tools directly instead of running shell/npx/python scripts to reimplement them):\n${lines.join('\n')}${extraHint}`;
  }
  return `\n\nAdditional active tools you can call directly right now:\n${lines.join('\n')}`;
}

export function shellWorkaroundTip(command: string, availableToolNames: Set<string>): string {
  if (!availableToolNames.has('web_search')) return '';
  const usesHttpClient = /\b(curl|wget|fetch|http\.get|requests\.get|urllib)\b/i.test(command);
  const hitsSearchEngine = /(?:duckduckgo\.com|google\.com\/search|bing\.com\/search|search\.yahoo\.com)/i.test(command);
  if (usesHttpClient && hitsSearchEngine) {
    return '\n[native tool tip] Built-in web_search (SearXNG), web_fetch, and browse are available directly — use them instead of scraping search engines in shell.';
  }
  return '';
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j]!;
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j]!, dp[j - 1]!);
      prev = temp;
    }
  }
  return dp[n]!;
}

export function suggestClosestTools(
  unknownName: string,
  catalog: Tool[],
  servers?: Map<string, string>,
): string[] {
  const query = unknownName.trim().toLowerCase();
  if (!query || !catalog.length) return [];
  const scores = new Map<string, number>();

  for (const row of rankTools(catalog, query.replace(/[_.:-]+/g, ' '), servers)) {
    scores.set(row.tool.name, (scores.get(row.tool.name) ?? 0) + row.score * 2);
  }

  for (const tool of catalog) {
    const name = tool.name.toLowerCase();
    let s = scores.get(tool.name) ?? 0;
    if (name.includes(query) || query.includes(name)) s += 5;
    const dist = levenshtein(query, name);
    const maxLen = Math.max(query.length, name.length);
    if (maxLen > 0 && dist <= Math.max(2, Math.floor(maxLen * 0.45))) {
      s += Math.max(1, 6 - dist);
    }
    if (s > 0) scores.set(tool.name, s);
  }

  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([name]) => name);
}

export function enrichToolError(tool: Tool | undefined, message: string): string {
  const hints: string[] = [];
  if (tool && /Name the project|Unknown project|Unknown .* action|Missing |required|Invalid arguments/i.test(message)) {
    hints.push(`\nExpected signature:\n${compactSchema(tool)}`);
  }
  if (tool?.name === 'shell' && /\/data\/repos\/[^\s:]+.*No such file/i.test(message)) {
    hints.push('\n[shell path] In shell, the selected project (cwd="<label>") is ALREADY mounted as your current working directory. Run commands directly from "." without "cd /data/repos/...".');
  }
  if (tool?.name === 'shell' && /EAI_AGAIN|registry\.npmjs\.org|tsx:\s*not found/i.test(message)) {
    hints.push('\n[shell sandbox] This shell sandbox has no internet for npx downloads and may not have global dev tools. Prefer native built-in tools (or locally installed binaries) instead of npx.');
  }
  return hints.join('');
}

export function rewriteSandboxCommand(command: string, cwd: string, targetPath = '/work'): string {
  const resolved = path.resolve(cwd);
  if (!resolved || resolved === targetPath || !path.isAbsolute(resolved)) return command;
  const escaped = resolved.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^|[\\s'"=:(;<&|])${escaped}(?=$|[\\/\\s'"&|;)])`, 'g');
  return command.replace(re, `$1${targetPath}`);
}
