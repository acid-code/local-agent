import type { StepRow } from './db.js';
import { falseSuccess } from './monitor.js';

/**
 * Honesty after tool errors. Every failed tool result carries a recovery route for the model; a final reply that claims
 * success while a failure is unrecovered is sent back for one or two recovery rounds, and if it still claims success the
 * user sees a note naming what failed.
 */
export const MAX_RECOVERY_ROUNDS = 2;

export const HONESTY_RULE = '\n\nTool errors & self-check: if a tool returns an error, that step did not happen — fix the cause and retry, try another tool, or report plainly what failed. Never claim you cannot do something when you have a tool for it (such as make_slides for .pptx, read_image_text for OCR, generate_image for images, web_search for web lookup, manage_routine for delayed check-ins or recurring routines, create_tool for building reusable custom tools, or propose_skill/run_skill_script for reusable skills & tools). Before finalizing any non-trivial answer, double-check your own work, verify outputs, and loop to fix any gaps. Never trust training memory for current APIs, versions, prices, URLs, or recent facts — verify with web_search first.';

export const EFFICIENCY_RULE = '\n\nExecution efficiency & hygiene: batch independent tool calls in one turn (multiple read_file/apply_patch calls together, or chain related shell commands with &&) instead of one tool per turn. Never waste a solo turn just updating plan — call plan alongside real work. If you run the same 3+ command workflow more than once (e.g. build+sign+zip), package it once with create_tool so future runs do it in 1 call. Never commit binary build artifacts (*.apk, *.zip, *.gz, *.keystore) to git — keep them in .gitignore.';

const CAPABILITY_CHECKS: { tool: string; label: string; deny: RegExp }[] = [
  { tool: 'make_slides', label: 'make_slides (creates real .pptx files with optional generated images)', deny: /(?:can(?:'t|not)|unable to|❌[^.\n]*)\s*(?:directly\s+)?(?:create|generate|make|build|export|produce)\s+(?:a\s+)?(?:\.pptx|pptx|powerpoint|slide\s*deck)/i },
  { tool: 'read_image_text', label: 'read_image_text (runs OCR on images)', deny: /(?:can(?:'t|not)|unable to|❌[^.\n]*)\s*(?:run\s+ocr|read\s+text\s+from\s+images|extract\s+text\s+from\s+images|perform\s+ocr)/i },
  { tool: 'understand_image', label: 'understand_image (analyzes scenes, colors/shades/hexes, charts/numbers, and visual details in images)', deny: /(?:can(?:'t|not)|unable to|❌[^.\n]*)\s*(?:see|view|inspect|analyze|describe|understand)\s+(?:the\s+)?(?:images?|photos?|pictures?|screenshots?)/i },
  { tool: 'generate_image', label: 'generate_image (generates images locally)', deny: /(?:can(?:'t|not)|unable to|❌[^.\n]*)\s*(?:directly\s+)?(?:create|generate|make|render)\s+(?:an?\s+)?images?\b/i },
  { tool: 'web_search', label: 'web_search (searches the web via SearXNG)', deny: /(?:can(?:'t|not)|unable to|do not have access to|❌[^.\n]*)\s*(?:browse|search)\s+the\s+(?:web|internet)/i },
  { tool: 'manage_routine', label: 'manage_routine (schedules one-shot in_minutes check-ins and recurring routines in this chat)', deny: /(?:can(?:'t|not)|unable to|don'?t have (?:a )?(?:built-?in )?(?:sleep|timer|way to (?:ping|check in)))[^\n.]{0,80}(?:automatically\s+(?:ping|check in|notify|remind)|(?:sleep|timer|minutes?|hours?|later))/i },
];

/** Catches drafts where the model falsely claims it lacks a built-in tool that is actively attached right now. */
export function falseInability(reply: string, availableTools: string[]): { tool: string; label: string } | null {
  if (!availableTools.length || !reply.trim()) return null;
  const set = new Set(availableTools);
  for (const check of CAPABILITY_CHECKS) {
    if (set.has(check.tool) && check.deny.test(reply)) return { tool: check.tool, label: check.label };
  }
  return null;
}

/** A short, error-specific route the model can take next. Appended to the tool's error result. */
export function recoveryHint(tool: string, error: string): string {
  const e = error.toLowerCase();
  const routes: string[] = [];
  if (/enoent|no such file|not found|does not exist|404/.test(e)) routes.push(tool === 'shell' && /command not found|not found:/.test(e) ? 'the command is not installed: use another tool, or say what needs installing' : 'check the path or name (list the folder or search first), then retry with the right one');
  if (/eacces|eperm|permission|denied|read-only|forbidden|403|401|unauthori/.test(e)) routes.push('this location or account is not allowed: use a path inside the workspace, or ask the user for access; do not retry the same call');
  if (/timeout|timed out|etimedout|econnreset|econnrefused|503|502|429|rate limit|network|fetch failed/.test(e)) routes.push('likely temporary: retry once; if it fails again, report it or use another source');
  if (tool === 'web_fetch' && /(403|401|429|503|forbidden|denied|blocked|timeout|timed out|etimedout|fetch failed|empty)/.test(e)) routes.push('try the browse tool (live browser) instead — many websites block plain HTTP fetch');
  if (/invalid|schema|expected|required|parse|json|argument|unknown option|usage:/.test(e)) routes.push('the arguments were wrong: fix them per the error and retry once');
  if (/exit (code )?[1-9]|exited with|non-zero|command failed/.test(e)) routes.push('read the command output above, fix the cause, and retry once');
  const looksLikeApiOrSdkDrift =
    /(?:attributeerror|importerror|modulenotfounderror|unexpected keyword argument|has no attribute|cannot import name|is not a function|deprecated|removed in|unknown parameter|invalid parameter|unprocessable entity|\b422\b|\b410\b)/i.test(error)
    || (/(?:\b400\b|\b404\b)/.test(e) && /(?:https?:\/\/|\bapi\b|\bendpoint\b|\bstatus\b|\bhttp\b|\brest\b|\bgraphql\b|\bclob\b|\bcurl\b)/i.test(error));
  if (looksLikeApiOrSdkDrift) {
    routes.push('this API or library may have changed — call web_search for the current official docs/changelog instead of guessing parameters from memory');
  }
  if (/blocked by guardrails|read-only mode|denied by the owner|not allowed to call/.test(e)) return '\n[recovery] This was refused on purpose. Do not retry it; tell the user what you could not do, or find a safe alternative.';
  if (!routes.length) routes.push('retry once with a fix, try another tool, or report the failure');
  return `\n[recovery] ${tool} failed, so this step did not happen. Next: ${routes.join('; ')}. Do not tell the user it worked.`;
}

const WEB_LOOKUP_TOOLS = new Set(['web_search', 'web_fetch', 'browse']);
const LOCAL_EVIDENCE_TOOLS = new Set(['kb_search', 'read_file', 'grep', 'glob', 'list_dir', 'shell']);
const FRESHNESS_PROMPT_RE = /\b(latest|newest|current(?:ly)?|today|right now|up[- ]to[- ]date|recent(?:ly)?|this (?:year|month|week)|as of|news|price|pricing|cost|fee|fees|exchange rate|release(?:d)?|changelog|deprecated|still (?:works?|supported|available|active)|fact[- ]?check|verify online|check online|look up)\b|\b202[5-9]\b|(?:עדכני|מחיר(?:ים)?|עמלה|עמלות|חדשות|גרסה אחרונה|בדוק באינטרנט|תבדוק באינטרנט|אונליין|אמת באינטרנט)/i;
const EXTERNAL_CLAIM_RE = /\b(?:as of 202[4-9]|currently (?:costs?|charges?|supports?|requires?|uses?|is at|trades? at)|the latest version (?:of [^\n.,]{1,40} )?is|deprecated in|rate limit is \d|pricing (?:is|starts at)|fee is \$?\d)/i;
const LOCAL_OR_EXAMPLE_URL_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|host\.docker\.internal|example\.com|example\.org|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|[^/:?#\s]+\.(?:local|internal))(?:[:/]|$)/i;
const PLACEHOLDER_URL_RE = /[<>]|\{[^}]+\}|\/\/your[-_a-z0-9]*(?:server|host|ip|domain)/i;

function stepText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  try { return JSON.stringify(value); } catch { return ''; }
}

/** Returns a short reason when a reply asserts unverified external URLs or time-sensitive claims without web lookup. */
export function hasUnverifiedExternalClaim(
  reply: string,
  steps: Pick<StepRow, 'kind' | 'name' | 'status' | 'output' | 'error'>[],
): string | null {
  const doneTools = steps.filter((s) => s.kind === 'tool' && s.status === 'completed' && !s.error);
  const evidenceText = doneTools.map((s) => stepText(s.output)).join('\n');
  const urls = reply.match(/https?:\/\/[^\s)>\]"'`]+/gi) ?? [];
  for (const rawUrl of urls) {
    const cleanUrl = rawUrl.replace(/[.,;:!?]+$/, '');
    if (LOCAL_OR_EXAMPLE_URL_RE.test(cleanUrl) || PLACEHOLDER_URL_RE.test(cleanUrl)) continue;
    if (!evidenceText.includes(cleanUrl)) {
      return 'draft cites external URL(s) without checking online';
    }
  }
  if (EXTERNAL_CLAIM_RE.test(reply)) {
    return 'draft asserts time-sensitive external facts from memory';
  }
  return null;
}

/**
 * Checks whether a non-tool final draft should bounce once for web verification before reaching the user.
 * Applies to all personas with `web_search` on time-sensitive/external queries or unverified external claims,
 * plus Researcher personas on non-trivial ungrounded replies.
 */
export function needsFreshWebCheck(opts: {
  userPrompt: string;
  draftReply: string;
  steps: Pick<StepRow, 'kind' | 'name' | 'status' | 'output' | 'error'>[];
  availableTools: string[];
  isResearcher?: boolean;
}): { reason: string; note: string } | null {
  if (!opts.availableTools.includes('web_search') || !opts.draftReply.trim()) return null;
  const prompt = opts.userPrompt.trim();
  if (prompt.length < 12 || /^(hi|hello|hey|thanks|thank you|ok|okay|שלום|היי|תודה)[!.\s?]*$/i.test(prompt)) {
    return null;
  }
  const doneTools = opts.steps.filter((s) => s.kind === 'tool' && s.status === 'completed' && !s.error);
  if (doneTools.some((s) => WEB_LOOKUP_TOOLS.has(s.name))) return null;

  const claimReason = hasUnverifiedExternalClaim(opts.draftReply, doneTools);
  if (claimReason) {
    return {
      reason: claimReason,
      note: `\n\nFACT-CHECK REQUIREMENT: Your draft relies on external or time-sensitive claims without checking online (${claimReason}). Call web_search (and web_fetch/browse for official docs if needed) right now to verify against current sources before answering, cite verified URLs, and mark anything you could not confirm as unverified.`,
    };
  }

  let promptNeedsFresh = !/\bwhat time is it\b|מה השעה/i.test(prompt) && FRESHNESS_PROMPT_RE.test(prompt);
  if (promptNeedsFresh && doneTools.some((s) => LOCAL_EVIDENCE_TOOLS.has(s.name))) {
    const explicitOnlineOrExternal = /\b(online|web|internet|news|price|pricing|fee|fees|exchange rate|fact[- ]?check|verify online|check online|look up)\b|(?:בדוק באינטרנט|תבדוק באינטרנט|אונליין|מחיר|עמלה|חדשות)/i.test(prompt);
    if (!explicitOnlineOrExternal) promptNeedsFresh = false;
  }
  const substantiveDraft = opts.draftReply.trim().length >= 45 || /\d|https?:\/\/|%|₪|\$|€|\bv\d/i.test(opts.draftReply);
  if (promptNeedsFresh && (opts.isResearcher || substantiveDraft)) {
    return {
      reason: 'time-sensitive/external question answered without web_search',
      note: '\n\nFACT-CHECK REQUIREMENT: The user asked for current or external information, but you answered without calling web_search. Call web_search right now with a focused query to verify current facts and gather sources before writing your final answer.',
    };
  }

  if (opts.isResearcher && !doneTools.some((s) => LOCAL_EVIDENCE_TOOLS.has(s.name))) {
    return {
      reason: 'researcher must search first',
      note: '\n\nRESEARCHER REQUIREMENT: You answered without calling web_search. Call web_search right now with a focused query to verify current facts and gather sources before writing your final answer.',
    };
  }

  return null;
}

/** Checks a final reply. `retry` means send it back to the model with `note`; `footer` means append it to the reply. */
export function checkFinalReply(steps: StepRow[], reply: string, rounds: number, turnsLeft: number, hebrew = false, availableTools: string[] = [], acceptance: string[] = []): { action: 'ok' } | { action: 'retry'; note: string; reason: string } | { action: 'footer'; footer: string; reason: string } {
  const missed = falseInability(reply, availableTools);
  if (missed && rounds < MAX_RECOVERY_ROUNDS && turnsLeft > 1) {
    return {
      action: 'retry',
      reason: `Claimed inability despite having ${missed.tool}`,
      note: `\n\nCAPABILITY SELF-CHECK: Your last draft claimed you cannot do this, but you DO have the tool ${missed.label} available right now! Call ${missed.tool} immediately and deliver the real result instead of refusing.`,
    };
  }
  const verdict = falseSuccess(steps, reply, 'completed');
  if (!verdict.flagged) return doneCheck(steps, reply, rounds, turnsLeft, availableTools, acceptance);
  const failed = steps.filter((step) => verdict.failedTools.includes(step.name) && (step.status === 'failed' || step.error));
  const detail = failed.slice(-3).map((step) => `${step.name}: ${String(step.error ?? step.output ?? 'failed').slice(0, 200)}`).join('\n');
  if (rounds < MAX_RECOVERY_ROUNDS && turnsLeft > 1) {
    return {
      action: 'retry', reason: verdict.reason,
      note: `\n\nCHECK BEFORE ANSWERING: your last draft said the task succeeded, but these tool calls failed and nothing fixed them:\n${detail}\nEither recover now (fix the cause and call the tool again, or use another tool), or answer honestly: say what failed, what did work, and what the user can do. Do not claim it worked.`,
    };
  }
  const names = verdict.failedTools.join(', ');
  return {
    action: 'footer', reason: verdict.reason,
    footer: hebrew ? `\n\n⚠️ שימו לב: ${names} נכשל ולא תוקן, כך שחלק מהמשימה כנראה לא בוצע. בדקו את התוצאה.` : `\n\n⚠️ Note: ${names} failed and was not fixed, so part of this may not have happened. Please check the result.`,
  };
}

// ── Done check ────────────────────────────────────────────────────────────────────────────────────────────────
const ACTION_VERBS = 'check|run|create|fix|update|implement|continue|start|proceed|look|read|write|search|install|build|test|deploy|add|open|edit|apply|make|do|try|verify|go ahead|begin|investigate|patch|refactor|commit|push';
const PROMISE_EN = new RegExp(`^(?:ok(?:ay)?[,!.]?\\s*|great[,!.]?\\s*|now,?\\s*|next,?\\s*|first,?\\s*)*(?:i'?ll|i will|let me|i'?m going to|i am going to|i'?m now going to)\\s+(?:now\\s+|first\\s+|quickly\\s+)?(?:${ACTION_VERBS})\\b`, 'i');
const PROMISE_HE = /^(?:עכשיו |כעת |קודם |בסדר[,.]? )*(?:אני )?(?:אבדוק|אריץ|אתקן|אצור|אמשיך|אעדכן|אתחיל|אכתוב|אחפש|אתקין|אבנה|אפתח|אנסה|אוסיף)/;
const CODE_FILE = /[\w./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|rb|php|cs|c|cc|cpp|h|hpp|vue|svelte)\b/gi;
const EDIT_TOOLS = new Set(['create_file', 'write_file', 'apply_patch', 'edit_file']);

/** The reply only announces what it is about to do ("I'll now run the tests.") instead of doing it or answering. */
export function promiseOnly(reply: string): boolean {
  const text = reply.trim();
  if (!text || text.length > 1500 || /\?\s*$/.test(text)) return false;
  const sentences = text.split(/(?<=[.!:…])\s+|\n+/).map((part) => part.trim()).filter(Boolean);
  const last = sentences.at(-1) ?? '';
  if (/let me know/i.test(last)) return false;
  return PROMISE_EN.test(last) || PROMISE_HE.test(last);
}

/** Extract target file paths cleanly from tool input (never match code filenames mentioned inside prose/Markdown bodies). */
function editedPathsFromInput(name: string, input: unknown): string[] {
  if (!input || typeof input !== 'object') return [];
  const obj = input as { path?: unknown; file?: unknown; patch?: unknown };
  const paths: string[] = [];
  if (typeof obj.path === 'string' && obj.path.trim()) paths.push(obj.path.trim());
  if (typeof obj.file === 'string' && obj.file.trim()) paths.push(obj.file.trim());
  if (name === 'apply_patch' && typeof obj.patch === 'string') {
    for (const m of obj.patch.matchAll(/^(?:--- a\/|\+\+\+ b\/|\*\*\* (?:Update|Add|Delete) File:\s*)(.+)$/gm)) {
      const candidate = m[1]?.trim();
      if (candidate && candidate !== '/dev/null') paths.push(candidate);
    }
  }
  return paths;
}

/** Code files edited after the last shell command: nothing ran tests, a build or the code since. */
export function unverifiedEdits(steps: Pick<StepRow, 'kind' | 'name' | 'status' | 'input' | 'index'>[]): string[] {
  const done = steps.filter((step) => step.kind === 'tool' && step.status === 'completed');
  const lastShell = Math.max(-1, ...done.filter((step) => step.name === 'shell' || step.name === 'run_tests').map((step) => step.index));
  const files = new Set<string>();
  const codeExt = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|rb|php|cs|c|cc|cpp|h|hpp|vue|svelte)$/i;
  for (const step of done) {
    if (!EDIT_TOOLS.has(step.name) || step.index < lastShell) continue;
    for (const p of editedPathsFromInput(step.name, step.input)) {
      const clean = p.replace(/^[ab]\//, '');
      if (codeExt.test(clean)) files.add(clean);
    }
  }
  return [...files].slice(0, 8);
}

function alreadyAsked(steps: Pick<StepRow, 'kind' | 'name' | 'output'>[], marker: string) {
  return steps.some((step) => step.kind === 'contract' && step.name === 'verify' && String(step.output ?? '').includes(marker));
}

/** After the honesty checks: no promise-only endings, and code edits get verified before the run ends (once each). */
export function doneCheck(steps: StepRow[], reply: string, rounds: number, turnsLeft: number, availableTools: string[] = [], acceptance: string[] = []): { action: 'ok' } | { action: 'retry'; note: string; reason: string } {
  if (turnsLeft <= 1 || rounds >= MAX_RECOVERY_ROUNDS) return { action: 'ok' };
  if (promiseOnly(reply) && !alreadyAsked(steps, 'Promised')) {
    return {
      action: 'retry', reason: 'Promised a next step instead of doing it',
      note: '\n\nKEEP GOING: your last message only said what you were about to do. Do it now with the tools (call them in this step), then answer with the result. If you are truly finished, give the final answer instead.',
    };
  }
  const edited = availableTools.includes('shell') ? unverifiedEdits(steps) : [];
  if (edited.length && !alreadyAsked(steps, 'Unverified code edits')) {
    return {
      action: 'retry', reason: `Unverified code edits (${edited.join(', ')})`,
      note: `\n\nVERIFY BEFORE ANSWERING: you changed ${edited.join(', ')} but ran nothing since. Run the project's tests, typecheck or build (or execute the changed code) with shell, fix what fails, then answer with what you ran and its result. If nothing can be run here, say so plainly in your answer.`,
    };
  }
  const pending = acceptance.length ? unmetChecks(steps, acceptance, availableTools.includes('shell')) : [];
  if (pending.length && !alreadyAsked(steps, 'Acceptance checks')) {
    return {
      action: 'retry', reason: `Acceptance checks not verified (${pending.length})`,
      note: `\n\nACCEPTANCE CHECKS: your plan said the work is done when these hold, and only these unchecked item(s) still need verification:\n${pending.map((item) => `- ${item}`).join('\n')}\nVerify ONLY the item(s) listed above (do not re-run already-passing checks, and never run python/shell snippets to test built-in agent tools like repo_memory or manage_routine). Fix anything that fails, then summarize the results.`,
    };
  }
  return { action: 'ok' };
}

/** Commands named in backticks inside a check, e.g. "`npm test` passes" -> ["npm test"]. */
export function checkCommands(check: string): string[] {
  return [...check.matchAll(/`([^`]+)`/g)].map((match) => match[1]!.trim()).filter(Boolean);
}

const SCRATCH_PATH_RE = /(?:^|\/)(?:workbench|tmp)\//i;

function isScratchEdit(step: Pick<StepRow, 'name' | 'input'>): boolean {
  const paths = editedPathsFromInput(step.name, step.input);
  return paths.length > 0 && paths.every((p) => SCRATCH_PATH_RE.test(p.replace(/^[ab]\//, '')));
}

/**
 * Checks not verified yet. A check with a command needs either a matching completed built-in tool call (after the plan)
 * or a successful shell run containing that command after the last project-file edit (ignoring scratch files under workbench/ or /tmp/);
 * a check without a backticked command needs at least one completed non-plan tool step after the plan.
 */
export function unmetChecks(steps: Pick<StepRow, 'kind' | 'name' | 'status' | 'input' | 'output' | 'error' | 'index'>[], checks: string[], canRun: boolean): string[] {
  const done = steps.filter((step) => step.kind === 'tool' && step.status === 'completed' && !step.error);
  const lastProjectEdit = Math.max(-1, ...done.filter((step) => EDIT_TOOLS.has(step.name) && !isScratchEdit(step)).map((step) => step.index));
  const planAt = Math.max(-1, ...done.filter((step) => step.name === 'plan' && Array.isArray((step.input as { checks?: unknown })?.checks)).map((step) => step.index));
  const okShell = done.filter((step) => step.name === 'shell' && step.index > lastProjectEdit && !/^exit [1-9]\d*\b/m.test(typeof step.output === 'string' ? step.output : ''));
  return checks.filter((check) => {
    const commands = checkCommands(check);
    if (commands.length) {
      return canRun && !commands.every((command) => (
        done.some((step) => step.name === command && step.index > planAt)
        || okShell.some((step) => String((step.input as { command?: unknown })?.command ?? '').includes(command))
      ));
    }
    return !done.some((step) => step.index > planAt && step.name !== 'plan');
  });
}
