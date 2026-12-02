import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChatMessage } from '@local-agent/shared';
import { riskOf } from '@local-agent/shared';
import { buildApp } from '../src/app.js';
import type { ModelProvider } from '../src/providers.js';
import { GiB, MemoryBudget, type MemoryProbe } from '../src/memory.js';
import {
  WORKBENCH_CACHE_VOLUMES,
  WORKBENCH_MEMORY_BYTES,
  WORKBENCH_NAME,
  WORKBENCH_PIDS_LIMIT,
  Workbench,
  workbenchEnabled,
  wrapCommand,
} from '../src/workbench.js';
import { DockerCtl, StreamDemuxer } from '../src/docker.js';
import { Store } from '../src/db.js';
import { toolsFor, type ToolContext } from '../src/tools.js';
import { Vault } from '../src/vault.js';

function fakeDocker() {
  const execCalls: { name: string; cmd: string[]; cwd: string; timeoutMs: number; env?: Record<string, string> }[] = [];
  const startedSpecs: any[] = [];
  let running = false;
  let exists = false;
  const docker = {
    available: () => true,
    containerState: vi.fn(async () => (exists ? { id: 'wb-1', state: running ? 'running' : 'exited' } : null)),
    hasImage: vi.fn(async () => true),
    pull: vi.fn(async () => undefined),
    start: vi.fn(async () => { running = true; }),
    startDetached: vi.fn(async (spec: any) => { startedSpecs.push(spec); exists = true; running = true; return 'wb-1'; }),
    stop: vi.fn(async () => { running = false; }),
    exec: vi.fn(async (name: string, cmd: string[], cwd: string, timeoutMs = 60_000, opts?: { env?: Record<string, string> }) => {
      execCalls.push({ name, cmd, cwd, timeoutMs, env: opts?.env });
      if (cmd[2]?.includes('printf "node=')) {
        return { output: 'node=v22.13.0\npython=Python 3.12.7\nuv=uv 0.5.11\n', code: 0 };
      }
      return { output: `ran in ${cwd}`, code: 0 };
    }),
    stats: vi.fn(async () => ({ memoryBytes: 1.5 * GiB, memoryLimitBytes: WORKBENCH_MEMORY_BYTES, cpuPercent: 12.5 })),
  } as unknown as DockerCtl;
  return { docker, execCalls, startedSpecs, isRunning: () => running };
}

function fakeBudget(opts: { availableGiB: number; budgetGiB?: number; gttUsedGiB?: number; gttTotalGiB?: number; externalResident?: number }) {
  const loaded: { name: string; sizeBytes: number }[] = [];
  const probe: MemoryProbe = {
    serverRss: () => 0.5 * GiB,
    systemAvailable: () => opts.availableGiB * GiB,
    loaded: async () => [...loaded],
    show: async () => null,
    unload: async (name) => {
      const idx = loaded.findIndex((m) => m.name === name);
      if (idx >= 0) loaded.splice(idx, 1);
    },
    gtt: opts.gttTotalGiB ? () => ({ usedBytes: (opts.gttUsedGiB ?? 0) * GiB, totalBytes: opts.gttTotalGiB! * GiB }) : undefined,
    externalResident: () => opts.externalResident ?? 0,
  };
  const cfg = () => ({ budgetBytes: (opts.budgetGiB ?? 32) * GiB, systemReserveBytes: 2 * GiB, parallelSlots: 1 });
  return { budget: new MemoryBudget(probe, cfg), loaded };
}

describe('shared workbench', () => {
  it('runs commands via docker exec in /workspaces/<project> with named cache volumes and 6 GB lease', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'la-wb-'));
    const projectDir = path.join(tmp, 'coder', 'app');
    fs.mkdirSync(projectDir, { recursive: true });
    const { docker, execCalls, startedSpecs } = fakeDocker();
    const { budget } = fakeBudget({ availableGiB: 20, budgetGiB: 32 });
    const wb = new Workbench(docker, tmp, () => budget);

    const res = await wb.run('npm test', projectDir, 123_000);
    expect(res).toEqual({ output: 'ran in /workspaces/coder/app', code: 0 });
    expect(wb.hasLease()).toBe(true);
    expect(startedSpecs).toHaveLength(1);
    expect(startedSpecs[0].name).toBe(WORKBENCH_NAME);
    expect(startedSpecs[0].HostConfig.Memory).toBe(WORKBENCH_MEMORY_BYTES);
    expect(startedSpecs[0].HostConfig.PidsLimit).toBe(WORKBENCH_PIDS_LIMIT);
    expect(startedSpecs[0].HostConfig.Init).toBe(true);
    for (const vol of WORKBENCH_CACHE_VOLUMES) {
      expect(startedSpecs[0].HostConfig.Binds).toContain(vol);
    }
    const userExec = execCalls.find((c) => c.cmd[2]?.includes('npm test'));
    expect(userExec?.cwd).toBe('/workspaces/coder/app');
    expect(userExec?.timeoutMs).toBe(123_000);

    const st = await wb.status();
    expect(st.state).toBe('idle');
    expect(st.cpuPercent).toBe(12.5);
    expect(st.tools).toEqual({ node: '22.13.0', python: '3.12.7', uv: '0.5.11' });

    await wb.stop();
    expect(wb.hasLease()).toBe(false);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('returns null for paths outside data/workspaces so caller falls back to ephemeral', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'la-wb-out-'));
    const { docker } = fakeDocker();
    const wb = new Workbench(docker, tmp, () => null);
    expect(wb.containerPath('/etc')).toBeNull();
    expect(await wb.run('ls', '/etc')).toBeNull();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('refuses to start when memory is short and releases nothing leaked', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'la-wb-oom-'));
    const { docker, startedSpecs } = fakeDocker();
    const { budget } = fakeBudget({ availableGiB: 2.5, budgetGiB: 32 }); // 2.5 GiB available - 2 GiB reserve = 0.5 GiB < 1 GiB lease
    const wb = new Workbench(docker, tmp, () => budget);
    await expect(wb.run('echo hi', tmp)).rejects.toThrow(/not enough free memory/i);
    expect(startedSpecs).toHaveLength(0);
    expect(wb.hasLease()).toBe(false);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('wrapCommand auto-creates .venv with uv python 3.12 when pyproject.toml or requirements.txt exists', () => {
    const wrapped = wrapCommand('pytest');
    expect(wrapped).toContain('pyproject.toml');
    expect(wrapped).toContain('requirements.txt');
    expect(wrapped).toContain('uv venv --python 3.12 .venv');
    expect(wrapped).toContain('.venv/bin/activate');
    expect(wrapped).toContain('pytest');
  });

  it('respects LA_SHELL=ephemeral rollback switch', () => {
    expect(workbenchEnabled({ LA_SHELL: 'ephemeral' })).toBe(false);
    expect(workbenchEnabled({ LA_SHELL: 'EPHEMERAL' })).toBe(false);
    expect(workbenchEnabled({ LA_SHELL: 'workbench' })).toBe(true);
    expect(workbenchEnabled({})).toBe(true);
  });

  it('gates apt install as high risk with "affects all personas" text and does not flag JS => arrows as redirects', () => {
    const r1 = riskOf('shell', { command: 'apt install -y jq' }, null);
    expect(r1.tier).toBe('high');
    expect(r1.why).toContain('affects all personas');
    const r2 = riskOf('shell', { command: 'apt-get install ripgrep' }, null);
    expect(r2.tier).toBe('high');
    expect(r2.why).toContain('affects all personas');
    const r3 = riskOf('shell', { command: "node -e \"https.get('https://example.com', res => console.log(res.statusCode))\"" }, null);
    expect(r3.tier).toBe('low');
  });

  it('runs sandboxed projects under workspaces/projects in workbench and refuses host paths outside workspaces', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'la-wb-ws-'));
    const repoDir = path.join(ws, 'projects', 'fb-marketplace-scraper');
    fs.mkdirSync(repoDir, { recursive: true });
    const { docker, execCalls, startedSpecs } = fakeDocker();
    const wb = new Workbench(docker, ws, () => null);

    expect(await wb.run('ls', '/home/acid/projects/secret')).toBeNull();
    const res = await wb.run('npm ping', repoDir);
    expect(res).toEqual({ output: 'ran in /workspaces/projects/fb-marketplace-scraper', code: 0 });
    expect(startedSpecs[0].HostConfig.Binds).toEqual([
      `${ws}:/workspaces`,
      'la-workbench-npm:/cache/npm',
      'la-workbench-pip:/cache/pip',
      'la-workbench-uv:/cache/uv',
      'la-workbench-tools:/opt/workbench',
    ]);
    expect(execCalls.find((c) => c.cmd[2]?.includes('npm ping'))?.cwd).toBe('/workspaces/projects/fb-marketplace-scraper');

    await wb.stop();
    fs.rmSync(ws, { recursive: true, force: true });
  });

  it('queues chat before background (FIFO within priority) and enforces max 2 resident models', async () => {
    const { budget } = fakeBudget({ availableGiB: 20, budgetGiB: 16, externalResident: 1 });
    // 1 external resident (llama-server) + 1 Ollama model = 2 resident models (at cap).
    const first = await budget.admit({ kind: 'chat', label: 'first', model: 'm1', bytes: 10 * GiB });

    const order: string[] = [];
    const bgPromise = budget.admit({ kind: 'background', label: 'bg', model: 'm2', bytes: 10 * GiB }).then((l) => { order.push('bg'); return l; });
    const chatPromise = budget.admit({ kind: 'chat', label: 'chat', model: 'm3', bytes: 10 * GiB }).then((l) => { order.push('chat'); return l; });

    // Neither m2 nor m3 can start while m1 holds memory (and cap is 2).
    await new Promise((r) => setTimeout(r, 30));
    expect(order).toEqual([]);

    // Release first: chat must run before background!
    first.release();
    const chatLease = await chatPromise;
    expect(order).toEqual(['chat']);

    chatLease.release();
    const bgLease = await bgPromise;
    expect(order).toEqual(['chat', 'bg']);
    bgLease.release();
  });

  it('recreates an existing la-workbench container when PidsLimit/Init/Memory drift, and reuses once upgraded', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'la-wb-recreate-'));
    const projectDir = path.join(tmp, 'coder', 'app');
    fs.mkdirSync(projectDir, { recursive: true });
    let inspectConfig = { PidsLimit: 200, Init: false, Memory: 6 * GiB };
    const startedSpecs: any[] = [];
    const docker = {
      available: () => true,
      containerState: vi.fn(async () => ({ id: 'wb-old', state: 'running', status: 'Up 10m' })),
      inspect: vi.fn(async () => ({ HostConfig: inspectConfig })),
      hasImage: vi.fn(async () => true),
      pull: vi.fn(async () => undefined),
      start: vi.fn(async () => undefined),
      startDetached: vi.fn(async (spec: any) => {
        startedSpecs.push(spec);
        inspectConfig = {
          PidsLimit: spec.HostConfig.PidsLimit,
          Init: spec.HostConfig.Init,
          Memory: spec.HostConfig.Memory,
        };
        return 'wb-new';
      }),
      stop: vi.fn(async () => undefined),
      exec: vi.fn(async (_name: string, cmd: string[], cwd: string) => {
        if (cmd[2]?.includes('printf "node=')) {
          return { output: 'node=v22.13.0\npython=3.12.7\nuv=0.5.11\n', code: 0 };
        }
        return { output: `ok in ${cwd}`, code: 0 };
      }),
      stats: vi.fn(async () => null),
    } as unknown as DockerCtl;

    const wb = new Workbench(docker, tmp, () => null);
    const res = await wb.run('echo ok', projectDir);
    expect(res).toEqual({ output: 'ok in /workspaces/coder/app', code: 0 });
    expect(startedSpecs).toHaveLength(1);
    expect(startedSpecs[0].replace).toBe(true);
    expect(startedSpecs[0].HostConfig.PidsLimit).toBe(WORKBENCH_PIDS_LIMIT);
    expect(startedSpecs[0].HostConfig.Init).toBe(true);
    expect(startedSpecs[0].HostConfig.Memory).toBe(WORKBENCH_MEMORY_BYTES);

    const wb2 = new Workbench(docker, tmp, () => null);
    await wb2.run('echo ok2', projectDir);
    expect(startedSpecs).toHaveLength(1);
    await wb.stop();
    await wb2.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('DockerCtl.exec wraps commands with timeout -k 5 and maps timeout exit 124 to timeout message', async () => {
    const ctl = new DockerCtl(undefined, { DOCKER_HOST: 'tcp://127.0.0.1:2375' });
    const execCalls: any[] = [];
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValueOnce(1_000).mockReturnValueOnce(7_000);
    try {
      (ctl as any).client = {
        getContainer: () => ({
          exec: async (opts: any) => {
            execCalls.push(opts);
            return {
              start: async () => {
                const stream = new PassThrough();
                queueMicrotask(() => {
                  stream.write(Buffer.from('partial out\n'));
                  stream.end();
                });
                return stream;
              },
              inspect: async () => ({ ExitCode: 124 }),
            };
          },
        }),
      };

      const res = await ctl.exec(WORKBENCH_NAME, ['bash', '-lc', 'sleep 60'], '/workspaces', 5_000);
      expect(execCalls).toHaveLength(1);
      expect(execCalls[0].Cmd.slice(0, 2)).toEqual(['sh', '-c']);
      expect(execCalls[0].Cmd[2]).toContain('timeout -k 5');
      expect(execCalls[0].Cmd.slice(3)).toEqual(['_', '5', 'bash', '-lc', 'sleep 60']);
      expect(res.code).toBe(124);
      expect(res.output).toContain('partial out');
      expect(res.output).toContain('[timed out after 5s and was stopped]');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('StreamDemuxer handles split Docker frame headers, multi-frames, and raw streams, and exec streams live chunks', async () => {
    const frame = (type: 1 | 2, text: string) => {
      const payload = Buffer.from(text, 'utf8');
      const hdr = Buffer.alloc(8);
      hdr[0] = type;
      hdr.writeUInt32BE(payload.length, 4);
      return Buffer.concat([hdr, payload]);
    };

    const demuxer = new StreamDemuxer();
    const both = Buffer.concat([frame(1, 'hello '), frame(2, 'world')]);
    // Split across the 8-byte header (bytes 0..3, then 3..14 finishes frame 1, then frame 2).
    expect(demuxer.push(both.subarray(0, 3))).toBe('');
    expect(demuxer.push(both.subarray(3, 14))).toBe('hello ');
    expect(demuxer.push(both.subarray(14))).toBe('world');
    expect(demuxer.flush()).toBe('');

    const rawDemuxer = new StreamDemuxer();
    expect(rawDemuxer.push(Buffer.from('plain '))).toBe('plain ');
    expect(rawDemuxer.push(Buffer.from('text'))).toBe('text');
    expect(rawDemuxer.flush()).toBe('');

    const ctl = new DockerCtl(undefined, { DOCKER_HOST: 'tcp://127.0.0.1:2375' });
    const streamed: string[] = [];
    (ctl as any).client = {
      getContainer: () => ({
        exec: async () => ({
          start: async () => {
            const stream = new PassThrough();
            queueMicrotask(() => {
              stream.write(frame(1, 'step 1\n'));
              stream.write(frame(2, 'step 2\n'));
              stream.end();
            });
            return stream;
          },
          inspect: async () => ({ ExitCode: 0 }),
        }),
      }),
    };
    const res = await ctl.exec(WORKBENCH_NAME, ['echo', 'hi'], '/workspaces', 10_000, {
      onOutput: (chunk) => streamed.push(chunk),
    });
    expect(res.code).toBe(0);
    expect(streamed.join('')).toBe('step 1\nstep 2\n');
    expect(res.output).toBe('step 1\nstep 2\n');
  });

  it('forwards vault env through Workbench.run, DockerCtl.exec, and sandboxed shell (workbench + ephemeral)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'la-wb-env-'));
    const ws = path.join(tmp, 'workspaces');
    const agentWs = path.join(ws, 'coder');
    fs.mkdirSync(agentWs, { recursive: true });

    // 1. Workbench.run forwards opts.env to docker.exec
    const { docker, execCalls } = fakeDocker();
    const wb = new Workbench(docker, ws, () => null);
    await wb.run('env', agentWs, 10_000, { env: { POLYMARKET_API_KEY: 'secret-123' } });
    const envExec = execCalls.find((c) => c.cmd[2]?.includes('env'));
    expect(envExec?.env).toEqual({ POLYMARKET_API_KEY: 'secret-123' });

    // 2. DockerCtl.exec passes valid Env entries to container.exec and drops invalid keys
    const recordedExecSpecs: any[] = [];
    const ctl = new DockerCtl(undefined, { DOCKER_HOST: 'tcp://127.0.0.1:2375' });
    (ctl as any).client = {
      getContainer: () => ({
        exec: async (spec: any) => {
          recordedExecSpecs.push(spec);
          return {
            start: async () => {
              const s = new PassThrough();
              queueMicrotask(() => { s.end(); });
              return s;
            },
            inspect: async () => ({ ExitCode: 0 }),
          };
        },
      }),
    };
    await ctl.exec(WORKBENCH_NAME, ['env'], '/workspaces/coder', 10_000, {
      env: { POLYMARKET_API_KEY: 'secret-123', 'BAD-KEY': 'nope' },
    });
    expect(recordedExecSpecs[0]?.Env).toEqual(['POLYMARKET_API_KEY=secret-123']);

    // 3. shell tool passes ctx.secretEnv() into workbench.run and ephemeral docker.runCollect
    const store = new Store(':memory:');
    const agent = store.createAgent({
      name: 'Coder',
      description: '',
      systemPrompt: 'code',
      toolAllowlist: ['shell'],
      workspacePath: agentWs,
    });
    const shellTool = toolsFor(['shell']).find((t) => t.name === 'shell')!;
    const wbRun = vi.fn(async () => ({ output: 'ok', code: 0 }));
    const ctxWb = {
      agent,
      workspace: agentWs,
      signal: new AbortController().signal,
      docker: { available: () => true } as unknown as DockerCtl,
      workbench: { run: wbRun, containerPath: () => '/workspaces/coder' } as unknown as Workbench,
      fetchImpl: fetch,
      searxngUrl: '',
      sandbox: 'docker-or-host',
      store,
      depth: 0,
      secretEnv: () => ({ POLYMARKET_API_KEY: 'secret-123', POLYMARKET_SIGNER_ADDRESS: '0xabc' }),
    } as unknown as ToolContext;
    await shellTool.execute({ command: 'echo ok' }, ctxWb);
    expect(wbRun).toHaveBeenCalledWith('echo ok', agentWs, expect.any(Number), expect.objectContaining({
      env: { POLYMARKET_API_KEY: 'secret-123', POLYMARKET_SIGNER_ADDRESS: '0xabc' },
    }));

    const ephemeralSpecs: any[] = [];
    const ctxEphemeral = {
      agent,
      workspace: agentWs,
      signal: new AbortController().signal,
      docker: {
        available: () => true,
        hasImage: async () => true,
        runCollect: vi.fn(async (spec: any) => { ephemeralSpecs.push(spec); return { output: 'ok', code: 0 }; }),
      } as unknown as DockerCtl,
      workbench: null,
      fetchImpl: fetch,
      searxngUrl: '',
      sandbox: 'docker-or-host',
      store,
      depth: 0,
      secretEnv: () => ({ POLYMARKET_API_KEY: 'secret-123', 'BAD=KEY': 'skip' }),
    } as unknown as ToolContext;
    await shellTool.execute({ command: 'echo ok' }, ctxEphemeral);
    expect(ephemeralSpecs[0]?.Env).toEqual(['POLYMARKET_API_KEY=secret-123']);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('Vault.envFor resolves newest/agent-scoped secret on duplicates and skips corrupt rows', () => {
    const store = new Store(':memory:');
    const vault = new Vault(store, Buffer.alloc(32, 7));
    vault.put({ name: 'POLYMARKET_KEY', value: 'old-global', scope: 'global', actor: 'owner' });
    // Insert a second global row with newer secret & a corrupt row directly
    vault.put({ name: 'POLYMARKET_API_KEY', value: 'valid-key', scope: 'global', actor: 'owner' });
    store.db.prepare('INSERT INTO secrets (id, name, handle, nonce, ciphertext, scope, scope_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'sec_dup_newer', 'POLYMARKET_KEY', 'secret:POLYMARKET_KEY', ...(() => {
        const s = vault.sealText('new-global');
        return [s.nonce, s.ciphertext];
      })(), 'global', null, '2026-12-02T20:00:00Z',
    );
    store.db.prepare('INSERT INTO secrets (id, name, handle, nonce, ciphertext, scope, scope_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'sec_corrupt', 'BROKEN_KEY', 'secret:BROKEN_KEY', 'badnonce', 'badcipher', 'global', null, '2026-12-02T20:00:01Z',
    );
    const agentSecret = vault.put({ name: 'POLYMARKET_KEY', value: 'agent-override', scope: 'agent', scopeId: 'agt_1', actor: 'owner' });
    expect(agentSecret.name).toBe('POLYMARKET_KEY');

    const envGlobalOnly = vault.envFor('agt_other', 'run:1');
    expect(envGlobalOnly.POLYMARKET_KEY).toBe('new-global');
    expect(envGlobalOnly.POLYMARKET_API_KEY).toBe('valid-key');
    expect(envGlobalOnly.BROKEN_KEY).toBeUndefined();

    const envScopedAgent = vault.envFor('agt_1', 'run:2');
    expect(envScopedAgent.POLYMARKET_KEY).toBe('agent-override');
    expect(envScopedAgent.POLYMARKET_API_KEY).toBe('valid-key');
  });

  it('Vault.envNamesFor lists sorted active global + agent names only and buildPrompt exposes names (never values) to owner agents only', async () => {
    const store = new Store(':memory:');
    const vault = new Vault(store, Buffer.alloc(32, 7));
    vault.put({ name: 'POLYMARKET_SIGNER_ADDRESS', value: '0xsecretval1', scope: 'global', actor: 'owner' });
    vault.put({ name: 'POLYMARKET_API_KEY', value: 'secret-api-999', scope: 'global', actor: 'owner' });
    const rev = vault.put({ name: 'REVOKED_KEY', value: 'gone', scope: 'global', actor: 'owner' });
    vault.revoke(rev.id, 'owner');
    vault.put({ name: 'MCP_ONLY', value: 'mcp-secret', scope: 'mcp', scopeId: 'mcp_1', actor: 'owner' });
    vault.put({ name: 'LA_VPN_WG_CONF', value: 'vpn-secret', scope: 'vpn', actor: 'owner' });
    vault.put({ name: 'OTHER_AGENT_KEY', value: 'other', scope: 'agent', scopeId: 'agt_other', actor: 'owner' });
    vault.put({ name: 'MY_AGENT_KEY', value: 'mine', scope: 'agent', scopeId: 'agt_1', actor: 'owner' });

    expect(vault.envNamesFor('agt_1')).toEqual(['MY_AGENT_KEY', 'POLYMARKET_API_KEY', 'POLYMARKET_SIGNER_ADDRESS']);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-vault-prompt-'));
    try {
      const seenPrompts: string[] = [];
      const provider: ModelProvider = {
        async *complete(req: { messages: ChatMessage[] }) {
          seenPrompts.push(String(req.messages[0]?.content ?? ''));
          yield { type: 'token', text: 'ok' };
          yield { type: 'done', finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 2 } };
        },
      };
      const built = await buildApp({ dataDir: dir, startScheduler: false, serveWeb: false, providerOverride: () => provider });
      const res = await built.app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'asaf', password: ['fixture', 'owner', '11'].join('-') } });
      const cookies = { la_session: res.cookies.find((item) => item.name === 'la_session')!.value };
      built.vault.put({ name: 'POLYMARKET_API_KEY', value: 'pm-super-secret-value', scope: 'global', actor: 'owner' });
      built.vault.put({ name: 'POLYMARKET_SIGNER_ADDRESS', value: '0x9999deadbeef', scope: 'global', actor: 'owner' });

      const ownerAgent = (await built.app.inject({
        method: 'POST', url: '/api/agents', cookies,
        payload: { name: 'OwnerBot', systemPrompt: 'help', toolAllowlist: ['shell'], modelId: 'model_rehearsal' },
      })).json().agent as { id: string; ownerId: string };
      const ownerSession = built.store.createSession({ agentId: ownerAgent.id, ownerId: ownerAgent.ownerId });
      const r1 = await built.engine.startTurn({ sessionId: ownerSession.id, agentId: ownerAgent.id, content: 'hello' });
      for (let i = 0; i < 100 && built.store.getRun(r1.id)?.status === 'running'; i += 1) await new Promise((r) => setTimeout(r, 20));
      expect(seenPrompts[0]).toContain('POLYMARKET_API_KEY, POLYMARKET_SIGNER_ADDRESS');
      expect(seenPrompts[0]).toContain('request_secret');
      expect(seenPrompts[0]).not.toContain('pm-super-secret-value');
      expect(seenPrompts[0]).not.toContain('0x9999deadbeef');

      // Non-owner member agent never sees owner vault secret names
      const memberAgent = built.store.createAgent({
        name: 'MemberBot', description: '', systemPrompt: 'help', toolAllowlist: ['shell'],
        workspacePath: path.join(dir, 'member-ws'), ownerId: 'usr_member_2', modelId: 'model_rehearsal',
      });
      const memberSession = built.store.createSession({ agentId: memberAgent.id, ownerId: 'usr_member_2' });
      const r2 = await built.engine.startTurn({ sessionId: memberSession.id, agentId: memberAgent.id, content: 'hello' });
      for (let i = 0; i < 100 && built.store.getRun(r2.id)?.status === 'running'; i += 1) await new Promise((r) => setTimeout(r, 20));
      expect(seenPrompts[1]).not.toContain('POLYMARKET_API_KEY');
      expect(seenPrompts[1]).not.toContain('POLYMARKET_SIGNER_ADDRESS');

      await built.app.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
