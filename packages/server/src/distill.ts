import type { StepRow } from './db.js';
import type { ModelProvider } from './providers.js';
import {
  MEMORY_CAPS,
  combinedMemory,
  readMemoryFile,
  readSharedBrainFile,
  writeMemoryFile,
  writeSharedBrainFile,
} from './learning.js';
import { now } from './util.js';

export interface DistillCandidate {
  lessons: string[];
  taste: string[];
  toolOpportunity?: string | null;
  source: 'deterministic' | 'fast-model' | 'combined';
}

type StepLike = Pick<StepRow, 'kind' | 'name' | 'status' | 'input' | 'output' | 'error'>;

const PREF_CUE_RE = /\b(always|never|don'?t ever|from now on|remember that|too cluttered|i prefer|i hate|stop doing|quality bar|in english|in hebrew|keep it in|only up to|stop at \$|budget is|max \$)\b/i;
const TRIVIAL_SHELL_RE = /^\s*(ls|grep|rg|which|type|command|test|\[|cat|head|tail|stat|pwd|echo|find)\b/;
const NOISY_EPHEMERAL_SHELL_RE = /(?:^\s*(?:cd\s+\S+\s*&&\s*)?(?:python3?|node)\s*(?:<<|-c\b)|^\s*curl\b[^\n]*(?:localhost|127\.0\.0\.1))/i;
const WORKFLOW_FAMILIES: { label: string; re: RegExp }[] = [
  { label: 'gradlew', re: /\b(?:\.\/)?gradlew\b/ },
  { label: 'apksigner', re: /\bapksigner\b/ },
  { label: 'expo', re: /\b(?:npx\s+)?expo\b/ },
  { label: 'docker compose', re: /\bdocker\s+compose\b/ },
  { label: 'docker build', re: /\bdocker\s+build\b/ },
  { label: 'npm run', re: /\bnpm\s+run\b/ },
  { label: 'pytest', re: /\bpytest\b/ },
  { label: 'cargo', re: /\bcargo\b/ },
  { label: 'git push', re: /\bgit\s+push\b/ },
  { label: 'rsync', re: /\brsync\b/ },
];

function exitFailed(step: StepLike): boolean {
  if (step.status === 'failed' || Boolean(step.error)) return true;
  const out = typeof step.output === 'string' ? step.output : '';
  return /^exit [1-9]\d*\b/m.test(out);
}

function cleanLine(text: string, maxLen: number): string {
  return text.replace(/^[-*•\d.)\s]+/, '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

/** Decide whether a completed run warrants extracting lessons, user taste, or tool opportunities. */
export function shouldDistillRun(opts: { userRequest: string; steps: StepLike[]; helper?: boolean }): boolean {
  if (opts.helper) return false;
  const modelTurns = opts.steps.filter((s) => s.kind === 'model' && s.status === 'completed').length;
  const toolSteps = opts.steps.filter((s) => s.kind === 'tool');
  const hasFailure = opts.steps.some((s) => {
    if (s.kind === 'tool') return exitFailed(s);
    if (s.kind === 'contract' && s.name === 'critic') {
      return typeof s.output === 'string' && /\bREVISE\b/.test(s.output);
    }
    return false;
  });
  const hasPreferenceCue = PREF_CUE_RE.test(opts.userRequest || '');
  return modelTurns >= 6 || toolSteps.length >= 4 || hasFailure || hasPreferenceCue;
}

/** Deterministically extract lessons from Critic blockers, recovered shell errors, and repeated workflows. */
export function extractDeterministicLessons(steps: StepLike[]): DistillCandidate {
  const lessons: string[] = [];

  for (const s of steps) {
    if (lessons.length >= 2) break;
    if (s.kind === 'contract' && s.name === 'critic' && typeof s.output === 'string' && s.output.startsWith('REVISE')) {
      const body = s.output.replace(/^REVISE(?:\s*[·:-]\s*)?/, '').split('·')[0] || '';
      const cleaned = cleanLine(body, 160);
      if (cleaned) lessons.push(cleaned);
    }
  }

  const shellSteps = steps.filter((s) => s.kind === 'tool' && s.name === 'shell');
  for (let i = 0; i < shellSteps.length && lessons.length < 2; i++) {
    const failed = shellSteps[i]!;
    if (!exitFailed(failed)) continue;
    const cmd = String((failed.input as { command?: unknown } | null)?.command ?? '').replace(/\s+/g, ' ').trim();
    if (!cmd || TRIVIAL_SHELL_RE.test(cmd) || NOISY_EPHEMERAL_SHELL_RE.test(cmd)) continue;
    const laterSucceeded = shellSteps.slice(i + 1).some((s) => s.status === 'completed' && !exitFailed(s));
    if (!laterSucceeded) continue;
    const outText = String(failed.error || failed.output || '');
    const errLine = outText
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !/^exit \d+$/i.test(l) && /(?:error|failed|exception|denied|not found|cannot|unable)/i.test(l))
      || outText.split('\n').map((l) => l.trim()).find((l) => l && !/^exit \d+$/i.test(l))
      || 'non-zero exit';
    const lesson = cleanLine(`Avoid shell error on \`${cmd.slice(0, 60)}\`: ${errLine.slice(0, 80)}`, 160);
    if (lesson && !lessons.includes(lesson)) lessons.push(lesson);
  }

  let toolOpportunity: string | null = null;
  const usedCreateTool = steps.some((s) => s.kind === 'tool' && s.name === 'create_tool' && s.status === 'completed');
  if (shellSteps.length >= 5 && !usedCreateTool) {
    const familyCounts = new Map<string, number>();
    for (const s of shellSteps) {
      const cmd = String((s.input as { command?: unknown } | null)?.command ?? '');
      for (const fam of WORKFLOW_FAMILIES) {
        if (fam.re.test(cmd)) familyCounts.set(fam.label, (familyCounts.get(fam.label) ?? 0) + 1);
      }
    }
    const families = [...familyCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([label]) => label);
    const nonTrivialCount = shellSteps.filter((s) => {
      const cmd = String((s.input as { command?: unknown } | null)?.command ?? '');
      return cmd && !TRIVIAL_SHELL_RE.test(cmd);
    }).length;
    if (families.length >= 2 || (families.length >= 1 && nonTrivialCount >= 5) || nonTrivialCount >= 6) {
      const hint = families.length ? ` (${families.slice(0, 3).join(', ')})` : '';
      toolOpportunity = cleanLine(
        `Repeated multi-step shell workflow (${shellSteps.length} commands${hint}) — save a reusable script via create_tool`,
        160,
      );
    }
  }

  return { lessons: lessons.slice(0, 2), taste: [], toolOpportunity, source: 'deterministic' };
}

const PLACEHOLDER_RE = /^(?:none|null|n\/?a|nothing|none needed|no (?:new )?(?:lessons?|taste|tool opportunity))\.?$/i;

function extractStringItem(raw: unknown, maxLen: number): string {
  if (typeof raw === 'string') {
    const cleaned = cleanLine(raw, maxLen);
    if (!cleaned || cleaned.includes('[object Object]') || PLACEHOLDER_RE.test(cleaned)) return '';
    return cleaned;
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as { text?: unknown; lesson?: unknown; rule?: unknown; summary?: unknown; message?: unknown; description?: unknown };
    const picked = obj.text ?? obj.lesson ?? obj.rule ?? obj.summary ?? obj.message ?? obj.description;
    if (typeof picked === 'string') return extractStringItem(picked, maxLen);
  }
  return '';
}

/** Parse strict JSON distillation output; returns null if malformed. */
export function parseDistillJson(raw: string): Omit<DistillCandidate, 'source'> | null {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as {
      lessons?: unknown;
      taste?: unknown;
      toolOpportunity?: unknown;
    };
    const lessons = Array.isArray(parsed.lessons)
      ? parsed.lessons.map((x) => extractStringItem(x, 160)).filter(Boolean).slice(0, 2)
      : [];
    const taste = Array.isArray(parsed.taste)
      ? parsed.taste.map((x) => extractStringItem(x, 140)).filter(Boolean).slice(0, 1)
      : [];
    const rawOpp = extractStringItem(parsed.toolOpportunity, 160);
    return {
      lessons,
      taste,
      toolOpportunity: rawOpp || null,
    };
  } catch {
    return null;
  }
}

function buildDistillDigest(opts: {
  userRequest: string;
  steps: StepRow[];
  finalReply: string;
  existingLessons: string;
  existingTaste: string;
}): string {
  const doneTools = opts.steps
    .filter((s) => s.kind === 'tool' || (s.kind === 'contract' && s.name === 'critic'))
    .slice(-10)
    .map((s) => {
      if (s.kind === 'contract') return `- [CRITIC] ${String(s.output ?? '').slice(0, 180)}`;
      const inputStr = s.name === 'shell'
        ? String((s.input as { command?: unknown } | null)?.command ?? '').slice(0, 100)
        : JSON.stringify(s.input ?? {}).slice(0, 80);
      const outStr = String(s.error || s.output || '').replace(/\s+/g, ' ').slice(-120);
      return `- ${s.name}(${inputStr}) [${s.status}] => ${outStr}`;
    });
  return [
    `USER REQUEST:\n${opts.userRequest.slice(0, 400)}`,
    doneTools.length ? `TRACE SUMMARY:\n${doneTools.join('\n')}` : '',
    `FINAL REPLY:\n${opts.finalReply.slice(0, 500)}`,
    opts.existingLessons ? `EXISTING LESSONS:\n${opts.existingLessons.slice(0, 600)}` : '',
    opts.existingTaste ? `EXISTING TASTE:\n${opts.existingTaste.slice(0, 400)}` : '',
  ].filter(Boolean).join('\n\n').slice(0, 2600);
}

/** Use the separate fast router model to distill durable lessons, explicit user taste, and tool ideas. Fails open. */
export async function distillRunWithFastModel(opts: {
  userRequest: string;
  steps: StepRow[];
  finalReply: string;
  existingLessons: string;
  existingTaste: string;
  provider: ModelProvider;
  modelApiName: string;
  signal?: AbortSignal;
}): Promise<DistillCandidate | null> {
  const digest = buildDistillDigest(opts);
  const timeout = opts.signal
    ? AbortSignal.any([opts.signal, AbortSignal.timeout(15_000)])
    : AbortSignal.timeout(15_000);
  try {
    let text = '';
    for await (const ev of opts.provider.complete({
      model: opts.modelApiName,
      signal: timeout,
      noThink: true,
      keepAlive: '45s',
      numCtx: 8192,
      maxTokens: 320,
      messages: [
        {
          role: 'system',
          content: 'You extract durable post-run learnings for an AI engineering assistant. Respond ONLY with valid JSON: {"lessons":[],"taste":[],"toolOpportunity":null}. Extract ONLY: (1) "lessons": at most 2 concrete bugs/pitfalls/fixes that actually happened in this run, (2) "taste": at most 1 durable quality standard or preference explicitly stated by the user, (3) "toolOpportunity": a short note only if the run repeated a multi-step command sequence worth saving as a tool. Do NOT duplicate anything already in EXISTING LESSONS or EXISTING TASTE.',
        },
        { role: 'user', content: digest },
      ],
    })) {
      if (ev.type === 'token') text += ev.text;
    }
    const parsed = parseDistillJson(text);
    if (!parsed) return null;
    return { ...parsed, source: 'fast-model' };
  } catch {
    return null;
  }
}

function normTokens(text: string): Set<string> {
  const clean = text
    .toLowerCase()
    .replace(/^\s*[-*•]?\s*(?:\[\d{4}-\d{2}-\d{2}\]\s*)?/, '')
    .replace(/[^a-z0-9\u0590-\u05ff]+/g, ' ')
    .trim();
  return new Set(clean.split(/\s+/).filter((t) => t.length >= 2));
}

function normText(text: string): string {
  return text
    .toLowerCase()
    .replace(/^\s*[-*•]?\s*(?:\[\d{4}-\d{2}-\d{2}\]\s*)?/, '')
    .replace(/[^a-z0-9\u0590-\u05ff]+/g, ' ')
    .trim();
}

function isNearDuplicate(a: string, b: string): boolean {
  const na = normText(a);
  const nb = normText(b);
  if (!na || !nb) return true;
  if (na === nb || na.includes(nb) || nb.includes(na)) return true;
  const ta = normTokens(a);
  const tb = normTokens(b);
  if (!ta.size || !tb.size) return false;
  let inter = 0;
  for (const w of ta) if (tb.has(w)) inter += 1;
  const jaccard = inter / (ta.size + tb.size - inter);
  const containment = inter / Math.min(ta.size, tb.size);
  return jaccard >= 0.72 || containment >= 0.85;
}

/** Merge new bullet items into an existing capped memory block, deduplicating and trimming oldest FIFO. */
export function mergeBrainBullets(
  existing: string,
  additions: string[],
  cap: number,
  datePrefix?: string,
): { content: string; added: string[] } {
  const lines = existing
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);
  const added: string[] = [];

  for (const raw of additions) {
    const cleaned = extractStringItem(raw, Math.max(40, cap - 16));
    if (!cleaned) continue;
    if (lines.some((line) => isNearDuplicate(line, cleaned)) || added.some((item) => isNearDuplicate(item, cleaned))) {
      continue;
    }
    const formatted = datePrefix ? `- [${datePrefix}] ${cleaned}` : `- ${cleaned}`;
    lines.push(formatted.slice(0, cap));
    added.push(cleaned);
  }

  while (lines.join('\n').length > cap && lines.length > 1) {
    lines.shift();
  }
  let content = lines.join('\n').trim();
  if (content.length > cap) {
    content = content.slice(content.length - cap).trim();
  }
  return { content, added };
}

/** Run post-run lesson & taste distillation and persist updates cleanly within caps. */
export async function distillCompletedRun(opts: {
  store: {
    db: import('./db.js').Store['db'];
  };
  agentId: string;
  ownerId: string;
  dataDir?: string;
  runId: string;
  userRequest: string;
  steps: StepRow[];
  finalReply: string;
  fastProvider?: { provider: ModelProvider; modelApiName: string } | null;
  signal?: AbortSignal;
}): Promise<{ addedLessons: string[]; addedTaste: string[]; toolOpportunity: string | null }> {
  const store = opts.store as import('./db.js').Store;
  if (!shouldDistillRun({ userRequest: opts.userRequest, steps: opts.steps })) {
    return { addedLessons: [], addedTaste: [], toolOpportunity: null };
  }

  const det = extractDeterministicLessons(opts.steps);
  const existingPersonaLessons = readMemoryFile(store, opts.agentId, 'lessons');
  const existingCombinedLessons = combinedMemory(store, opts.agentId, 'lessons', {
    ownerId: opts.ownerId,
    dataDir: opts.dataDir,
  });
  const existingSharedTaste = readSharedBrainFile(store, opts.ownerId, 'taste', opts.dataDir);
  const existingCombinedTaste = combinedMemory(store, opts.agentId, 'taste', {
    ownerId: opts.ownerId,
    dataDir: opts.dataDir,
  });

  const fast = opts.fastProvider
    ? await distillRunWithFastModel({
      userRequest: opts.userRequest,
      steps: opts.steps,
      finalReply: opts.finalReply,
      existingLessons: existingCombinedLessons,
      existingTaste: existingCombinedTaste,
      provider: opts.fastProvider.provider,
      modelApiName: opts.fastProvider.modelApiName,
      signal: opts.signal,
    })
    : null;

  const lessonCandidates = [
    ...det.lessons,
    ...(fast?.lessons ?? []),
  ];
  const toolOpportunity = fast?.toolOpportunity || det.toolOpportunity || null;
  if (toolOpportunity) {
    lessonCandidates.push(`Tool idea: ${toolOpportunity}`);
  }
  const filteredLessons = lessonCandidates.filter((item) => {
    const existingSharedLines = existingCombinedLessons.split('\n').filter(Boolean);
    return !existingSharedLines.some((line) => isNearDuplicate(line, item));
  });

  const dateTag = now().slice(0, 10);
  const mergedLessons = mergeBrainBullets(existingPersonaLessons, filteredLessons, MEMORY_CAPS.lessons, dateTag);
  if (mergedLessons.added.length > 0) {
    writeMemoryFile(store, opts.agentId, 'lessons', mergedLessons.content);
  }

  const tasteCandidates = (fast?.taste ?? []).filter((item) => {
    const existingLines = existingCombinedTaste.split('\n').filter(Boolean);
    return !existingLines.some((line) => isNearDuplicate(line, item));
  });
  const mergedTaste = mergeBrainBullets(existingSharedTaste, tasteCandidates, MEMORY_CAPS.taste);
  if (mergedTaste.added.length > 0) {
    writeSharedBrainFile(store, opts.ownerId, 'taste', mergedTaste.content, opts.dataDir);
  }

  return {
    addedLessons: mergedLessons.added,
    addedTaste: mergedTaste.added,
    toolOpportunity,
  };
}
