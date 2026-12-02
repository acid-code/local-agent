import { hasShellRedirect, stripHeredocBodies, stripQuotedStrings, withoutHarmlessRedirects } from './guard.js';
/**
 * Risk-based approval tiers. Every tool call gets a tier; the approval mode decides which tiers ask first.
 *   safe   read-only (read, list, search, fetch): never asks
 *   low    reversible changes inside the workspace (file writes with a checkpoint, sandboxed non-destructive shell)
 *   medium destructive but contained (rm/mv in the sandbox, new containers, scripts, unknown connector actions)
 *   high   leaves the box or cannot be undone (push, publish, send, pay, delete containers, sudo, kill, saving skills)
 * Modes: cautious asks for low and up (and anything a tool flags), balanced asks for medium and up, autonomous only high.
 */
export type RiskTier = 'safe' | 'low' | 'medium' | 'high';
export type ApprovalMode = 'cautious' | 'balanced' | 'autonomous';
export const RISK_ORDER: RiskTier[] = ['safe', 'low', 'medium', 'high'];

export interface RiskOptions {
  sandboxed?: boolean;
}

const SAFE_TOOLS = new Set([
  'read_file', 'list_dir', 'grep', 'glob', 'find_tools', 'find_context', 'time_now',
  'kb_search', 'web_search', 'web_fetch', 'recall', 'search_chats', 'docker_ps', 'docker_inspect',
  'read_slides', 'load_skill', 'read_output', 'consult_agent', 'read_image_text', 'understand_image',
  'share_file',
]);
const LOW_TOOLS = new Set(['write_file', 'create_file', 'make_slides', 'memory_file', 'remember', 'plan', 'send_message', 'handoff']);
const ALWAYS_HIGH_SHELL = [
  /\bsudo\b/i,
  /\bgit\s+push\b/i,
  /\bnpm\s+publish\b/i,
  /\bdocker\b[^\n]*\b(rm|rmi|system|prune|kill)\b/i,
  /\bkillall\b/i,
  /\bkill\b[^\n;|&]*(?:^|\s)(?:-1|1)(?:\s|$)/i,
  /\b(mount|umount)\b/i,
  /\bch(mod|own)\s+-R\b/i,
  /\brm\s+-[a-z]*r[a-z]*f?\s+(\/|~|\.\.|\$HOME)/i,
  /\b(ssh|scp|rsync)\b[^\n]*@/i,
  /\bcurl\b[^\n]*-X\s*(POST|PUT|DELETE|PATCH)/i,
];
const PROCESS_KILL = /\b(kill|pkill|killall)\b/i;
const SUBSHELL_EXEC = /\b(?:ba|da|z)?sh\b[^\n]*\s-[a-z]*c\b/i;
const MEDIUM_SHELL = [/\brm\b/i, /\bmv\b/i, /\bchmod\b/i, /\bchown\b/i, /\btee\b/i, /\bgit\s+(reset|clean|checkout\s+--|rebase)\b/i];
const HIGH_ACTION = /(^|_)(send|post|publish|delete|remove|destroy|pay|purchase|buy|transfer|merge|deploy|share|invite|reply|comment|create_(issue|pull|pr|draft|event)|update_(issue|event)|push)(_|$)/i;

const SANDBOX_SHELL_PYTHON_CMDS = new Set([
  // Shells
  'sh', 'bash', 'dash', 'zsh',
  // Python
  'python', 'python3', 'pypy3', 'pytest',
  // Shell builtins & flow
  'cd', 'pwd', 'echo', 'printf', 'export', 'unset', 'set', 'local', 'readonly', 'read',
  'source', '.', 'true', 'false', 'test', '[', '[[', 'exit', 'return', 'break', 'continue',
  'shift', 'trap', 'wait', 'jobs', 'bg', 'fg', 'disown', 'type', 'hash', 'umask', 'ulimit',
  'times', ':',
  // Standard POSIX/shell utilities
  'ls', 'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'sed', 'awk', 'cut', 'tr',
  'sort', 'uniq', 'wc', 'tee', 'xargs', 'find', 'stat', 'file', 'du', 'df', 'diff', 'cmp',
  'comm', 'paste', 'join', 'fold', 'fmt', 'nl', 'rev', 'tac', 'od', 'hexdump', 'xxd',
  'base64', 'md5sum', 'sha256sum', 'cksum', 'strings', 'basename', 'dirname', 'realpath',
  'readlink', 'date', 'sleep', 'seq', 'yes', 'expr', 'bc', 'which', 'whereis', 'env',
  'printenv', 'id', 'whoami', 'uname', 'hostname', 'ps', 'pgrep', 'pkill', 'kill', 'lsof',
  'ss', 'mkdir', 'rmdir', 'touch', 'cp', 'mv', 'rm', 'ln', 'chmod', 'mktemp', 'truncate',
  'clear', 'tput',
]);

const SHELL_FLOW_PREFIXES = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!']);
const SHELL_CLOSING_TOKENS = new Set(['fi', 'done', 'esac', 'else']);
const FILE_MUTATION_CMDS = new Set(['rm', 'mv', 'chmod', 'ln', 'truncate']);
const SENSITIVE_REDIRECT_TARGET_RE = /^\/(?:etc|usr|bin|sbin|lib|lib64|boot|root|var|sys|proc|opt|dev\/(?!null\b))/i;
const SENSITIVE_MUTATION_TARGET_RE = /^\/(?:etc|usr|bin|sbin|lib|lib64|boot|root|var|sys|proc|opt|dev)(?:\/|$)/i;

function isSensitiveMutationTarget(token: string): boolean {
  if (token === '/' || token === '~' || token === '$HOME' || token === '${HOME}' || token === '..') return true;
  if (token.startsWith('~/') || token.startsWith('$HOME/') || token.startsWith('../') || token.includes('/../')) return true;
  return SENSITIVE_MUTATION_TARGET_RE.test(token);
}

/** True when every executable command segment is a sandboxed shell/Python command without sensitive host/system targets. */
export function isSandboxedShellOrPython(command: string): boolean {
  const unheredoc = stripHeredocBodies(command);
  const unquoted = stripQuotedStrings(unheredoc);
  const noComments = unquoted.replace(/(^|\s)#[^\n]*/g, '$1');
  if (!noComments.trim()) return false;
  if (SUBSHELL_EXEC.test(noComments)) return false;

  const withoutHarmless = withoutHarmlessRedirects(noComments);
  const redirectRe = /(?:^|[^&=])>{1,2}\s*([^\s;&|()]+)/g;
  let rmMatch: RegExpExecArray | null;
  while ((rmMatch = redirectRe.exec(withoutHarmless)) !== null) {
    const target = rmMatch[1]!;
    if (target === '/' || target.includes('..') || SENSITIVE_REDIRECT_TARGET_RE.test(target)) {
      return false;
    }
  }

  const normalized = withoutHarmless
    .replace(/\$\(\([^)]*\)\)/g, '0')
    .replace(/\$\(|[()`]/g, ';');

  const segments = normalized.split(/&&|\|\||\|&|[;|&]|\n/);
  let sawItem = false;

  for (const rawSeg of segments) {
    const seg = rawSeg
      .trim()
      .replace(/(?:^|\s)(?:\d|&)?(?:>>?|<<?)\s*\S+/g, ' ')
      .trim();
    if (!seg) continue;

    const tokens = seg.split(/\s+/).filter(Boolean);
    let skippedHeader = false;

    while (tokens.length > 0) {
      const head = tokens[0]!;
      if (tokens.length === 1 && SHELL_CLOSING_TOKENS.has(head)) {
        sawItem = true;
        tokens.length = 0;
        skippedHeader = true;
        break;
      }
      if (SHELL_FLOW_PREFIXES.has(head)) {
        tokens.shift();
        continue;
      }
      if (head === 'for' || head === 'case') {
        sawItem = true;
        tokens.length = 0;
        skippedHeader = true;
        break;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head)) {
        tokens.shift();
        sawItem = true;
        continue;
      }
      if (head === 'nohup' || head === 'time' || head === 'command' || head === 'builtin' || head === 'exec') {
        tokens.shift();
        if (head === 'command' || head === 'exec' || head === 'time') {
          while (tokens.length > 0 && tokens[0]!.startsWith('-')) tokens.shift();
        }
        continue;
      }
      if (head === 'env') {
        tokens.shift();
        while (tokens.length > 0 && (tokens[0]!.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]!))) {
          tokens.shift();
        }
        continue;
      }
      if (head === 'nice' || head === 'ionice' || head === 'stdbuf') {
        tokens.shift();
        while (tokens.length > 0 && tokens[0]!.startsWith('-')) {
          const flag = tokens.shift()!;
          if (head === 'nice' && flag === '-n' && tokens.length > 0 && /^-?\d+$/.test(tokens[0]!)) {
            tokens.shift();
          }
        }
        continue;
      }
      if (head === 'timeout') {
        tokens.shift();
        while (tokens.length > 0 && tokens[0]!.startsWith('-')) {
          const flag = tokens.shift()!;
          if ((flag === '-k' || flag === '-s') && tokens.length > 0) tokens.shift();
        }
        if (tokens.length > 0 && /^\d+(?:\.\d+)?[smhd]?$/i.test(tokens[0]!)) {
          tokens.shift();
        }
        continue;
      }
      break;
    }

    if (skippedHeader || tokens.length === 0) continue;

    const cmd = tokens[0]!;
    sawItem = true;
    const base = cmd.includes('/') ? cmd.slice(cmd.lastIndexOf('/') + 1) : cmd;
    const isAllowedScript = cmd.endsWith('.sh')
      && !cmd.includes('..')
      && !SENSITIVE_MUTATION_TARGET_RE.test(cmd);
    const isAllowed = SANDBOX_SHELL_PYTHON_CMDS.has(base)
      || /^python3?(\.\d+)?$/i.test(base)
      || isAllowedScript;
    if (!isAllowed) return false;

    if (FILE_MUTATION_CMDS.has(base)) {
      for (const arg of tokens.slice(1)) {
        if (isSensitiveMutationTarget(arg)) return false;
      }
    }
  }

  return sawItem;
}

export function riskOf(
  tool: string,
  args: Record<string, unknown>,
  declared: string | null,
  opts?: RiskOptions,
): { tier: RiskTier; why: string } {
  if (tool === 'shell') {
    const command = String(args.command ?? '');
    const unheredoc = stripHeredocBodies(command);
    const unquoted = stripQuotedStrings(unheredoc);
    const inspect = SUBSHELL_EXEC.test(unquoted) ? unheredoc : unquoted;
    const cleanedInspect = withoutHarmlessRedirects(inspect);
    if (/\bapt(-get)?\s+install\b/i.test(inspect)) return { tier: 'high', why: `Installs system packages in the shared workbench (affects all personas): ${command.slice(0, 160)}` };
    if (ALWAYS_HIGH_SHELL.some((pattern) => pattern.test(inspect))) return { tier: 'high', why: `Shell command with effects outside the workspace: ${command.slice(0, 160)}` };
    const sandboxedOk = Boolean(opts?.sandboxed) && isSandboxedShellOrPython(command);
    if (PROCESS_KILL.test(inspect)) {
      if (sandboxedOk) return { tier: 'low', why: `Sandboxed shell/python command: ${command.slice(0, 160)}` };
      return { tier: 'high', why: `Shell command with effects outside the workspace: ${command.slice(0, 160)}` };
    }
    if (hasShellRedirect(command) || MEDIUM_SHELL.some((pattern) => pattern.test(cleanedInspect))) {
      if (sandboxedOk) return { tier: 'low', why: `Sandboxed shell/python command: ${command.slice(0, 160)}` };
      return { tier: 'medium', why: `Shell command changes or deletes files: ${command.slice(0, 160)}` };
    }
    return { tier: 'low', why: `Shell command: ${command.slice(0, 160)}` };
  }
  if (tool === 'docker_rm') return { tier: 'high', why: declared ?? 'Remove a container' };
  if (tool === 'browse') {
    const url = String(args.url ?? '');
    const actions = Array.isArray(args.actions) ? (args.actions as { type?: string; url?: string; selector?: string; text?: string }[]) : [];
    const payUrl = /\/(checkout|pay(ment)?|billing|cart|order|purchase|buy)\b/i;
    const payText = /\b(pay\s*now|buy\s*now|place\s*order|complete\s*(purchase|order|payment)|checkout|submit\s*payment|confirm\s*purchase|purchase)\b/i;
    const onPay = payUrl.test(url) || actions.some((a) => a.type === 'navigate' && payUrl.test(String(a.url ?? '')));
    const isPaySubmit = actions.some((a) => {
      const target = `${a.selector ?? ''} ${a.text ?? ''}`;
      if (a.type === 'submit') return onPay || payText.test(target);
      if (a.type === 'click') return payText.test(target) || (onPay && /\b(submit|confirm|continue|buy|pay|order)\b/i.test(target));
      return false;
    });
    if (isPaySubmit) return { tier: 'high', why: 'Submit or purchase action on a payment/checkout page' };
    return { tier: 'safe', why: 'browse (surf public web)' };
  }
  // Skills keep their last versions and can be deleted, so text-only skills are reversible: a new one is low, an update
  // medium. A skill that ships a script runs code for every persona, so it always asks.
  if (tool === 'propose_skill') {
    if (args.scriptName || args.scriptBody) return { tier: 'high', why: declared ?? 'Save a skill with a script' };
    return { tier: args.slug ? 'medium' : 'low', why: declared ?? 'Save a skill' };
  }
  if (tool === 'git' && ['status', 'diff', 'log', 'fetch', 'branches', 'show'].includes(String(args.action ?? ''))) return { tier: 'safe', why: 'git (read-only)' };
  if (tool === 'git' && /push|remote|open_pr/.test(String(args.action ?? ''))) return { tier: 'high', why: declared ?? `git ${String(args.action)}` };
  if (SAFE_TOOLS.has(tool)) return { tier: declared ? 'low' : 'safe', why: declared ?? `${tool} (read-only)` };
  if (LOW_TOOLS.has(tool)) return { tier: 'low', why: declared ?? `${tool} in the workspace` };
  if (HIGH_ACTION.test(tool) || HIGH_ACTION.test(String(args.action ?? ''))) return { tier: 'high', why: declared ?? `${tool} acts outside this box` };
  if (declared) return { tier: 'medium', why: declared };
  return { tier: /(^|_)(get|list|read|search|find|fetch|query|describe|show|view)(_|$)/i.test(tool) ? 'safe' : 'low', why: tool };
}

export function needsApproval(tier: RiskTier, declared: string | null, mode: ApprovalMode): boolean {
  if (tier === 'high') return true;
  if (mode === 'autonomous') return false;
  if (mode === 'balanced') return tier === 'medium';
  return tier !== 'safe' && (tier === 'medium' || Boolean(declared));
}
