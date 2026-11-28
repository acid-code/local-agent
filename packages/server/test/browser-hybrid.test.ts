import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ToolCall } from '@local-agent/shared';
import { buildApp } from '../src/app.js';
import { resolveRefSelector } from '../src/browser.js';
import { chooseBrowserEngine, parseObscuraEvalOutput, shouldEscalateFromObscura } from '../src/connectors.js';
import type { ModelProvider } from '../src/providers.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

class CaptureToolsProvider implements ModelProvider {
  toolsSeen: { name: string; props: string[] }[][] = [];
  async *complete(req: { tools?: { name: string; parameters?: { properties?: Record<string, unknown> } }[] }) {
    this.toolsSeen.push((req.tools ?? []).map((t) => ({ name: t.name, props: Object.keys(t.parameters?.properties ?? {}) })));
    const toolCalls: ToolCall[] | undefined = undefined;
    yield { type: 'token' as const, text: 'done' };
    yield { type: 'done' as const, finishReason: 'stop' as const, toolCalls, usage: { inputTokens: 4, outputTokens: 2 } };
  }
}

async function waitDone(check: () => boolean, ms = 6000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out');
}

describe('hybrid browser selection, @eN refs, escalation, and VPN schema gating', () => {
  it('picks Obscura vs Chromium based on mode, screenshot, actions, and free RAM', () => {
    const gib = 1024 ** 3;
    expect(chooseBrowserEngine({
      mode: 'auto', hasObscura: true, hasManagedChromium: true, wantScreenshot: false, hasActions: false, freeRamBytes: 16 * gib,
    })).toEqual({ primary: 'obscura', fallback: 'chromium', reason: 'fast-low-ram' });

    expect(chooseBrowserEngine({
      mode: 'auto', hasObscura: true, hasManagedChromium: true, wantScreenshot: true, hasActions: false, freeRamBytes: 12 * gib,
    })).toEqual({ primary: 'chromium', fallback: null, reason: 'visual-screenshot' });

    expect(chooseBrowserEngine({
      mode: 'auto', hasObscura: true, hasManagedChromium: true, wantScreenshot: true, hasActions: true, freeRamBytes: 3 * gib,
    })).toEqual({ primary: 'obscura', fallback: 'chromium', reason: 'low-ram' });

    expect(chooseBrowserEngine({
      mode: 'auto', hasObscura: false, hasManagedChromium: true, wantScreenshot: false, hasActions: false, freeRamBytes: 12 * gib,
    })).toEqual({ primary: 'chromium', fallback: null, reason: 'obscura-unavailable' });

    expect(chooseBrowserEngine({
      mode: 'obscura', hasObscura: true, hasManagedChromium: true, wantScreenshot: true, hasActions: true, freeRamBytes: 24 * gib,
    })).toEqual({ primary: 'obscura', fallback: null, reason: 'explicit-obscura' });

    expect(chooseBrowserEngine({
      mode: 'chromium', hasObscura: true, hasManagedChromium: true, wantScreenshot: false, hasActions: false, freeRamBytes: 2 * gib,
    })).toEqual({ primary: 'chromium', fallback: null, reason: 'explicit-chromium' });
  });

  it('escalates from Obscura on login fields, thin pages, or bot challenges only', () => {
    expect(shouldEscalateFromObscura({ title: 'Sign in', text: 'Enter credentials '.repeat(20), loginDetected: true })).toBe('login-field');
    expect(shouldEscalateFromObscura({ title: 'Loading', text: 'Please wait', loginDetected: false })).toBe('thin-page');
    expect(shouldEscalateFromObscura({ title: 'Just a moment...', text: 'Verify you are human before continuing '.repeat(10), loginDetected: false })).toBe('bot-challenge');
    expect(shouldEscalateFromObscura({ title: 'Fanxiang S880E 1TB', text: 'PCIe 4.0 x4 NVMe SSD up to 7300 MB/s read speed with DRAM-less HMB controller and 5 year warranty. '.repeat(3), loginDetected: false })).toBeNull();
  });

  it('resolves @eN interactive refs cleanly while leaving CSS selectors intact', () => {
    expect(resolveRefSelector('e3', undefined)).toBe('[data-la-ref="e3"]');
    expect(resolveRefSelector('@E12', '#ignored')).toBe('[data-la-ref="e12"]');
    expect(resolveRefSelector(undefined, '@e4')).toBe('[data-la-ref="e4"]');
    expect(resolveRefSelector(undefined, 'e7')).toBe('[data-la-ref="e7"]');
    expect(resolveRefSelector(undefined, 'button.buy-now')).toBe('button.buy-now');
  });

  it('parses both plain Obscura --eval stdout and -s screenshot wrapped evaluation JSON', () => {
    const plain = `Fetching https://example.com...\nPage loaded: https://example.com/ - "Example"\n{"title":"Example","href":"https://example.com/","text":"hello world","elements":["[e1] link \\"More\\""],"loginDetected":false}`;
    expect(parseObscuraEvalOutput(plain)?.title).toBe('Example');
    expect(parseObscuraEvalOutput(plain)?.elements).toEqual(['[e1] link "More"']);

    const wrapped = `Fetching https://example.com...\nScreenshot written: /tmp/a.png (1234 bytes)\n{"evaluation":"{\\"title\\":\\"Shot\\",\\"href\\":\\"https://example.com/\\",\\"text\\":\\"body\\",\\"elements\\":[],\\"loginDetected\\":false}","controlledScroll":null}`;
    expect(parseObscuraEvalOutput(wrapped)?.title).toBe('Shot');
    expect(parseObscuraEvalOutput(wrapped)?.text).toBe('body');
  });

  it('gates use_vpn on browse tool schema dynamically based on VPN configuration', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-br-vpn-'));
    dirs.push(dir);
    const provider = new CaptureToolsProvider();
    const built = await buildApp({ dataDir: dir, startScheduler: false, serveWeb: false, providerOverride: () => provider });
    const res = await built.app.inject({ method: 'POST', url: '/api/setup', payload: { username: 'asaf', password: ['fixture', 'owner', '13'].join('-') } });
    const cookies = { la_session: res.cookies.find((c) => c.name === 'la_session')!.value };
    const agent = (await built.app.inject({ method: 'POST', url: '/api/agents', cookies, payload: { name: 'Browser', systemPrompt: 'test', toolAllowlist: ['browse'], modelId: 'model_rehearsal' } })).json().agent as { id: string; ownerId: string };
    const session = built.store.createSession({ agentId: agent.id, ownerId: agent.ownerId });

    // Without VPN configured, use_vpn is stripped from browse schema.
    built.engine.vpn = { isConfigured: () => false } as never;
    const run1 = await built.engine.startTurn({ sessionId: session.id, agentId: agent.id, content: 'check example.com' });
    await waitDone(() => ['completed', 'failed'].includes(built.store.getRun(run1.id)?.status ?? ''));
    const browse1 = provider.toolsSeen[0]!.find((t) => t.name === 'browse');
    expect(browse1?.props).not.toContain('use_vpn');

    // With VPN configured, use_vpn is exposed on browse.
    built.engine.vpn = { isConfigured: () => true } as never;
    const run2 = await built.engine.startTurn({ sessionId: session.id, agentId: agent.id, content: 'check geo blocked site' });
    await waitDone(() => ['completed', 'failed'].includes(built.store.getRun(run2.id)?.status ?? ''));
    const browse2 = provider.toolsSeen[1]!.find((t) => t.name === 'browse');
    expect(browse2?.props).toContain('use_vpn');

    await built.app.close();
  });
});
