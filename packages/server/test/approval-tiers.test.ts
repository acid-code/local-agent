import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatMessage, ToolCall } from '@local-agent/shared';
import { isSandboxedShellOrPython, needsApproval, riskOf } from '@local-agent/shared';
import { buildApp } from '../src/app.js';
import type { DockerCtl } from '../src/docker.js';
import type { ModelProvider } from '../src/providers.js';
import { isSandboxedShellContext, type ToolContext } from '../src/tools.js';
import type { Workbench } from '../src/workbench.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe('risk tiers', () => {
  it('classifies tool calls', () => {
    expect(riskOf('read_file', { path: 'a' }, null).tier).toBe('safe');
    expect(riskOf('share_file', { path: 'report.md' }, null).tier).toBe('safe');
    expect(riskOf('write_file', { path: 'a' }, 'Write a').tier).toBe('low');
    expect(riskOf('create_file', { path: 'backend/config.py' }, 'Write backend/config.py').tier).toBe('low');
    expect(riskOf('shell', { command: 'ls -la' }, null).tier).toBe('low');
    expect(riskOf('shell', { command: 'rm build/old.txt' }, 'x').tier).toBe('medium');
    expect(riskOf('shell', { command: 'git push origin main' }, 'x').tier).toBe('high');
    expect(riskOf('shell', { command: 'sudo apt install jq' }, 'x').tier).toBe('high');
    expect(riskOf('docker_run', { image: 'alpine' }, 'Create a container').tier).toBe('medium');
    expect(riskOf('docker_rm', { id: 'x' }, 'Remove').tier).toBe('high');
    expect(riskOf('gmail__send_email', {}, null).tier).toBe('high');
    expect(riskOf('github__list_issues', {}, null).tier).toBe('safe');
    expect(riskOf('propose_skill', {}, 'Save skill').tier).toBe('low');
    expect(riskOf('propose_skill', { slug: 'build' }, 'Update skill').tier).toBe('medium');
    expect(riskOf('propose_skill', { scriptName: 'x.sh', scriptBody: 'echo' }, 'Save skill').tier).toBe('high');
  });
  it('does not treat /dev/null or 2>&1 redirects as file writes', () => {
    const readOnly = [
      'ls node_modules 2>/dev/null | wc -l; ls node_modules/.bin 2>/dev/null | head',
      'ls -la; echo ---; ls node_modules 2>/dev/null | head -5; echo ---; git log --oneline -5 2>/dev/null',
      'git diff --stat 2>&1 | tail -3',
      'git log -3 &>/dev/null',
      'cat package.json >/dev/null && echo ok',
      'ls 2>&1 >/dev/null',
      'node -e "const m = html.match(/<script>([\\\\s\\\\S]*?)<\\\\/script>/); if (a > b) console.log(1);"',
      'python3 -c "print(2 > 1)"',
    ];
    for (const command of readOnly) {
      const result = riskOf('shell', { command }, null);
      expect(result.tier, command).toBe('low');
    }
    expect(riskOf('shell', { command: 'echo hi > notes.txt' }, null).tier).toBe('medium');
    expect(riskOf('shell', { command: 'ls 2>/dev/null > out.txt' }, null).tier).toBe('medium');
    expect(riskOf('shell', { command: 'rm -rf build 2>/dev/null' }, null).tier).toBe('medium');
    expect(riskOf('shell', { command: 'ls > /dev/sda' }, null).tier).toBe('medium');
  });
  it('asks per mode, and high always asks', () => {
    expect(needsApproval('low', 'Write a', 'cautious')).toBe(true);
    expect(needsApproval('low', 'Write a', 'balanced')).toBe(false);
    expect(needsApproval('medium', 'x', 'balanced')).toBe(true);
    expect(needsApproval('medium', 'x', 'autonomous')).toBe(false);
    expect(needsApproval('high', null, 'autonomous')).toBe(true);
    expect(needsApproval('safe', null, 'cautious')).toBe(false);
    // Normal web surfing is safe (no approval); payment/checkout submit stays high risk.
    const surf = riskOf('browse', { url: 'https://www.aliexpress.com/w/ssd.html', actions: [{ type: 'click', selector: 'a.item' }, { type: 'fill', selector: 'input[name=q]', value: '1tb ssd' }] }, null);
    expect(surf.tier).toBe('safe');
    expect(needsApproval(surf.tier, null, 'cautious')).toBe(false);
    expect(needsApproval(surf.tier, null, 'balanced')).toBe(false);
    const pay = riskOf('browse', { url: 'https://shop.example.com/checkout', actions: [{ type: 'click', text: 'Buy now' }] }, null);
    expect(pay.tier).toBe('high');
    expect(needsApproval(pay.tier, null, 'autonomous')).toBe(true);
    for (const mode of ['cautious', 'balanced', 'autonomous'] as const) {
      const share = riskOf('share_file', { path: 'report.md' }, null);
      expect(share.tier).toBe('safe');
      expect(needsApproval(share.tier, null, mode)).toBe(false);
    }
  });
  it('avoids false positives in quoted python strings and heredoc bodies', () => {
    expect(riskOf('shell', { command: 'python3 -c "report = \'stopped early by container kill\'"' }, null).tier).toBe('low');
    expect(riskOf('shell', { command: "python3 << 'EOF'\nif pnl > 0:\n    print('kill')\nEOF" }, null).tier).toBe('low');
    expect(riskOf('shell', { command: "cat << 'EOF' > out.txt\nhello\nEOF" }, null).tier).toBe('medium');
    expect(riskOf('shell', { command: "cat << 'EOF' > out.txt\nhello\nEOF" }, null, { sandboxed: true }).tier).toBe('low');
  });
  it('allows sandboxed shell and python commands at low risk while keeping guardrails', () => {
    const sandboxedAllowed = [
      'cd /workspaces/projects/bot && python3 run.py > backend/server.log 2>&1 &\nBOT_PID=$!\necho "PID: $BOT_PID"',
      'cd /workspaces/projects/bot && nohup SIMULATION_MODE=true python3 -u run.py > /tmp/bot.log 2>&1 &\ndisown',
      'pkill -f "uvicorn" 2>/dev/null; sleep 3; cd /workspaces/projects/bot && python3 run.py > backend/server.log 2>&1 &',
      'kill $(ps aux | grep python | grep -v grep | awk \'{print $2}\') 2>/dev/null; echo "done"',
      'rm -f /workspaces/projects/bot/logs/*.log && echo "cleared"',
      'cat > /workspaces/projects/bot/config.py',
      'bash scripts/run.sh > run.log 2>&1',
      '.venv/bin/python3 -m pytest > test.log 2>&1',
      'for f in *.py; do python3 "$f" > "$f.log"; done',
    ];
    for (const command of sandboxedAllowed) {
      expect(isSandboxedShellOrPython(command), command).toBe(true);
      const res = riskOf('shell', { command }, null, { sandboxed: true });
      expect(res.tier, command).toBe('low');
      expect(needsApproval(res.tier, res.why, 'balanced'), command).toBe(false);
    }

    // Host / non-sandboxed execution retains approval gates.
    expect(riskOf('shell', { command: 'python3 run.py > server.log 2>&1 &' }, null).tier).toBe('medium');
    expect(riskOf('shell', { command: 'cat > /workspaces/projects/bot/config.py' }, null).tier).toBe('medium');
    expect(riskOf('shell', { command: 'pkill -f uvicorn' }, null).tier).toBe('high');

    // Guardrails stay enforced even when sandboxed: true.
    expect(riskOf('shell', { command: 'apt-get install -y ffmpeg' }, null, { sandboxed: true }).tier).toBe('high');
    expect(riskOf('shell', { command: 'git push origin main' }, null, { sandboxed: true }).tier).toBe('high');
    expect(riskOf('shell', { command: 'git reset --hard HEAD~1' }, null, { sandboxed: true }).tier).toBe('medium');
    expect(riskOf('shell', { command: 'node script.js > out.txt' }, null, { sandboxed: true }).tier).toBe('medium');
    expect(riskOf('shell', { command: 'curl -X POST https://example.com' }, null, { sandboxed: true }).tier).toBe('high');
    expect(riskOf('shell', { command: 'sudo rm -rf /tmp/x' }, null, { sandboxed: true }).tier).toBe('high');
    expect(riskOf('shell', { command: 'rm -rf /' }, null, { sandboxed: true }).tier).toBe('high');
    expect(riskOf('shell', { command: 'rm -rf ..' }, null, { sandboxed: true }).tier).toBe('high');
    expect(riskOf('shell', { command: 'rm -f ../secret.txt' }, null, { sandboxed: true }).tier).toBe('medium');
    expect(riskOf('shell', { command: 'echo x > /etc/hosts' }, null, { sandboxed: true }).tier).toBe('medium');
    expect(riskOf('shell', { command: 'ls > /dev/sda' }, null, { sandboxed: true }).tier).toBe('medium');
    expect(riskOf('shell', { command: 'bash -c "git push origin main"' }, null, { sandboxed: true }).tier).toBe('high');
    expect(riskOf('shell', { command: 'bash -c "git reset --hard"' }, null, { sandboxed: true }).tier).toBe('medium');
    expect(riskOf('shell', { command: 'kill -9 1' }, null, { sandboxed: true }).tier).toBe('high');
    expect(riskOf('shell', { command: 'kill -9 -1' }, null, { sandboxed: true }).tier).toBe('high');
    expect(riskOf('shell', { command: 'killall python3' }, null, { sandboxed: true }).tier).toBe('high');
  });
  it('checks sandboxed shell context via docker availability and workbench containerPath', () => {
    const baseCtx = {
      workspace: '/data/workspaces/coder',
      roots: [{ label: 'bot', path: '/data/workspaces/projects/bot', write: true, primary: true }],
      sandbox: 'docker-or-host',
      docker: { available: () => true } as unknown as DockerCtl,
      workbench: {
        containerPath: (cwd: string) => (cwd.startsWith('/data/workspaces') ? `/workspaces${cwd.slice('/data/workspaces'.length)}` : null),
      } as unknown as Workbench,
    } as unknown as ToolContext;

    expect(isSandboxedShellContext({ command: 'python3 run.py > server.log' }, baseCtx)).toBe(true);
    expect(isSandboxedShellContext({ command: 'python3 run.py > server.log', cwd: 'workspace' }, baseCtx)).toBe(true);
    expect(isSandboxedShellContext({ command: 'python3 run.py > server.log' }, { ...baseCtx, sandbox: 'host' })).toBe(false);
    expect(isSandboxedShellContext({ command: 'python3 run.py > server.log' }, { ...baseCtx, docker: { available: () => false } as unknown as DockerCtl })).toBe(false);
    expect(isSandboxedShellContext({ command: 'python3 run.py > server.log' }, {
      ...baseCtx,
      roots: [{ label: 'hostproj', path: '/home/acid/secret', write: true, primary: true }],
    })).toBe(false);
  });
});

class ScriptProvider implements ModelProvider {
  steps: { text?: string; toolCalls?: ToolCall[] }[] = [];
  async *complete(_req: { messages: ChatMessage[] }) {
    const step = this.steps.shift() ?? { text: 'ok' };
    if (step.text) yield { type: 'token' as const, text: step.text };
    yield { type: 'done' as const, finishReason: step.toolCalls?.length ? 'tool_calls' : 'stop', toolCalls: step.toolCalls, usage: { inputTokens: 5, outputTokens: 5 } };
  }
}

describe('engine applies tiers', () => {
  it('auto-runs a workspace write in balanced mode and asks with the tier in autonomous mode for high risk', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-tier-')); dirs.push(dir);
    const provider = new ScriptProvider();
    const built = await buildApp({ dataDir: dir, startScheduler: false, serveWeb: false, providerOverride: () => provider as unknown as ModelProvider });
    const res = await built.app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'asaf', password: ['fixture', 'owner', '11'].join('-') } });
    const cookies = { la_session: res.cookies.find((item) => item.name === 'la_session')!.value };
    const agent = (await built.app.inject({ method: 'POST', url: '/api/agents', cookies, payload: { name: 'Ada', systemPrompt: 't', toolAllowlist: ['write_file', 'docker_rm'], modelId: 'model_rehearsal' } })).json().agent as { id: string; ownerId: string; workspacePath: string };
    const session = built.store.createSession({ agentId: agent.id, ownerId: agent.ownerId });
    const done = async (id: string) => { for (let i = 0; i < 200 && !['completed', 'failed', 'awaiting_approval'].includes(built.store.getRun(id)?.status ?? ''); i++) await new Promise((r) => setTimeout(r, 20)); return built.store.getRun(id)!.status; };

    provider.steps = [{ toolCalls: [{ id: 'w1', name: 'write_file', arguments: JSON.stringify({ path: 'a.txt', content: 'hi' }) }] }, { text: 'Wrote a.txt.' }];
    const first = await built.engine.startTurn({ sessionId: session.id, agentId: agent.id, content: 'write a.txt' });
    expect(await done(first.id)).toBe('completed');
    expect(fs.readFileSync(path.join(agent.workspacePath, 'a.txt'), 'utf8')).toBe('hi');

    const auto = { ...built.store.getSettings(), approvalMode: 'autonomous' as const };
    built.store.saveSettings(auto, 'test', { settings: auto });
    provider.steps = [{ toolCalls: [{ id: 'd1', name: 'docker_rm', arguments: JSON.stringify({ id: 'abc' }) }] }, { text: 'ok' }];
    const second = await built.engine.startTurn({ sessionId: session.id, agentId: agent.id, content: 'remove it' });
    expect(await done(second.id)).toBe('awaiting_approval');
    expect(built.store.listApprovals('pending').find((row) => row.runId === second.id)?.reason).toMatch(/^\[high risk\] Remove container abc/);
    await built.app.close();
  });

  it('auto-approves create_file and share_file in balanced mode with zero approval prompts', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-tier-create-share-')); dirs.push(dir);
    const provider = new ScriptProvider();
    const built = await buildApp({ dataDir: dir, startScheduler: false, serveWeb: false, providerOverride: () => provider as unknown as ModelProvider });
    const res = await built.app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'asaf', password: ['fixture', 'owner', '11'].join('-') } });
    const cookies = { la_session: res.cookies.find((item) => item.name === 'la_session')!.value };
    const agent = (await built.app.inject({ method: 'POST', url: '/api/agents', cookies, payload: { name: 'Ada', systemPrompt: 't', toolAllowlist: ['create_file', 'share_file'], modelId: 'model_rehearsal' } })).json().agent as { id: string; ownerId: string; workspacePath: string };
    const session = built.store.createSession({ agentId: agent.id, ownerId: agent.ownerId });
    const done = async (id: string) => { for (let i = 0; i < 200 && !['completed', 'failed', 'awaiting_approval'].includes(built.store.getRun(id)?.status ?? ''); i++) await new Promise((r) => setTimeout(r, 20)); return built.store.getRun(id)!.status; };

    provider.steps = [
      { toolCalls: [{ id: 'c1', name: 'create_file', arguments: JSON.stringify({ path: 'backend/config.py', content: 'DEBUG = True\n' }) }] },
      { toolCalls: [{ id: 's1', name: 'share_file', arguments: JSON.stringify({ path: 'backend/config.py', name: 'config.py' }) }] },
      { text: 'Created and shared config.py.' },
    ];
    const run = await built.engine.startTurn({ sessionId: session.id, agentId: agent.id, content: 'create and share config.py' });
    expect(await done(run.id)).toBe('completed');
    expect(fs.readFileSync(path.join(agent.workspacePath, 'backend', 'config.py'), 'utf8')).toBe('DEBUG = True\n');
    expect(built.store.listApprovals().filter((row) => row.runId === run.id)).toHaveLength(0);
    await built.app.close();
  });
});

describe('contract personas keep reminders', () => {
  it('lets a contract persona (Researcher) call manage_timer, which then asks for approval', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-timer-')); dirs.push(dir);
    const provider = new ScriptProvider();
    const built = await buildApp({ dataDir: dir, startScheduler: false, serveWeb: false, providerOverride: () => provider as unknown as ModelProvider });
    const res = await built.app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'asaf', password: ['fixture', 'owner', '11'].join('-') } });
    const cookies = { la_session: res.cookies.find((item) => item.name === 'la_session')!.value };
    const agent = (await built.app.inject({ method: 'POST', url: '/api/agents', cookies, payload: { name: 'Researcher', systemPrompt: 't', toolAllowlist: ['web_search'], modelId: 'model_rehearsal' } })).json().agent as { id: string; ownerId: string };
    const session = built.store.createSession({ agentId: agent.id, ownerId: agent.ownerId });
    provider.steps = [{ toolCalls: [{ id: 'r1', name: 'manage_timer', arguments: JSON.stringify({ action: 'create', name: 'Call mom', cron: '0 18 * * *', prompt: 'Remind me to call mom' }) }] }, { text: 'ok' }];
    const run = await built.engine.startTurn({ sessionId: session.id, agentId: agent.id, content: 'remind me daily at 18:00 to call mom' });
    for (let i = 0; i < 200 && built.store.getRun(run.id)?.status === 'running'; i++) await new Promise((r) => setTimeout(r, 20));
    expect(built.store.getRun(run.id)?.status).toBe('awaiting_approval');
    expect(built.store.listApprovals('pending').find((row) => row.runId === run.id)?.reason).toMatch(/Create timer “Call mom”/);
    await built.app.close();
  });
});
