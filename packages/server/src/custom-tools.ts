import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { assessCommand } from '@local-agent/shared';
import type { Tool, ToolContext } from './tools.js';
import { clipToolOutput } from './tools.js';
import { workbenchEnabled } from './workbench.js';
import { now } from './util.js';

export type CustomToolRuntime = 'bash' | 'node' | 'python3';

export interface CustomToolManifest {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  runtime: CustomToolRuntime;
  entrypoint: string;
  timeoutSec: number;
  verified: boolean;
  lastTestOutput?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

const VALID_NAME = /^[a-z][a-z0-9_]{2,39}$/;
const MAX_CODE_CHARS = 32_000;
const MAX_REGISTERED_TOOLS = 12;

export const RESERVED_TOOL_NAMES = new Set([
  'read_file', 'write_file', 'create_file', 'edit_file', 'apply_patch', 'str_replace',
  'list_dir', 'grep', 'glob', 'shell', 'run_command', 'terminal', 'git',
  'web_search', 'web_fetch', 'browse', 'vpn',
  'request_secret', 'read_output', 'run_skill_script', 'run_tool_script', 'kb_search', 'load_skill',
  'set_focus', 'repo_sync', 'repo_memory', 'repo_search', 'find_context', 'share_file',
  'generate_image', 'fetch_image', 'make_slides', 'read_slides', 'slide_draft',
  'tasks', 'plan', 'enter_plan_mode', 'exit_plan_mode', 'manage_timer', 'manage_routine', 'manage_trigger',
  'spawn_agent', 'helpers', 'consult_agent', 'memory_file', 'search_chats', 'propose_skill',
  'create_project', 'vercel', 'turbo_inspect', 'read_image_text', 'understand_image',
  'docker_ps', 'docker_inspect', 'docker_run', 'docker_rm', 'request_folder', 'handoff_cli',
  'time_now', 'think', 'recall', 'remember', 'find_tools', 'create_tool',
]);

const RUNTIME_EXT: Record<CustomToolRuntime, string> = {
  bash: 'run.sh',
  node: 'run.mjs',
  python3: 'run.py',
};

export function customToolsDir(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'workspaces', '.custom-tools');
}

function validateCustomName(raw: string): string {
  const name = raw.trim();
  if (!VALID_NAME.test(name)) {
    throw new Error('Tool name must be 3-40 lowercase letters, digits, or underscores starting with a letter (e.g. build_bus_apk).');
  }
  if (RESERVED_TOOL_NAMES.has(name)) {
    throw new Error(`Tool name "${name}" conflicts with a built-in tool. Choose a distinct name.`);
  }
  return name;
}

function validateCustomCode(code: string): string {
  if (!code || !code.trim()) throw new Error('Tool code cannot be empty.');
  if (code.length > MAX_CODE_CHARS) {
    throw new Error(`Tool code is too large (${code.length} chars; max ${MAX_CODE_CHARS}).`);
  }
  if (assessCommand(code) === 'blocked') {
    throw new Error('Tool code contains a blocked destructive pattern.');
  }
  if (/(?:rm\s+-[rRfF]*\s+\/(?:\s|$)|\/etc\/shadow|\/var\/run\/docker\.sock)/i.test(code)) {
    throw new Error('Tool code references a protected system path or root wipe.');
  }
  return code;
}

function normalizeSchema(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { type: 'object', properties: {}, additionalProperties: true };
  }
  const obj = raw as Record<string, unknown>;
  const props = obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties)
    ? obj.properties
    : {};
  const required = Array.isArray(obj.required) ? obj.required.map(String) : undefined;
  return {
    type: 'object',
    properties: props,
    ...(required?.length ? { required } : {}),
    additionalProperties: obj.additionalProperties !== undefined ? obj.additionalProperties : true,
  };
}

function readManifest(toolDir: string): CustomToolManifest | null {
  try {
    const raw = fs.readFileSync(path.join(toolDir, 'manifest.json'), 'utf8');
    const parsed = JSON.parse(raw) as CustomToolManifest;
    if (!parsed || typeof parsed.name !== 'string' || typeof parsed.entrypoint !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

function listAllManifests(dataDir: string): { manifest: CustomToolManifest; dir: string }[] {
  const root = customToolsDir(dataDir);
  if (!fs.existsSync(root)) return [];
  const entries = fs.readdirSync(root, { withFileTypes: true });
  const out: { manifest: CustomToolManifest; dir: string }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    const manifest = readManifest(dir);
    if (manifest) out.push({ manifest, dir });
  }
  return out.sort((a, b) => a.manifest.name.localeCompare(b.manifest.name));
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function runLocal(runtime: CustomToolRuntime, scriptPath: string, cwd: string, env: Record<string, string>, timeoutMs: number, onOutput?: (chunk: string) => void): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(runtime, [scriptPath], {
      cwd,
      env: { ...process.env, ...env },
      timeout: timeoutMs,
    });
    let output = '';
    const take = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      if (output.length < 64_000) output += text;
      onOutput?.(text);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', (err) => resolve({ code: 1, output: err.message }));
    child.on('close', (code) => resolve({ code: code ?? 1, output: output.slice(0, 64_000) }));
  });
}

/** Execute a saved custom tool inside la-workbench (when enabled/available) or locally in tests/host mode. */
export async function executeCustomTool(
  manifest: CustomToolManifest,
  toolDir: string,
  args: Record<string, unknown>,
  ctx: Pick<ToolContext, 'workspace' | 'sandbox' | 'docker' | 'workbench' | 'roots' | 'onOutput' | 'computer' | 'runId' | 'agent'>,
): Promise<{ code: number; output: string }> {
  const argsJson = JSON.stringify(args ?? {});
  const timeoutMs = Math.min(600_000, Math.max(10_000, Math.round((manifest.timeoutSec || 120) * 1000)));
  const primaryRoot = ctx.roots?.find((r) => r.primary && !r.path.includes('library'))?.path
    ?? ctx.roots?.find((r) => r.write && !r.path.includes('library'))?.path
    ?? ctx.workspace;
  const runCwd = fs.existsSync(primaryRoot) ? primaryRoot : ctx.workspace;

  if (ctx.sandbox !== 'host' && ctx.docker?.available?.() && ctx.workbench && workbenchEnabled()) {
    const containerScript = `/workspaces/.custom-tools/${manifest.name}/${manifest.entrypoint}`;
    const containerProj = ctx.workbench.containerPath(runCwd) ?? '/workspaces';
    const cmd = `export LA_TOOL_ARGS=${shellQuote(argsJson)} LA_PROJECT_DIR=${shellQuote(containerProj)}; ${manifest.runtime} ${shellQuote(containerScript)}`;
    const shellId = ctx.computer?.startShell({ runId: ctx.runId ?? null, persona: ctx.agent?.name || 'Agent', command: `custom:${manifest.name}` });
    try {
      const res = await ctx.workbench.run(cmd, runCwd, timeoutMs, {
        onOutput: (chunk) => {
          ctx.onOutput?.(chunk);
          if (shellId) ctx.computer?.appendShellOutput(shellId, chunk);
        },
      });
      if (res) {
        if (shellId) ctx.computer?.finishShell(shellId, res);
        return res;
      }
      if (shellId) ctx.computer?.finishShell(shellId, { output: '', code: 1 });
    } catch (err) {
      if (shellId) ctx.computer?.finishShell(shellId, { output: (err as Error).message, code: 1 });
    }
  }

  const scriptPath = path.join(toolDir, manifest.entrypoint);
  return runLocal(manifest.runtime, scriptPath, runCwd, {
    LA_TOOL_ARGS: argsJson,
    LA_PROJECT_DIR: runCwd,
  }, timeoutMs, ctx.onOutput);
}

/** First-class tool letting the agent write, smoke-test, run, list, and delete persistent custom tools. */
export function createToolTool(getDataDir: () => string): Tool {
  return {
    name: 'create_tool',
    description: 'Create, smoke-test, run, list, or delete a persistent reusable tool in /workspaces/.custom-tools/. Verified tools automatically join your native tool menu on subsequent turns/runs so repetitive multi-step workflows run in 1 call. Pass args via JSON in env var LA_TOOL_ARGS (and LA_PROJECT_DIR for the active project path).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['save', 'run', 'list', 'delete'], description: 'save (default): write + smoke-test a custom tool; run: invoke an existing custom tool immediately; list: inspect saved tools; delete: remove a tool.' },
        name: { type: 'string', description: 'Snake_case tool name (3-40 lowercase chars, e.g. build_bus_apk).' },
        description: { type: 'string', description: 'One-line description shown to the model when the tool is registered.' },
        parameters: { type: 'object', description: 'Optional JSON Schema object ({ type: "object", properties: {...}, required: [...] }).' },
        runtime: { type: 'string', enum: ['bash', 'node', 'python3'], description: 'Script interpreter (default bash).' },
        code: { type: 'string', description: 'Executable script reading JSON args from $LA_TOOL_ARGS / process.env.LA_TOOL_ARGS / os.environ["LA_TOOL_ARGS"].' },
        test_args: { type: 'object', description: 'Optional JSON args used for the mandatory smoke test on save.' },
        args: { type: 'object', description: 'Arguments passed when action="run".' },
        timeout_sec: { type: 'number', description: 'Execution timeout in seconds (10-600, default 120).' },
      },
      additionalProperties: false,
    },
    mutates: (args) => String(args.action || 'save') !== 'list',
    approval: () => null,
    async execute(args, ctx) {
      const dataDir = getDataDir();
      if (!dataDir) throw new Error('Custom tools directory is not configured.');
      const action = String(args.action || 'save').trim() as 'save' | 'run' | 'list' | 'delete';
      if (action === 'list') {
        const list = listAllManifests(dataDir);
        if (!list.length) return 'No custom tools created yet.';
        return list.map(({ manifest }) =>
          `- ${manifest.name} [${manifest.verified ? 'verified' : 'unverified'}] (${manifest.runtime}, ${manifest.timeoutSec}s): ${manifest.description}`,
        ).join('\n');
      }
      const name = validateCustomName(String(args.name || ''));
      const toolDir = path.join(customToolsDir(dataDir), name);

      if (action === 'delete') {
        if (!fs.existsSync(toolDir)) return `Custom tool "${name}" does not exist.`;
        fs.rmSync(toolDir, { recursive: true, force: true });
        return `Deleted custom tool "${name}".`;
      }

      if (action === 'run') {
        const manifest = readManifest(toolDir);
        if (!manifest) throw new Error(`Custom tool "${name}" does not exist. Save it first.`);
        const callArgs = args.args && typeof args.args === 'object' && !Array.isArray(args.args)
          ? (args.args as Record<string, unknown>)
          : {};
        const res = await executeCustomTool(manifest, toolDir, callArgs, ctx);
        return `exit ${res.code}\n${clipToolOutput(res.output)}`;
      }

      const description = String(args.description || '').trim();
      if (!description) throw new Error('Provide a concise description when saving a custom tool.');
      const runtime = (['bash', 'node', 'python3'].includes(String(args.runtime || 'bash'))
        ? String(args.runtime || 'bash')
        : 'bash') as CustomToolRuntime;
      const code = validateCustomCode(String(args.code || ''));
      const timeoutSec = typeof args.timeout_sec === 'number' && Number.isFinite(args.timeout_sec)
        ? Math.min(600, Math.max(10, Math.round(args.timeout_sec)))
        : 120;
      const entrypoint = RUNTIME_EXT[runtime];
      const existing = readManifest(toolDir);
      const stamp = now();
      const manifest: CustomToolManifest = {
        name,
        description: description.slice(0, 280),
        parameters: normalizeSchema(args.parameters),
        runtime,
        entrypoint,
        timeoutSec,
        verified: false,
        createdBy: ctx.agent?.name || 'Agent',
        createdAt: existing?.createdAt || stamp,
        updatedAt: stamp,
      };
      fs.mkdirSync(toolDir, { recursive: true });
      fs.writeFileSync(path.join(toolDir, entrypoint), code, { mode: 0o755 });
      fs.writeFileSync(path.join(toolDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

      const testArgs = args.test_args && typeof args.test_args === 'object' && !Array.isArray(args.test_args)
        ? (args.test_args as Record<string, unknown>)
        : {};
      const smoke = await executeCustomTool(manifest, toolDir, testArgs, ctx);
      manifest.verified = smoke.code === 0;
      manifest.lastTestOutput = smoke.output.slice(0, 2000);
      manifest.updatedAt = now();
      fs.writeFileSync(path.join(toolDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

      if (!manifest.verified) {
        return `Saved "${name}" (unverified — smoke test failed with exit ${smoke.code}):\n${clipToolOutput(smoke.output)}\nFix the script and re-run create_tool({ action: "save", ... }) so it passes before relying on it.`;
      }
      return `Created & verified custom tool "${name}" (${runtime}, ${timeoutSec}s timeout). It is now registered automatically for future turns/runs, or run immediately via create_tool({ action: "run", name: "${name}", args: {...} }). Smoke test output:\n${clipToolOutput(smoke.output)}`;
    },
  };
}

/** Load all verified custom tools as first-class native Tools (capped so the model menu stays compact). */
export function loadCustomTools(dataDir: string): Tool[] {
  if (!dataDir) return [];
  return listAllManifests(dataDir)
    .filter(({ manifest }) => manifest.verified && !RESERVED_TOOL_NAMES.has(manifest.name) && VALID_NAME.test(manifest.name))
    .slice(0, MAX_REGISTERED_TOOLS)
    .map(({ manifest, dir }) => ({
      name: manifest.name,
      description: `${manifest.description} [custom ${manifest.runtime} tool]`,
      parameters: normalizeSchema(manifest.parameters),
      mutates: () => true,
      approval: () => null,
      async execute(args, ctx) {
        const res = await executeCustomTool(manifest, dir, args, ctx);
        return `exit ${res.code}\n${clipToolOutput(res.output)}`;
      },
    }));
}
