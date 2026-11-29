import fs from 'node:fs';
import path from 'node:path';
import { isBlockedUrl } from '@local-agent/shared';
import type { DockerCtl } from './docker.js';
import { GiB, type Lease, type MemoryBudget } from './memory.js';

export const BROWSER_NAME = 'la-browser';
export const BROWSER_MEMORY_BYTES = 2 * GiB;
export const BROWSER_PIDS_LIMIT = 1024;
export const BROWSER_SHM_BYTES = 256 * 1024 * 1024;
/** Upfront RAM lease checked before starting la-browser; Docker still enforces BROWSER_MEMORY_BYTES (2 GB) as a hard ceiling. */
export const browserLeaseBytes = () => Math.max(0.25, Number(process.env.LA_BROWSER_LEASE_GIB || 1)) * GiB;
const IMAGE = () => process.env.LA_BROWSER_IMAGE || 'la-browser:latest';
const IDLE_MS = () => Number(process.env.LA_BROWSER_IDLE_MS || 15 * 60_000);
const ADMIT_WAIT_MS = () => Number(process.env.LA_BROWSER_ADMIT_WAIT_MS || 5_000);

export function realBrowserEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.LA_BROWSER || 'container').toLowerCase() !== 'headless';
}

export interface BrowserAction {
  type?: 'navigate' | 'click' | 'type' | 'fill' | 'hover' | 'scroll' | 'screenshot' | 'extract' | 'press' | 'select' | 'wait' | 'submit' | 'back' | 'reload';
  action?: string;
  url?: string;
  selector?: string;
  /** Compact ref id returned by browse extraction, e.g. "e3" or "@e3". */
  ref?: string;
  text?: string;
  value?: string;
  key?: string;
  y?: number;
  ms?: number;
}

/** Resolve an interactive ref ("e3" or "@e3") or CSS selector into a usable DOM selector. */
export function resolveRefSelector(ref?: string, selector?: string): string {
  const raw = (ref ?? '').trim();
  if (raw) {
    const m = /^@?(e\d+)$/i.exec(raw);
    if (m) return `[data-la-ref="${m[1]!.toLowerCase()}"]`;
  }
  const sel = (selector ?? '').trim();
  const selMatch = /^@(e\d+)$/i.exec(sel) || /^(e\d+)$/i.exec(sel);
  if (selMatch) return `[data-la-ref="${selMatch[1]!.toLowerCase()}"]`;
  return selector ?? '';
}

export interface BrowserResult {
  title: string;
  href: string;
  text: string;
  elements: string[];
  log: string[];
  png: Buffer | null;
  loginDetected?: boolean;
}

export interface BrowserStatus {
  enabled: boolean;
  state: 'running' | 'idle' | 'stopped' | 'missing' | 'unavailable';
  image: string;
  memoryBytes: number | null;
  memoryLimitBytes: number;
  lastUsedAt: string | null;
  activePersona: string | null;
  activeRunId: string | null;
  activeTabOpen?: boolean;
  interactiveOpen?: boolean;
  lastUrl?: string | null;
  lastTitle?: string | null;
}

export interface CdpDriver {
  runTab(input: {
    profileDir: string;
    url: string;
    actions: BrowserAction[];
    screenshot: boolean;
    signal?: AbortSignal;
  }): Promise<BrowserResult>;
}

const PASSWORD_SELECTOR = /\b(pass(word|wd|code)?|pwd|pin|secret)\b|type\s*=\s*['"]?password['"]?/i;
const PAYMENT_URL = /\/(checkout|pay(ment)?|billing|cart|order|purchase|buy)\b/i;
const PAYMENT_TEXT = /\b(pay\s*now|buy\s*now|place\s*order|complete\s*(purchase|order|payment)|checkout|submit\s*payment|confirm\s*purchase|purchase)\b/i;

/** True when an action attempts to type/fill a password field. Agents must never type passwords directly. */
export function isPasswordAction(action: BrowserAction): boolean {
  if (action.type !== 'fill' && action.type !== 'type') return false;
  const sel = `${action.selector || ''} ${action.ref || ''} ${action.text || ''}`;
  return PASSWORD_SELECTOR.test(sel);
}

/** True when a browse call submits or clicks a purchase/payment/checkout control. */
export function isPaymentAction(url: string, actions: BrowserAction[]): boolean {
  const onPaymentUrl = PAYMENT_URL.test(url) || actions.some((a) => a.type === 'navigate' && PAYMENT_URL.test(a.url || ''));
  return actions.some((a) => {
    if (a.type === 'submit') return onPaymentUrl || PAYMENT_TEXT.test(`${a.selector || ''} ${a.ref || ''} ${a.text || ''}`);
    if (a.type === 'click') {
      const target = `${a.selector || ''} ${a.ref || ''} ${a.text || ''}`;
      if (PAYMENT_TEXT.test(target)) return true;
      if (onPaymentUrl && /\b(submit|confirm|continue|buy|pay|order)\b/i.test(target)) return true;
    }
    return false;
  });
}

/** Scrub any vault secret values from extracted page text, titles, or logs so secrets never leak to models or logs. */
export function redactVaultValues(text: string, vaultValues: string[]): string {
  let out = text;
  for (const val of vaultValues) {
    if (!val || val.length < 4) continue;
    out = out.split(val).join('[REDACTED_SECRET]');
  }
  return out;
}

/** Per-persona persistent profile directory under data/browser/<persona>. */
export function personaProfileDir(dataDir: string, personaSlug: string): string {
  const safe = personaSlug.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'default';
  const root = path.resolve(dataDir, 'browser');
  const full = path.resolve(root, safe);
  if (!full.startsWith(`${root}${path.sep}`)) throw new Error('Invalid persona profile path.');
  fs.mkdirSync(full, { recursive: true });
  return full;
}

const PRIVATE_IPV4 = /^(127\.|10\.|192\.168\.|169\.254\.|0\.|100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\.|172\.(1[6-9]|2\d|3[0-1])\.)/;

export function isPrivateAddress(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '::1' || h === '::' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) return true;
  if (PRIVATE_IPV4.test(h)) return true;
  return false;
}

function policyError(message: string): Error & { browserPolicy: true } {
  return Object.assign(new Error(message), { browserPolicy: true as const });
}

const POLICY_MESSAGE_RE = /^(?:Refused:|Password field detected:|Private or loopback address is blocked:|Only http\(s\) URLs are allowed\.|Invalid URL\.)|\b(?:address|host|url)\s+is\s+blocked\b/i;

export function isBrowserPolicyError(error: unknown): boolean {
  if (!error) return false;
  if ((error as { browserPolicy?: boolean }).browserPolicy === true) return true;
  const msg = error instanceof Error ? error.message : String(error);
  return POLICY_MESSAGE_RE.test(msg);
}

const RESOURCE_ERROR_RE = /Resource temporarily unavailable|\bEAGAIN\b|uv_thread_create|Cannot allocate memory|pthread_create/i;

export function isBrowserResourceError(error: unknown): boolean {
  if (!error) return false;
  const msg = error instanceof Error ? error.message : String(error);
  return RESOURCE_ERROR_RE.test(msg);
}

function checkAllowedUrl(url: string, allowPrivate = process.env.LA_BROWSER_ALLOW_PRIVATE === '1'): void {
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw policyError('Invalid URL.'); }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw policyError('Only http(s) URLs are allowed.');
  if (allowPrivate) return;
  const blocked = isBlockedUrl(url);
  if (blocked) throw policyError(blocked);
  if (isPrivateAddress(parsed.hostname)) {
    throw policyError(`Private or loopback address is blocked: ${parsed.hostname}`);
  }
}

/** Default CDP driver executing inside `la-browser` against 127.0.0.1:9222 (no host ports exposed). */
function dockerCdpDriver(docker: DockerCtl, dataDir: string): CdpDriver {
  return {
    async runTab({ profileDir, url, actions, screenshot }) {
      const personaFolder = path.basename(profileDir);
      const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const shotFile = screenshot ? `.shot-${suffix}.png` : null;
      const resFile = `.res-${suffix}.json`;
      const payload = Buffer.from(JSON.stringify({
        url,
        actions,
        shotPath: shotFile ? `/profiles/${shotFile}` : null,
        resPath: `/profiles/${resFile}`,
        profile: `/profiles/${personaFolder}`,
      })).toString('base64');
      const script = `
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');
(async () => {
  const cfg = JSON.parse(Buffer.from(process.env.LA_BROWSE_REQ, 'base64').toString('utf8'));
  // Wait briefly for Xvfb display socket after a fresh container start or recycle.
  for (let i = 0; i < 30 && !fs.existsSync('/tmp/.X11-unix/X99'); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  // Clean stale Chromium Singleton* locks left behind after a container recreate or crash.
  try {
    const lockPath = path.join(cfg.profile, 'SingletonLock');
    const target = fs.readlinkSync(lockPath);
    const sep = target.lastIndexOf('-');
    const lockHost = sep > 0 ? target.slice(0, sep) : '';
    const lockPid = sep > 0 ? Number(target.slice(sep + 1)) : 0;
    let alive = false;
    if (lockHost === os.hostname() && lockPid > 0) {
      try { process.kill(lockPid, 0); alive = true; } catch {}
    }
    if (!alive) {
      for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
        try { fs.unlinkSync(path.join(cfg.profile, name)); } catch {}
      }
    }
  } catch {}
  const browserArgs = ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-extensions', '--disable-background-networking', '--disable-crash-reporter', '--disable-breakpad', '--no-first-run'];
  let browser = null;
  let ctx = null;
  let page = null;
  let exiting = false;
  const shutdown = async () => {
    if (exiting) return;
    exiting = true;
    try { if (page) await page.close().catch(() => {}); } catch {}
    try { if (ctx) await ctx.close().catch(() => {}); } catch {}
    try { if (browser) await browser.close().catch(() => {}); } catch {}
    process.exit(124);
  };
  process.on('SIGTERM', () => { void shutdown(); });
  const isResErr = (err) => /Resource temporarily unavailable|\\bEAGAIN\\b|uv_thread_create|Cannot allocate memory|pthread_create/i.test(String(err && err.message || err));
  try {
    ctx = await chromium.launchPersistentContext(cfg.profile, {
      headless: false,
      args: browserArgs,
      viewport: { width: 1280, height: 800 },
    });
  } catch (e1) {
    if (isResErr(e1)) throw e1;
    for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
      try { fs.unlinkSync(path.join(cfg.profile, name)); } catch {}
    }
    try {
      ctx = await chromium.launchPersistentContext(cfg.profile, {
        headless: false,
        args: browserArgs,
        viewport: { width: 1280, height: 800 },
      });
    } catch (e2) {
      if (isResErr(e2)) throw e2;
      browser = await chromium.launch({ headless: false, args: browserArgs });
      ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    }
  }
  page = await ctx.newPage();
  const log = [];
  const liveTmp = '/profiles/.last-screen.tmp.png';
  const liveDest = '/profiles/.last-screen.png';
  const snapLive = async () => {
    try {
      await page.screenshot({ path: liveTmp, type: 'png', timeout: 8000, animations: 'disabled' });
      fs.renameSync(liveTmp, liveDest);
    } catch {}
  };
  try {
    await page.goto(cfg.url, { waitUntil: 'domcontentloaded', timeout: 25000 });
    log.push('navigate ' + cfg.url);
    await snapLive();
    const resolveSel = (a) => {
      const r = String((a && a.ref) || '').trim();
      const rm = /^@?(e\\d+)$/i.exec(r);
      if (rm) return '[data-la-ref="' + rm[1].toLowerCase() + '"]';
      const s = String((a && a.selector) || '').trim();
      const sm = /^@?(e\\d+)$/i.exec(s);
      if (sm) return '[data-la-ref="' + sm[1].toLowerCase() + '"]';
      return s;
    };
    const stampRefs = async () => {
      await page.evaluate(() => {
        for (const prev of document.querySelectorAll('[data-la-ref]')) prev.removeAttribute('data-la-ref');
        let idx = 0;
        for (const el of document.querySelectorAll('a[href],button,input,textarea,select,[role="button"],[role="link"]')) {
          if (idx >= 35) break;
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 && rect.height === 0) continue;
          el.setAttribute('data-la-ref', 'e' + (++idx));
        }
      }).catch(() => {});
    };
    await stampRefs();
    for (const a of cfg.actions || []) {
      const kind = String((a && (a.type || a.action)) || '').toLowerCase();
      const targetSel = resolveSel(a);
      if (kind === 'navigate' && a.url) { await page.goto(a.url, { waitUntil: 'domcontentloaded', timeout: 25000 }); log.push('navigate ' + a.url); }
      else if (kind === 'reload') { await page.reload({ waitUntil: 'domcontentloaded', timeout: 25000 }); log.push('reload'); }
      else if (kind === 'back') { await page.goBack({ waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {}); log.push('back'); }
      else if (kind === 'click' && (targetSel || a.text)) {
        const clickTarget = targetSel || 'text=' + a.text;
        await page.locator(clickTarget).first().click({ timeout: 10000 });
        log.push('click ' + (a.ref || a.selector || a.text));
      }
      else if (kind === 'hover' && (targetSel || a.text)) {
        const target = targetSel || 'text=' + a.text;
        await page.locator(target).first().hover({ timeout: 10000 });
        log.push('hover ' + (a.ref || target));
      }
      else if ((kind === 'fill' || kind === 'type') && targetSel) {
        const isPw = await page.locator(targetSel).first().evaluate((el) => (el.type || '').toLowerCase() === 'password').catch(() => false);
        if (isPw) throw new Error('Password field detected: ask the user to take over to sign in.');
        await page.fill(targetSel, String(a.value ?? a.text ?? ''), { timeout: 10000 });
        log.push('type ' + (a.ref || a.selector));
      }
      else if (kind === 'select' && targetSel) { await page.selectOption(targetSel, String(a.value ?? a.text ?? ''), { timeout: 10000 }); log.push('select ' + (a.ref || a.selector)); }
      else if (kind === 'scroll') { await page.evaluate((dy) => window.scrollBy(0, dy), Number(a.y ?? 500)); log.push('scroll ' + (a.y ?? 500)); }
      else if (kind === 'press' && a.key) { await page.keyboard.press(a.key); log.push('press ' + a.key); }
      else if (kind === 'submit' && (targetSel || a.selector)) { await page.click(targetSel || 'form', { timeout: 10000 }); log.push('submit ' + (a.ref || a.selector)); }
      else if (kind === 'wait') { await page.waitForTimeout(Math.min(5000, Number(a.ms ?? 1000))); log.push('wait'); }
      else if (kind === 'extract') { log.push('extract'); }
      await stampRefs();
      await snapLive();
    }
    const title = await page.title().catch(() => '');
    const href = page.url();
    const text = await page.evaluate(() => {
      const main = document.querySelector('main, [role="main"], article');
      const mainText = main && main.innerText ? main.innerText.trim() : '';
      let raw = '';
      if (mainText.length >= 400) {
        raw = mainText;
      } else if (document.body) {
        const clone = document.body.cloneNode(true);
        for (const el of clone.querySelectorAll('nav, footer, aside, [role="navigation"], [role="banner"], [role="contentinfo"], [aria-hidden="true"], script, style, noscript')) {
          el.remove();
        }
        const cleaned = (clone.innerText || clone.textContent || '').trim();
        raw = cleaned.length >= 200 ? cleaned : (document.body.innerText || '');
      }
      const lines = raw.split(/\\n/);
      const compact = [];
      let prev = '';
      for (const line of lines) {
        const trimmed = line.replace(/[ \\t\\f\\v\\r]+/g, ' ').trim();
        if (!trimmed) {
          if (compact.length && compact[compact.length - 1] !== '') compact.push('');
          continue;
        }
        if (trimmed === prev) continue;
        compact.push(trimmed);
        prev = trimmed;
      }
      return compact.join('\\n').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, 5500);
    }).catch(() => '');
    const elements = await page.evaluate(() => {
      for (const prev of document.querySelectorAll('[data-la-ref]')) prev.removeAttribute('data-la-ref');
      const seenLinks = new Set();
      const out = [];
      let idx = 0;
      for (const el of Array.from(document.querySelectorAll('a[href],button,input,textarea,select,[role="button"],[role="link"]'))) {
        if (out.length >= 30) break;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
        const tag = el.tagName.toLowerCase();
        const role = el.getAttribute('role') || '';
        const hrefAttr = tag === 'a' ? el.href : '';
        if (tag === 'a' && hrefAttr && /^https?:\/\//i.test(hrefAttr) && seenLinks.has(hrefAttr)) continue;
        const label = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.value || '').replace(/\\s+/g, ' ').trim();
        if (!label && tag === 'a') continue;
        const ref = 'e' + (++idx);
        el.setAttribute('data-la-ref', ref);
        const kind = tag === 'a' || role === 'link' ? 'link' : tag === 'button' || role === 'button' ? 'button' : tag;
        if (tag === 'a' && hrefAttr && /^https?:\/\//i.test(hrefAttr)) {
          seenLinks.add(hrefAttr);
          out.push('[' + ref + '] ' + kind + ' "' + label.slice(0, 60) + '" -> ' + hrefAttr.slice(0, 180));
        } else {
          out.push('[' + ref + '] ' + kind + (label ? ' "' + label.slice(0, 60) + '"' : ''));
        }
      }
      return out;
    }).catch(() => []);
    const loginDetected = await page.locator('input[type="password"]').count().then((n) => n > 0).catch(() => false);
    if (cfg.shotPath) await page.screenshot({ path: cfg.shotPath, type: 'png', timeout: 12000, animations: 'disabled' }).catch(() => {});
    await snapLive();
    const resultJson = JSON.stringify({ title, href, text, elements, log, loginDetected });
    if (cfg.resPath) fs.writeFileSync(cfg.resPath, resultJson, 'utf8');
    else process.stdout.write(resultJson);
  } finally {
    if (page) await page.close().catch(() => {});
    if (ctx) await ctx.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }
  process.exit(0);
})().catch((e) => { process.stderr.write(String(e && e.message || e)); process.exit(1); });
`.trim();
      const hostShot = shotFile ? path.resolve(dataDir, 'browser', shotFile) : null;
      const hostRes = path.resolve(dataDir, 'browser', resFile);
      let png: Buffer | null = null;
      let resRaw: string | null = null;
      let res: { output: string; code: number };
      try {
        res = await docker.exec(
          BROWSER_NAME,
          ['env', `LA_BROWSE_REQ=${payload}`, 'DISPLAY=:99', 'timeout', '-k', '5', '42', 'node', '-e', script],
          '/profiles',
          52_000,
        );
        if (hostShot) {
          try { png = fs.readFileSync(hostShot); } catch { png = null; }
        }
        try { resRaw = fs.readFileSync(hostRes, 'utf8'); } catch { resRaw = null; }
      } finally {
        if (hostShot) {
          try { fs.unlinkSync(hostShot); } catch { /* ignore */ }
        }
        try { fs.unlinkSync(hostRes); } catch { /* ignore */ }
      }
      if (res.code === 124) throw new Error('Browser tab timed out after 42s (page took too long to load or render).');
      if (res.code !== 0) throw new Error(res.output.trim() || `Browser action failed (exit ${res.code}).`);
      const parsed = JSON.parse(resRaw ?? res.output) as { title: string; href: string; text: string; elements: string[]; log: string[]; loginDetected?: boolean };
      return {
        title: parsed.title || '',
        href: parsed.href || url,
        text: parsed.text || '',
        elements: parsed.elements || [],
        log: parsed.log || [],
        png,
        loginDetected: Boolean(parsed.loginDetected),
      };
    },
  };
}

export interface ManagedBrowserOpts {
  isRunActive?: (runId: string) => boolean;
  onFrame?: (info: { url: string; title: string; persona: string; runId: string | null; at: string }) => void;
}

export class ManagedBrowser {
  private lease: Lease | null = null;
  private starting: Promise<void> | null = null;
  private configChecked = false;
  private tabQueue: Promise<void> = Promise.resolve();
  private lastUsed = 0;
  private activeTabs = 0;
  private activePersona: string | null = null;
  private activeRunId: string | null = null;
  private lastPersona: string | null = null;
  private lastRunId: string | null = null;
  private lastUrl: string | null = null;
  private lastTitle: string | null = null;
  private takenOverActive = false;
  private takeOverWaiters: Array<() => void> = [];
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private readonly driver: CdpDriver;

  constructor(
    private readonly docker: DockerCtl,
    private readonly dataDir: string,
    private readonly memory: () => MemoryBudget | null,
    private readonly hostPath: (p: string) => string = (p) => p,
    driver?: CdpDriver,
    private readonly opts?: ManagedBrowserOpts,
  ) {
    this.driver = driver ?? dockerCdpDriver(docker, dataDir);
  }

  hasLease(): boolean {
    return this.lease !== null;
  }

  private async needsConfigRecreate(): Promise<boolean> {
    if (typeof this.docker.inspect !== 'function') return false;
    const info = await this.docker.inspect(BROWSER_NAME).catch(() => null);
    const hc = (info as { HostConfig?: { PidsLimit?: number | null; Init?: boolean | null; ShmSize?: number | null } } | null)?.HostConfig;
    if (!hc) return false;
    if (typeof hc.PidsLimit === 'number' && hc.PidsLimit > 0 && hc.PidsLimit < BROWSER_PIDS_LIMIT) return true;
    if (hc.Init !== true) return true;
    if (typeof hc.ShmSize === 'number' && hc.ShmSize > 0 && hc.ShmSize < BROWSER_SHM_BYTES) return true;
    return false;
  }

  async ensure(): Promise<void> {
    if (this.starting) return this.starting;
    const state = await this.docker.containerState(BROWSER_NAME).catch(() => null);
    if (state?.state === 'running' && this.lease && this.configChecked) return;
    this.starting = (async () => {
      const memory = this.memory();
      if (!this.lease && memory) {
        const leaseBytes = browserLeaseBytes();
        const usage = await memory.usage();
        const reserve = 2 * GiB;
        if (usage.usedBytes + leaseBytes > usage.budgetBytes || leaseBytes > Math.max(0, usage.systemAvailable - reserve)) {
          throw new Error(`Browser refused: not enough free memory for its ${(leaseBytes / GiB).toFixed(1)} GB lease.`);
        }
        this.lease = await memory.admit({ kind: 'background', label: 'browser', bytes: leaseBytes, maxWaitMs: ADMIT_WAIT_MS() });
      }
      const needsRecreate = state ? await this.needsConfigRecreate() : false;
      if (state && !needsRecreate) {
        if (state.state !== 'running') await this.docker.start(state.id);
        this.configChecked = true;
        return;
      }
      if (!(await this.docker.hasImage(IMAGE()))) {
        throw new Error(`Browser image ${IMAGE()} is not built yet. Build deploy/browser/Dockerfile first, or set LA_BROWSER=headless.`);
      }
      const profilesRoot = path.resolve(this.dataDir, 'browser');
      fs.mkdirSync(profilesRoot, { recursive: true });
      await this.docker.startDetached({
        name: BROWSER_NAME,
        replace: Boolean(state),
        Image: IMAGE(),
        Labels: { 'com.local-agent.role': 'browser', 'local-agent.role': 'browser' },
        Env: ['DISPLAY=:99', 'CDP_PORT=9222', 'VNC_PORT=5900', 'NOVNC_PORT=6080'],
        network: process.env.LA_COMPOSE_PROJECT ? `${process.env.LA_COMPOSE_PROJECT}_default` : null,
        HostConfig: {
          Memory: BROWSER_MEMORY_BYTES,
          ShmSize: BROWSER_SHM_BYTES,
          NanoCpus: 1_500_000_000,
          PidsLimit: BROWSER_PIDS_LIMIT,
          Init: true,
          CapDrop: ['ALL'],
          SecurityOpt: ['no-new-privileges:true'],
          Binds: [`${this.hostPath(profilesRoot)}:/profiles`],
          RestartPolicy: { Name: 'no' },
        },
      });
      this.configChecked = true;
    })();
    try { await this.starting; } catch (error) { this.lease?.release(); this.lease = null; throw error; } finally { this.starting = null; }
    this.watchIdle();
  }

  private enqueueTab<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Browser action aborted.'));
    }
    const prev = this.tabQueue;
    let release!: () => void;
    this.tabQueue = new Promise<void>((resolve) => { release = resolve; });
    return (async () => {
      try {
        if (signal) {
          let onAbort: (() => void) | undefined;
          await Promise.race([
            prev,
            new Promise<never>((_, reject) => {
              onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('Browser action aborted.'));
              signal.addEventListener('abort', onAbort, { once: true });
            }),
          ]).finally(() => {
            if (onAbort) signal.removeEventListener('abort', onAbort);
          });
        } else {
          await prev;
        }
        if (signal?.aborted) {
          throw signal.reason instanceof Error ? signal.reason : new Error('Browser action aborted.');
        }
        return await fn();
      } finally {
        await prev.catch(() => undefined);
        release();
      }
    })();
  }

  async browse(input: {
    personaSlug: string;
    runId?: string;
    url: string;
    actions?: BrowserAction[];
    screenshot?: boolean;
    signal?: AbortSignal;
    vaultValues?: string[];
    allowPrivate?: boolean;
  }): Promise<BrowserResult> {
    const actions = input.actions ?? [];
    checkAllowedUrl(input.url, input.allowPrivate);
    for (const action of actions) {
      if (action.type === 'navigate' && action.url) checkAllowedUrl(action.url, input.allowPrivate);
      if (isPasswordAction(action)) {
        throw policyError('Refused: the agent never types passwords. Ask the owner to take over to sign in, or use request_secret.');
      }
    }

    const profileDir = personaProfileDir(this.dataDir, input.personaSlug);
    return this.enqueueTab(input.signal, async () => {
      while (this.takenOverActive) {
        await this.waitForTakeOverEnd(input.signal);
      }
      await this.ensure();
      this.lastUsed = Date.now();
      this.activeTabs += 1;
      this.activePersona = input.personaSlug;
      this.activeRunId = input.runId ?? null;
      this.lastPersona = input.personaSlug;
      if (input.runId) this.lastRunId = input.runId;
      this.lastUrl = input.url;
      const liveShotPath = path.resolve(this.dataDir, 'browser', '.last-screen.png');
      let lastMtime = (() => { try { return fs.statSync(liveShotPath).mtimeMs; } catch { return 0; } })();
      const frameWatch = this.opts?.onFrame
        ? setInterval(() => {
            try {
              const mt = fs.statSync(liveShotPath).mtimeMs;
              if (mt > lastMtime) {
                lastMtime = mt;
                this.lastUsed = Date.now();
                this.opts?.onFrame?.({
                  url: this.lastUrl || input.url,
                  title: this.lastTitle || '',
                  persona: input.personaSlug,
                  runId: input.runId ?? null,
                  at: new Date().toISOString(),
                });
              }
            } catch { /* no frame yet */ }
          }, 250)
        : null;
      frameWatch?.unref?.();
      const wantShot = Boolean(input.screenshot) || actions.some((a) => (a.type || a.action) === 'screenshot');
      try {
        let raw: BrowserResult;
        try {
          raw = await this.driver.runTab({
            profileDir,
            url: input.url,
            actions,
            screenshot: wantShot,
            signal: input.signal,
          });
        } catch (error) {
          if (isBrowserResourceError(error) && !input.signal?.aborted) {
            await this.recycle();
            await this.ensure();
            this.activePersona = input.personaSlug;
            this.activeRunId = input.runId ?? null;
            raw = await this.driver.runTab({
              profileDir,
              url: input.url,
              actions,
              screenshot: wantShot,
              signal: input.signal,
            });
          } else {
            throw error;
          }
        }
        this.lastUrl = raw.href || input.url;
        this.lastTitle = raw.title || '';
        this.opts?.onFrame?.({
          url: this.lastUrl,
          title: this.lastTitle,
          persona: input.personaSlug,
          runId: input.runId ?? null,
          at: new Date().toISOString(),
        });
        const secrets = input.vaultValues ?? [];
        return {
          ...raw,
          title: redactVaultValues(raw.title, secrets),
          href: redactVaultValues(raw.href, secrets),
          text: redactVaultValues(raw.text, secrets),
          elements: raw.elements.map((entry) => redactVaultValues(entry, secrets)),
          log: raw.log.map((entry) => redactVaultValues(entry, secrets)),
        };
      } finally {
        if (frameWatch) clearInterval(frameWatch);
        this.activeTabs = Math.max(0, this.activeTabs - 1);
        const runStillActive = Boolean(this.lastRunId && this.opts?.isRunActive?.(this.lastRunId));
        if (this.activeTabs === 0 && !runStillActive) {
          this.activePersona = null;
          this.activeRunId = null;
        }
        this.lastUsed = Date.now();
      }
    });
  }

  private waitForTakeOverEnd(signal?: AbortSignal): Promise<void> {
    if (!this.takenOverActive) return Promise.resolve();
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Browser action aborted.'));
    }
    return new Promise<void>((resolve, reject) => {
      const done = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        this.takeOverWaiters = this.takeOverWaiters.filter((w) => w !== done);
        reject(signal?.reason instanceof Error ? signal.reason : new Error('Browser action aborted.'));
      };
      this.takeOverWaiters.push(done);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** Open an interactive Chromium window on DISPLAY=:99 for noVNC Take over using the persona's profile. */
  async startInteractive(opts: { personaSlug?: string | null; url?: string | null } = {}): Promise<{ started: boolean; reason?: string; url?: string; profile?: string }> {
    this.takenOverActive = true;
    const rawSlug = this.activePersona || this.lastPersona || opts.personaSlug || 'default';
    const slug = rawSlug.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'default';
    const rawUrl = opts.url && /^https?:\/\//i.test(opts.url)
      ? opts.url
      : (this.lastUrl && /^https?:\/\//i.test(this.lastUrl) ? this.lastUrl : 'about:blank');

    if (!realBrowserEnabled() || !this.docker.available()) {
      return { started: false, reason: 'unavailable', url: rawUrl, profile: slug };
    }

    await this.ensure();
    this.lastUsed = Date.now();
    personaProfileDir(this.dataDir, slug);
    this.lastPersona = slug;
    if (rawUrl !== 'about:blank') this.lastUrl = rawUrl;

    if (typeof this.docker.exec !== 'function') {
      return { started: true, url: rawUrl, profile: slug };
    }

    const payload = Buffer.from(JSON.stringify({ profile: `/profiles/${slug}`, url: rawUrl })).toString('base64');
    const launchScript = `
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { chromium } = require('playwright');
(async () => {
  const cfg = JSON.parse(Buffer.from(process.env.LA_INTERACTIVE_REQ, 'base64').toString('utf8'));
  for (let i = 0; i < 30 && !fs.existsSync('/tmp/.X11-unix/X99'); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  const pidFile = '/profiles/.interactive-browser.pid';
  try {
    const existing = Number(fs.readFileSync(pidFile, 'utf8').trim());
    if (existing > 0) {
      process.kill(existing, 0);
      process.exit(0);
    }
  } catch {}
  try {
    const lockPath = path.join(cfg.profile, 'SingletonLock');
    const target = fs.readlinkSync(lockPath);
    const sep = target.lastIndexOf('-');
    const lockHost = sep > 0 ? target.slice(0, sep) : '';
    const lockPid = sep > 0 ? Number(target.slice(sep + 1)) : 0;
    let alive = false;
    if (lockHost === os.hostname() && lockPid > 0) {
      try { process.kill(lockPid, 0); alive = true; } catch {}
    }
    if (!alive) {
      for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
        try { fs.unlinkSync(path.join(cfg.profile, name)); } catch {}
      }
    }
  } catch {}
  const execPath = chromium.executablePath();
  const child = spawn(execPath, [
    '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
    '--no-first-run', '--no-default-browser-check',
    '--disable-crash-reporter', '--disable-breakpad',
    '--window-position=0,0', '--window-size=1280,800',
    '--user-data-dir=' + cfg.profile,
    cfg.url || 'about:blank',
  ], {
    env: { ...process.env, DISPLAY: process.env.DISPLAY || ':99' },
    detached: true,
    stdio: 'ignore',
  });
  fs.writeFileSync(pidFile, String(child.pid), 'utf8');
  child.unref();
  await new Promise((r) => setTimeout(r, 300));
  process.kill(child.pid, 0);
  process.exit(0);
})().catch((e) => { process.stderr.write(String(e && e.message || e)); process.exit(1); });
`.trim();

    const res = await this.docker.exec(
      BROWSER_NAME,
      ['env', `LA_INTERACTIVE_REQ=${payload}`, 'DISPLAY=:99', 'node', '-e', launchScript],
      '/profiles',
      15_000,
    );
    return {
      started: res.code === 0,
      reason: res.code === 0 ? undefined : (res.output.trim() || `launch-exit-${res.code}`),
      url: rawUrl,
      profile: slug,
    };
  }

  /** Close the interactive Chromium window cleanly (flushing session cookies) and unblock queued agent browse calls. */
  async stopInteractive(): Promise<void> {
    this.takenOverActive = false;
    for (const resolve of this.takeOverWaiters.splice(0)) resolve();

    if (this.docker.available() && typeof this.docker.exec === 'function') {
      const state = await this.docker.containerState(BROWSER_NAME).catch(() => null);
      if (state?.state === 'running') {
        const stopScript = `
const fs = require('node:fs');
(async () => {
  const pidFile = '/profiles/.interactive-browser.pid';
  let pid = 0;
  try { pid = Number(fs.readFileSync(pidFile, 'utf8').trim()); } catch {}
  if (pid > 0) {
    try { process.kill(-pid, 'SIGTERM'); } catch {
      try { process.kill(pid, 'SIGTERM'); } catch {}
    }
    for (let i = 0; i < 30; i++) {
      let alive = false;
      try { process.kill(pid, 0); alive = true; } catch {}
      if (!alive) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
  try { fs.unlinkSync(pidFile); } catch {}
  process.exit(0);
})();
`.trim();
        await this.docker.exec(BROWSER_NAME, ['node', '-e', stopScript], '/profiles', 10_000).catch(() => undefined);
      }
    }
    this.lastUsed = Date.now();
  }

  async recycle(): Promise<void> {
    this.configChecked = false;
    await this.docker.stop(BROWSER_NAME).catch(() => undefined);
    if (typeof this.docker.remove === 'function') {
      await this.docker.remove(BROWSER_NAME).catch(() => undefined);
    }
    this.lease?.release();
    this.lease = null;
    this.activePersona = null;
    this.activeRunId = null;
  }

  private watchIdle() {
    if (this.idleTimer) return;
    this.idleTimer = setInterval(() => {
      if (this.activeTabs === 0 && !this.takenOverActive && Date.now() - this.lastUsed > IDLE_MS()) void this.stop();
    }, 60_000);
    this.idleTimer.unref?.();
  }

  async stop() {
    this.takenOverActive = false;
    for (const resolve of this.takeOverWaiters.splice(0)) resolve();
    this.configChecked = false;
    if (this.idleTimer) { clearInterval(this.idleTimer); this.idleTimer = null; }
    await this.docker.stop(BROWSER_NAME).catch(() => undefined);
    this.lease?.release();
    this.lease = null;
    this.activePersona = null;
    this.activeRunId = null;
  }

  async status(): Promise<BrowserStatus> {
    const runStillActive = Boolean(this.lastRunId && this.opts?.isRunActive?.(this.lastRunId));
    const inFlight = this.activeTabs > 0;
    const isRunning = inFlight || runStillActive || this.takenOverActive;
    const base = {
      enabled: realBrowserEnabled(),
      image: IMAGE(),
      memoryLimitBytes: BROWSER_MEMORY_BYTES,
      lastUsedAt: this.lastUsed ? new Date(this.lastUsed).toISOString() : null,
      activePersona: isRunning ? (this.activePersona || this.lastPersona) : null,
      activeRunId: isRunning ? (this.activeRunId || this.lastRunId) : null,
      activeTabOpen: inFlight,
      interactiveOpen: this.takenOverActive,
      lastUrl: this.lastUrl,
      lastTitle: this.lastTitle,
    };
    if (!this.docker.available()) return { ...base, state: 'unavailable', memoryBytes: null, activeTabOpen: false };
    const state = await this.docker.containerState(BROWSER_NAME).catch(() => null);
    if (!state) return { ...base, state: 'missing', memoryBytes: null, activeTabOpen: false };
    if (state.state !== 'running') return { ...base, state: 'stopped', memoryBytes: null, activeTabOpen: false, activePersona: null, activeRunId: null };
    const stats = await this.docker.stats?.(BROWSER_NAME).catch(() => null);
    return { ...base, state: isRunning ? 'running' : 'idle', memoryBytes: stats?.memoryBytes ?? null };
  }
}
