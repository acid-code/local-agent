import type { StepRow } from './db.js';
import type { ModelProvider } from './providers.js';

export interface CriticResult {
  verdict: 'pass' | 'revise';
  score: number;
  blockers: string[];
  warnings: string[];
  source: 'deterministic' | 'fast-model' | 'combined';
  efficiencyNote?: string;
}

const COMMITTED_BIN_RE = /create mode \d+\s+[^\r\n]*?\.(?:apk|apk\.zip|apk\.gz|keystore|jks)\b/i;

/** Deterministic quality & deliverable QA checks run before finalizing a substantive reply. */
export function auditDeliverables(steps: Pick<StepRow, 'kind' | 'name' | 'status' | 'input' | 'output' | 'error'>[], reply: string): CriticResult {
  const blockers: string[] = [];
  const warnings: string[] = [];
  const doneTools = steps.filter((s) => s.kind === 'tool' && s.status === 'completed' && !s.error);
  const modelTurns = steps.filter((s) => s.kind === 'model' && s.status === 'completed').length;
  const shellSteps = doneTools.filter((s) => s.name === 'shell');

  // 1. Committed binary artifacts (APKs, zipped APKs, keystores)
  const committedBinaries = shellSteps.some((s) => {
    const cmd = String((s.input as { command?: unknown } | null)?.command ?? '');
    const out = typeof s.output === 'string' ? s.output : '';
    return /\bgit\s+commit\b/.test(cmd) && COMMITTED_BIN_RE.test(out);
  });
  if (committedBinaries) {
    blockers.push('Binary build artifacts (*.apk / *.zip / *.keystore) were committed to git. Remove them with `git rm --cached`, add them to .gitignore, and amend cleanly.');
  }

  // 2. React Native / Expo debug APK shared without bundled JS for standalone phone install
  const sharedEntries = doneTools
    .filter((s) => s.name === 'share_file')
    .map((s) => ({
      path: String((s.input as { path?: unknown; name?: unknown } | null)?.path ?? ''),
      name: String((s.input as { path?: unknown; name?: unknown } | null)?.name ?? ''),
      out: typeof s.output === 'string' ? s.output : '',
    }));
  const sharedApk = sharedEntries.filter((e) => /\.(?:apk|apk\.zip|apk\.gz)$/i.test(e.path || e.name || e.out));
  const ranDebugBuild = shellSteps.some((s) => /\bassembleDebug\b/.test(String((s.input as { command?: unknown } | null)?.command ?? '')));
  const ranBundledBuild = shellSteps.some((s) => {
    const cmd = String((s.input as { command?: unknown } | null)?.command ?? '');
    const out = typeof s.output === 'string' ? s.output : '';
    const ok = !/^exit [1-9]\d*\b/m.test(out);
    return ok && (/\bassembleRelease\b|\bexport:embed\b|\bbundleInDebug=true\b/.test(cmd) || /-release/i.test(out));
  });
  const sharedDebugApk = sharedApk.some((e) => /-debug/i.test(`${e.path} ${e.name} ${e.out}`));
  if (sharedApk.length > 0 && (ranDebugBuild || sharedDebugApk) && !ranBundledBuild) {
    blockers.push('Shared a debug APK (assembleDebug) without a bundled JS release build — React Native/Expo debug APKs fail to load standalone on a phone without Metro. Build a signed release APK (`assembleRelease`) or embed the JS bundle first.');
  }

  // 3. Missing [file:<id>] citation when share_file succeeded
  const lastShare = sharedEntries.at(-1);
  const fileTag = lastShare?.out.match(/\[file:([a-zA-Z0-9_-]+)\]/)?.[0];
  if (fileTag && !reply.includes(fileTag)) {
    blockers.push(`You called share_file which created ${fileTag}, but your reply omitted ${fileTag}. Include ${fileTag} directly in your reply so the user gets the download card.`);
  }

  // 4. Efficiency observation for trace telemetry
  const efficiencyNote = modelTurns >= 18 || shellSteps.length >= 8
    ? `High turn count (${modelTurns} model turns, ${shellSteps.length} shell steps) — batch commands or save repeatable workflows with create_tool.`
    : undefined;

  const verdict: 'pass' | 'revise' = blockers.length > 0 ? 'revise' : 'pass';
  const score = Math.max(1, 10 - blockers.length * 3 - warnings.length);
  return { verdict, score, blockers, warnings, source: 'deterministic', efficiencyNote };
}

function buildCriticDigest(
  userRequest: string,
  steps: StepRow[],
  draftReply: string,
  taste?: string,
  lessons?: string,
  todayIso?: string,
  canWebSearch?: boolean,
): string {
  const done = steps.filter((s) => s.kind === 'tool' && s.status === 'completed');
  const edited = done
    .filter((s) => ['write_file', 'create_file', 'apply_patch', 'edit_file'].includes(s.name))
    .map((s) => String((s.input as { path?: unknown } | null)?.path ?? ''))
    .filter(Boolean);
  const shells = done
    .filter((s) => s.name === 'shell' || s.name === 'create_tool')
    .slice(-8)
    .map((s) => {
      const cmd = String((s.input as { command?: unknown; name?: unknown } | null)?.command ?? (s.input as { name?: unknown } | null)?.name ?? '').slice(0, 140);
      const out = typeof s.output === 'string' ? s.output : '';
      const exitMatch = out.match(/^exit \d+/m)?.[0] ?? 'ok';
      return `- ${cmd} => ${exitMatch} | tail: ${out.slice(-160).replace(/\s+/g, ' ')}`;
    });
  const webLookups = done
    .filter((s) => s.name === 'web_search' || s.name === 'web_fetch' || s.name === 'browse')
    .slice(-8)
    .map((s) => {
      const inp = s.input as { query?: unknown; url?: unknown } | null;
      const target = String(inp?.query ?? inp?.url ?? '').slice(0, 120);
      return `- ${s.name}(${target})`;
    });
  const shared = done
    .filter((s) => s.name === 'share_file')
    .map((s) => String(s.output ?? '').slice(0, 120));
  return [
    `CURRENT DATE: ${todayIso || new Date().toISOString().slice(0, 10)}`,
    `USER REQUEST:\n${userRequest.slice(0, 400)}`,
    taste?.trim() ? `USER QUALITY STANDARDS (TASTE):\n${taste.trim().slice(0, 700)}` : '',
    lessons?.trim() ? `KNOWN PITFALLS (LESSONS):\n${lessons.trim().slice(0, 700)}` : '',
    edited.length ? `EDITED FILES:\n${[...new Set(edited)].slice(0, 12).join(', ')}` : '',
    shells.length ? `RECENT COMMANDS:\n${shells.join('\n')}` : '',
    canWebSearch !== false || webLookups.length > 0
      ? `WEB LOOKUPS:\n${webLookups.length ? webLookups.join('\n') : 'none (no online search or fetch was performed)'}`
      : '',
    shared.length ? `SHARED FILES:\n${shared.join('\n')}` : '',
    `DRAFT REPLY:\n${draftReply.slice(0, 900)}`,
  ].filter(Boolean).join('\n\n').slice(0, 3400);
}

/** Parse strict JSON verdict from fast critic output; returns null if malformed. */
export function parseFastCriticJson(raw: string): Omit<CriticResult, 'source' | 'efficiencyNote'> | null {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as { verdict?: unknown; score?: unknown; blockers?: unknown; warnings?: unknown };
    const blockers = Array.isArray(parsed.blockers) ? parsed.blockers.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 4) : [];
    const warnings = Array.isArray(parsed.warnings) ? parsed.warnings.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 4) : [];
    const verdict = parsed.verdict === 'revise' && blockers.length > 0 ? 'revise' : 'pass';
    const rawScore = Number(parsed.score);
    const score = Number.isFinite(rawScore) ? Math.min(10, Math.max(1, Math.round(rawScore))) : (verdict === 'revise' ? 4 : 8);
    return { verdict, score, blockers, warnings };
  } catch {
    return null;
  }
}

/** Optional adversarial fast-model QA check (runs on separate fast model so llama-server KV cache is untouched). Fails open. */
export async function runFastCritic(opts: {
  userRequest: string;
  steps: StepRow[];
  draftReply: string;
  taste?: string;
  lessons?: string;
  todayIso?: string;
  canWebSearch?: boolean;
  provider: ModelProvider;
  modelApiName: string;
  signal?: AbortSignal;
}): Promise<CriticResult> {
  const digest = buildCriticDigest(opts.userRequest, opts.steps, opts.draftReply, opts.taste, opts.lessons, opts.todayIso, opts.canWebSearch);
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
          content: 'You are a strict QA reviewer checking an AI engineer run before it reaches the user. Respond ONLY with valid JSON: {"verdict":"pass"|"revise","score":1-10,"blockers":[],"warnings":[]}. Only return verdict="revise" with concrete blockers for real functional failures, untested broken builds/commands, missing user requirements, violations of explicit USER QUALITY STANDARDS (TASTE) or KNOWN PITFALLS (LESSONS), or unverified claims. When WEB LOOKUPS is "none" and the draft asserts specific current/external facts from memory (API endpoints/parameters, library or model versions, prices/fees, platform limits, recent events, or external URLs not backed by tool output), return verdict="revise" with a concrete blocker naming the claim to verify via web_search. Never nitpick formatting, prose style, or minor extras.',
        },
        { role: 'user', content: digest },
      ],
    })) {
      if (ev.type === 'token') text += ev.text;
    }
    const parsed = parseFastCriticJson(text);
    if (!parsed) return { verdict: 'pass', score: 8, blockers: [], warnings: [], source: 'fast-model' };
    return { ...parsed, source: 'fast-model' };
  } catch {
    return { verdict: 'pass', score: 8, blockers: [], warnings: [], source: 'fast-model' };
  }
}
