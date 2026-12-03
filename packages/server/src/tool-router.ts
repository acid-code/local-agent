import type { ChatMessage } from '@local-agent/shared';
import type { ModelProvider } from './providers.js';
import type { Tool } from './tools.js';
import type { SkillHit } from './toolsearch.js';

export interface RouterPick {
  tools: string[];
  skills: string[];
  hint: string;
}

const FENCE_RE = /^```(?:json)?\s*([\s\S]*?)```$/i;

function firstSentence(text: string, maxLen = 100): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  const dot = clean.search(/[.!?](?:\s|$)/);
  const head = dot > 0 && dot <= maxLen ? clean.slice(0, dot + 1) : clean;
  return head.length > maxLen ? `${head.slice(0, maxLen - 1)}…` : head;
}

export function parseRouterJson(
  raw: string,
  discoverableNames: Set<string>,
  skillSlugs: Set<string>,
): RouterPick {
  const empty: RouterPick = { tools: [], skills: [], hint: '' };
  if (!raw || typeof raw !== 'string') return empty;
  let body = raw.trim();
  const fenced = FENCE_RE.exec(body);
  if (fenced) body = fenced[1]!.trim();
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.slice(start, end + 1));
  } catch {
    return empty;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
  const obj = parsed as { tools?: unknown; skills?: unknown; hint?: unknown };

  const tools: string[] = [];
  if (Array.isArray(obj.tools)) {
    for (const item of obj.tools) {
      if (typeof item === 'string' && discoverableNames.has(item) && !tools.includes(item)) {
        tools.push(item);
        if (tools.length >= 4) break;
      }
    }
  }

  const skills: string[] = [];
  if (Array.isArray(obj.skills)) {
    for (const item of obj.skills) {
      if (typeof item === 'string' && skillSlugs.has(item) && !skills.includes(item)) {
        skills.push(item);
        if (skills.length >= 2) break;
      }
    }
  }

  const rawHint = typeof obj.hint === 'string' ? obj.hint.replace(/\s+/g, ' ').trim() : '';
  const hint = rawHint.length > 220 ? `${rawHint.slice(0, 219)}…` : rawHint;

  return { tools, skills, hint };
}

export function buildRouterPrompt(input: {
  request: string;
  workspaces: string[];
  discoverable: Tool[];
  skills: SkillHit[];
}): ChatMessage[] {
  const system = [
    'You are a fast tool & skill router. Given a user request, attached workspaces, discoverable tools, and skills (in any language, English or Hebrew), return STRICT JSON only:',
    '{"tools":[],"skills":[],"hint":""}',
    'Rules:',
    '- Pick ONLY tools/skills needed for this request (tools max 4, skills max 2). Leave empty if basic file/shell/git tools are enough.',
    '- NEVER invent tool names or skill slugs not listed below.',
    '- When a built-in native tool directly solves the task (e.g. repo_memory, repo_search, make_slides, browse, vercel), add a concise 1-sentence hint telling the main model to call that native tool directly instead of scripting in shell.',
  ].join('\n');

  const toolLines = input.discoverable
    .slice(0, 40)
    .map((t) => `- ${t.name}: ${firstSentence(t.description, 100)}`)
    .join('\n');
  const skillLines = input.skills
    .slice(0, 40)
    .map((s) => `- ${s.slug}: ${firstSentence(s.description, 90)}`)
    .join('\n');

  const user = [
    `Request: ${input.request.trim().slice(0, 800)}`,
    `Attached workspaces: ${input.workspaces.length ? input.workspaces.join(', ') : '(none)'}`,
    `Discoverable tools:\n${toolLines || '(none)'}`,
    `Available skills:\n${skillLines || '(none)'}`,
  ].join('\n\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

export async function routeToolsWithFastModel(input: {
  provider: ModelProvider;
  modelApiName: string;
  request: string;
  workspaces: string[];
  discoverable: Tool[];
  skills: SkillHit[];
  timeoutMs?: number;
}): Promise<RouterPick | null> {
  if (!input.request.trim() || (!input.discoverable.length && !input.skills.length)) return null;
  const discoverableNames = new Set(input.discoverable.map((t) => t.name));
  const skillSlugs = new Set(input.skills.map((s) => s.slug));
  const timeoutMs = input.timeoutMs ?? Number(process.env.LA_TOOL_ROUTER_TIMEOUT_MS || 2500);
  try {
    let text = '';
    for await (const event of input.provider.complete({
      model: input.modelApiName,
      messages: buildRouterPrompt({
        request: input.request,
        workspaces: input.workspaces,
        discoverable: input.discoverable,
        skills: input.skills,
      }),
      think: false,
      noThink: true,
      keepAlive: '45s',
      numCtx: 4096,
      maxTokens: 180,
      signal: AbortSignal.timeout(timeoutMs),
    })) {
      if (event.type === 'token') text += event.text;
    }
    return parseRouterJson(text, discoverableNames, skillSlugs);
  } catch {
    return null;
  }
}
