import { LanguageSettings } from '../components/LanguagePicker';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { api, post } from '../lib/api';
import { errorText, toast } from '../lib/toast';
import { Appearance } from '../components/Appearance';
import { desktopNotifyAlwaysUrgent, desktopNotifyEnabled, getNotificationStatus, requestNotificationPermission, sendDesktopNotification, setDesktopNotifyAlwaysUrgent, setDesktopNotifyEnabled } from '../lib/notifications';
import { AccountCard, People, QuotaCard } from '../components/People';
import { ImageRole } from '../components/ImageRole';
import { PullModel } from '../components/PullModel';
import { EmptyState, PageHeader } from '../components/ui';
import { useUsableModels } from '../lib/models';
import { Activity, Archive, Bot, Brain, Bug, Check, Cpu, FolderGit2, Globe, KeyRound, Palette, RefreshCw, ScrollText, Search, Server, ShieldCheck, Users, type LucideIcon, Languages } from 'lucide-react';
import { useWorkspaces } from '../components/PersonaPanel';
import { Face, type FaceAgent } from '../components/Face';
import { t as tr } from '../i18n';
import { UpdatesBlock } from '../components/Updates';

interface Secret { id: string; name: string; handle: string; scope: string; revokedAt: string | null }
interface Audit { id: number; action: string; actor: string; createdAt: string }
interface SecretRequest { id: string; name: string; reason: string; status: string; createdAt: string }
interface SettingsShape { codeApproval: string; geminiTier: string; sandbox: string; autoResume: boolean; personaAutoStart?: boolean; approvalForDestructive: boolean; approvalMode?: string; readOnly?: boolean; dailyTokenLimit?: number | null; killSwitch?: boolean; searxngUrl?: string; browserEngine?: 'auto' | 'obscura' | 'chromium' }
interface ProviderItem { id: string; kind: string; name: string; baseUrl: string | null; enabled: boolean }
interface ModelItem { id: string; name: string; apiName: string; local: boolean; enabled: boolean; providerId: string; parameterSize?: string | null; practicalBudget?: number }
interface AutoRoleRow { role: string; wanted: string; modelName?: string; providerName?: string; fallback: boolean; available: boolean; note: string }
interface AutoRoles { ok: boolean; detail: string; roles: AutoRoleRow[] }
interface VpnStatusShape { configured: boolean; mode: 'wireguard' | 'proxy' | null; running: boolean; proxyReady: boolean; ip: string | null; country: string | null; org: string | null; error: string | null }
function autoRoleLabel(role: string) {
  if (role === 'fast') return tr('Fast');
  if (role === 'main') return tr('Main');
  if (role === 'coder') return tr('Coder');
  if (role === 'thinking') return tr('Thinking');
  if (role === 'cloud') return tr('Cloud');
  return role;
}

interface Def { id: string; label: string; icon: LucideIcon; blurb: string; words: string; owner?: boolean; group: 'General' | 'Admin' }
/** One page, in this order. Old deep links (#models, #setup, #vault, #policy, #backups…) land on the matching section. */
const SECTIONS: Def[] = [
  { id: 'appearance', group: 'General', label: tr('Appearance'), icon: Palette, blurb: tr('Theme, font, bubbles and wallpaper for your account.'), words: 'theme dark light font wallpaper color bubbles density accent notifications notify windows alert toast' },
  { id: 'language', group: 'General', label: tr('Language'), icon: Languages, blurb: tr('Interface language and Hebrew polishing.'), words: 'language hebrew עברית english rtl locale translate' },
  { id: 'system', group: 'General', label: tr('System'), icon: Cpu, blurb: tr('Models, Ollama pulls, llama-server, SearXNG web search, and image generation.'), words: 'system models ollama llama-server pull refresh searxng search url gemini image limits quota tier setup auto roles fast coder main' },
  { id: 'personas', group: 'General', label: tr('Personas'), icon: Bot, blurb: tr('Who you talk to. Edit one from the chat with its name.'), words: 'personas agents prompt instructions tools skills face voice' },
  { id: 'brain', group: 'General', label: tr('Brain & Taste'), icon: Brain, blurb: tr('Shared USER.md, TASTE.md, LESSONS.md, GOALS.md, HEARTBEAT.md and AUTONOMY.md used across personas and proactive runs.'), words: 'brain taste user lessons goals heartbeat autonomy proactive monitor memory preferences quality standards' },
  { id: 'workspaces', group: 'General', label: tr('Workspaces'), icon: FolderGit2, blurb: tr('Folders and repos chats can attach.'), words: 'workspaces folders repos git clone sets' },
  { id: 'data', group: 'General', label: tr('Data'), icon: Archive, blurb: tr('Your account, backups and exports.'), words: 'backups snapshot restore export password account diagnostics' },
  { id: 'updates', group: 'General', label: tr('About & updates'), icon: RefreshCw, blurb: tr('App and server versions. Check for a new Windows app.'), words: 'about version update updates upgrade check download release installer apk windows desktop' },
  { id: 'people', group: 'Admin', owner: true, label: tr('People'), icon: Users, blurb: tr('Member accounts and what they may use.'), words: 'members accounts users invite quota' },
  { id: 'health', group: 'Admin', owner: true, label: tr('Health'), icon: Activity, blurb: tr('Ollama, Docker, SearXNG, RAM budget and the rest.'), words: 'ollama docker searxng ram memory status doctor' },
  { id: 'policy', group: 'Admin', owner: true, label: tr('Safety & limits'), icon: ShieldCheck, blurb: tr('Approvals, read-only mode, the kill switch and token caps.'), words: 'approvals read-only kill switch tokens caps limits safety emergency gemini tier' },
  { id: 'vault', group: 'Admin', owner: true, label: tr('Secrets'), icon: KeyRound, blurb: tr('API keys, encrypted with AES-256-GCM. Models only see handles.'), words: 'keys api gemini openrouter secrets token github' },
  { id: 'audit', group: 'Admin', owner: true, label: tr('Audit log'), icon: ScrollText, blurb: tr('Who changed what, newest first.'), words: 'history log changes' },
  { id: 'debug', group: 'Admin', owner: true, label: tr('Debug'), icon: Bug, blurb: tr('Logs, run inspector and diagnostics. Nothing leaves this machine.'), words: 'logs inspector replay tool test diagnostics' },
  { id: 'remote', group: 'Admin', owner: true, label: tr('Remote access'), icon: Globe, blurb: tr('Reach this box from your phone or laptop.'), words: 'tailscale phone lan network access cloudflare' },
];
const ALIASES: Record<string, string> = { about: 'updates', version: 'updates', backups: 'data', account: 'data', models: 'system', setup: 'system', quota: 'system', images: 'system', searxng: 'system', taste: 'brain', memory: 'brain', lessons: 'brain', goals: 'brain', heartbeat: 'brain', autonomy: 'brain' };

/** Autosave feedback: a "Saved" tick in the header for a moment after any change lands. */
function useSavedTick() {
  const [state, setState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const flash = () => { setState('saved'); if (timer.current) clearTimeout(timer.current); timer.current = setTimeout(() => setState('idle'), 2200); };
    window.addEventListener('la:saved', flash);
    return () => window.removeEventListener('la:saved', flash);
  }, []);
  return {
    state,
    track: async <T,>(work: Promise<T>): Promise<T> => {
      setState('saving');
      try { const result = await work; setState('saved'); if (timer.current) clearTimeout(timer.current); timer.current = setTimeout(() => setState('idle'), 2200); return result; }
      catch (error) { setState('idle'); toast((error as Error).message, 'error'); throw error; }
    },
  };
}
function SavedTick({ state }: { state: 'idle' | 'saving' | 'saved' }) {
  return <span className="saved-tick page-tick" aria-live="polite">{state === 'saving' ? tr('Saving…') : state === 'saved' ? <><Check size={14} aria-hidden />{' '}{tr('Saved')}</> : ''}</span>;
}

function SettingsPage({ owner, children }: { owner: boolean; children: (show: (id: string) => boolean, track: ReturnType<typeof useSavedTick>['track']) => ReactNode }) {
  const [find, setFind] = useState('');
  const saved = useSavedTick();
  const location = useLocation();
  const defs = SECTIONS.filter((def) => owner || !def.owner);
  const match = (def: Def) => !find.trim() || find.trim().toLowerCase().split(/\s+/).every((word) => `${def.label} ${def.blurb} ${def.words}`.toLowerCase().includes(word));
  const visible = defs.filter(match);
  const show = (id: string) => visible.some((def) => def.id === id);
  const [active, setActive] = useState(defs[0]!.id);
  // Deep links: #vault, #policy, #backups… scroll to their section (also after in-app navigation).
  useEffect(() => {
    const raw = location.hash.replace('#', '');
    if (!raw) return;
    const id = ALIASES[raw] ?? raw;
    setFind('');
    const go = () => { const el = document.getElementById(raw) ?? document.getElementById(`s-${id}`); if (el) { el.scrollIntoView({ block: 'start' }); setActive(id); } };
    const t = setTimeout(go, 60); const t2 = setTimeout(go, 600);
    return () => { clearTimeout(t); clearTimeout(t2); };
  }, [location.hash]);
  // Highlight the section in view.
  useEffect(() => {
    const scroller = document.querySelector('.page.settings-page');
    if (!scroller) return;
    const onScroll = () => {
      let current = visible[0]?.id;
      for (const def of visible) { const el = document.getElementById(`s-${def.id}`); if (el && el.getBoundingClientRect().top < 160) current = def.id; }
      if (current) setActive(current);
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => scroller.removeEventListener('scroll', onScroll);
  }, [visible.map((def) => def.id).join()]);
  return (
    <div className="page settings-page">
      <PageHeader title={tr('Settings')} description={tr('Everything on one page. Changes save as you make them.')} actions={<SavedTick state={saved.state} />} />
      <div className="settings-one">
        <nav className="settings-nav" aria-label={tr('Settings sections')}>
          <input type="search" className="settings-find" placeholder={tr('Search settings')} aria-label={tr('Search settings')} value={find} onChange={(event) => setFind(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Escape') setFind(''); if (event.key === 'Enter' && visible[0]) document.getElementById(`s-${visible[0].id}`)?.scrollIntoView({ block: 'start' }); }} />
          {(['General', 'Admin'] as const).map((group) => {
            const items = visible.filter((def) => def.group === group);
            if (!items.length) return null;
            return (
              <div key={group}>
                {owner && <span className="nav-heading">{group === 'Admin' ? tr('Admin (owner only)') : tr('General')}</span>}
                {items.map((def) => (
                  <a key={def.id} href={`#${def.id}`} onClick={(event) => { event.preventDefault(); document.getElementById(`s-${def.id}`)?.scrollIntoView({ block: 'start', behavior: 'smooth' }); setActive(def.id); window.history.replaceState(window.history.state, '', `#${def.id}`); }} className={active === def.id ? 'on' : undefined} aria-current={active === def.id ? 'true' : undefined}><def.icon size={15} aria-hidden /> {def.label}</a>
                ))}
              </div>
            );
          })}
          {visible.length === 0 && <p className="faint settings-none">{tr('Nothing matches “')}{find}”.</p>}
        </nav>
        <div className="settings-flow">
          {children(show, saved.track)}
        </div>
      </div>
    </div>
  );
}

function Block({ id, children }: { id: string; children: ReactNode }) {
  const def = SECTIONS.find((item) => item.id === id)!;
  return (
    <section className="settings-block" id={`s-${id}`} aria-labelledby={`s-${id}-title`}>
      <h2 id={`s-${id}-title`}><def.icon size={17} aria-hidden /> {def.label}</h2>
      <p className="faint page-sub">{def.blurb}</p>
      {children}
    </section>
  );
}

function PersonasBlock() {
  const [agents, setAgents] = useState<(FaceAgent & { id: string; name: string; title?: string; hidden?: boolean })[] | null>(null);
  useEffect(() => { api<{ agents: (FaceAgent & { id: string; name: string; title?: string })[] }>('/api/agents').then((data) => setAgents(data.agents)).catch(() => setAgents([])); }, []);
  if (!agents) return <div className="skeleton-lines"><span /><span /></div>;
  if (!agents.length) return <EmptyState icon={Bot} title={tr('No personas yet')} action={<Link className="btn primary" to="/agents?new=1">{tr('New persona')}</Link>}>{tr('A persona is a name, a model and the tools it may use.')}</EmptyState>;
  return (
    <div className="item-list">
      {agents.map((agent) => (
        <div key={agent.id} className="item-row">
          <Face agent={agent} size={28} />
          <span className="grow"><strong>{agent.name}</strong><span className="faint">{agent.title || (agent.hidden ? tr('hidden from the sidebar') : 'persona')}</span></span>
          <Link className="btn small ghost" to={`/?persona=${agent.id}`}>{tr('Chat')}</Link>
          <Link className="btn small" to={`/agents?edit=${agent.id}`}>{tr('Edit')}</Link>
        </div>
      ))}
      <div className="row" style={{ marginTop: 8 }}><Link className="btn small ghost" to="/agents?new=1">{tr('New persona')}</Link><Link className="btn small ghost" to="/agents">{tr('Manage personas')}</Link></div>
    </div>
  );
}

interface BrainFileRow { kind: 'user' | 'taste' | 'lessons' | 'goals' | 'heartbeat' | 'autonomy'; title: string; filename: string; cap: number; content: string }
interface HeartbeatStatusShape { enabled: boolean; intervalMinutes: number; decisionTier: 'observe' | 'draft' | 'act'; running: boolean; lastCheckAt: string | null; lastOutcome: string; lastActionAt: string | null; lastSummary: string | null; lastRunId: string | null; nextCheckAt: string | null }

function BrainBlock({ owner = false }: { owner?: boolean }) {
  const [files, setFiles] = useState<BrainFileRow[] | null>(null);
  const [hb, setHb] = useState<HeartbeatStatusShape | null>(null);
  const [checking, setChecking] = useState(false);
  const timers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  useEffect(() => {
    api<{ files: BrainFileRow[] }>('/api/brain').then((data) => setFiles(data.files)).catch(() => setFiles([]));
    if (owner) api<HeartbeatStatusShape>('/api/heartbeat/status').then(setHb).catch(() => undefined);
  }, [owner]);

  const update = (kind: BrainFileRow['kind'], content: string) => {
    setFiles((rows) => rows?.map((row) => (row.kind === kind ? { ...row, content } : row)) ?? rows);
    if (timers.current[kind]) clearTimeout(timers.current[kind]);
    timers.current[kind] = setTimeout(async () => {
      try {
        await api(`/api/brain/${kind}`, { method: 'PUT', body: JSON.stringify({ content }) });
        window.dispatchEvent(new Event('la:saved'));
      } catch (error) {
        toast(errorText(error), 'error');
      }
    }, 800);
  };

  const patchHeartbeat = async (patch: Partial<Pick<HeartbeatStatusShape, 'enabled' | 'intervalMinutes' | 'decisionTier'>>) => {
    if (!hb) return;
    setHb({ ...hb, ...patch });
    try {
      await api('/api/settings', { method: 'PATCH', body: JSON.stringify({ heartbeat: patch }) });
      const fresh = await api<HeartbeatStatusShape>('/api/heartbeat/status');
      setHb(fresh);
      window.dispatchEvent(new Event('la:saved'));
    } catch (error) {
      toast(errorText(error), 'error');
    }
  };

  const runHeartbeatNow = async () => {
    setChecking(true);
    try {
      const fresh = await post<HeartbeatStatusShape>('/api/heartbeat/run', {});
      setHb(fresh);
      toast(`${tr('Heartbeat')}: ${fresh.lastOutcome}${fresh.lastSummary ? ` — ${fresh.lastSummary}` : ''}`, 'ok');
    } catch (error) {
      toast(errorText(error), 'error');
    } finally {
      setChecking(false);
    }
  };

  if (!files) return <div className="skeleton-lines"><span /><span /></div>;
  return (
    <>
      {owner && hb && (
        <div className="card" id="heartbeat-controls" style={{ marginBottom: 12 }}>
          <div className="card-head">
            <h3>{tr('Proactive Heartbeat')}</h3>
            <button className="btn small" type="button" disabled={checking || hb.running} onClick={() => void runHeartbeatNow()}>
              {checking || hb.running ? tr('Checking…') : tr('Run check now')}
            </button>
          </div>
          <label className="field toggle-field">
            <span>{tr('Enable idle Heartbeat monitor (runs only when GPU and sessions are idle)')}</span>
            <input type="checkbox" role="switch" checked={hb.enabled} onChange={(e) => void patchHeartbeat({ enabled: e.target.checked })} />
          </label>
          <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
            <label className="field" style={{ flex: '1 1 180px' }}>
              <span>{tr('Check interval')}</span>
              <select value={hb.intervalMinutes} onChange={(e) => void patchHeartbeat({ intervalMinutes: Number(e.target.value) })}>
                <option value={15}>{tr('Every 15 minutes')}</option>
                <option value={30}>{tr('Every 30 minutes')}</option>
                <option value={45}>{tr('Every 45 minutes')}</option>
                <option value={60}>{tr('Every 60 minutes')}</option>
                <option value={120}>{tr('Every 2 hours')}</option>
              </select>
            </label>
            <label className="field" style={{ flex: '2 1 260px' }}>
              <span>{tr('Decision tier')}</span>
              <select value={hb.decisionTier} onChange={(e) => void patchHeartbeat({ decisionTier: e.target.value as HeartbeatStatusShape['decisionTier'] })}>
                <option value="observe">{tr('Observe: monitor only & push alerts')}</option>
                <option value="draft">{tr('Draft: research, prepare branches/drafts & notify')}</option>
                <option value="act">{tr('Act: execute safe goals per AUTONOMY.md & notify')}</option>
              </select>
            </label>
          </div>
          <p className="faint mono" style={{ marginBottom: 0 }}>
            {tr('Last check')}: {hb.lastOutcome}{hb.lastCheckAt ? ` · ${hb.lastCheckAt.slice(0, 19).replace('T', ' ')}` : ''}{hb.lastSummary ? ` — ${hb.lastSummary}` : ''}
          </p>
        </div>
      )}
      <div className="card" id="brain">
        {files.map((file) => {
          const placeholder = file.kind === 'user'
            ? tr('Who you are, your hardware, environment, and communication preferences')
            : file.kind === 'taste'
              ? tr('Quality standards the Critic checks before finishing (e.g. uncluttered UIs, verify live endpoints, release APKs only)')
              : file.kind === 'lessons'
                ? tr('Pitfalls and lessons captured automatically across runs')
                : file.kind === 'goals'
                  ? tr('Standing goals, active projects, and topics to research or improve when idle')
                  : file.kind === 'heartbeat'
                    ? tr('Periodic watch items (e.g. check price/stock changes, repo CI, container health)')
                    : tr('Action tiers: what to do automatically, what to notify about, and what always needs approval');
          return (
            <label key={file.kind} className="field memory-field">
              <span className="row">
                <strong className="grow mono">{file.filename}</strong>
                <span className={file.content.length > file.cap ? 'faint mono over' : 'faint mono'}>{file.content.length}/{file.cap}</span>
              </span>
              <textarea
                rows={file.kind === 'lessons' || file.kind === 'goals' ? 5 : 4}
                value={file.content}
                maxLength={file.cap}
                placeholder={placeholder}
                onChange={(event) => update(file.kind, event.target.value)}
              />
            </label>
          );
        })}
      </div>
    </>
  );
}

function WorkspacesBlock() {
  const ws = useWorkspaces();
  return (
    <>
      {ws.workspaces.length === 0 ? <EmptyState icon={FolderGit2} title={tr('No workspaces yet')} action={<Link className="btn" to="/">{tr('Add one from a chat')}</Link>}>{tr('Attach a folder or repo from the strip at the top of any chat.')}</EmptyState> : (
        <div className="item-list">
          {ws.workspaces.map((row) => (
            <div key={row.id} className="item-row"><span className={row.dirty ? 'dot warn' : 'dot ok'} aria-hidden /><span className="grow"><strong>{row.label}</strong><span className="faint mono">{row.kind === 'repo' ? `${row.branch || 'detached'} · ` : tr('folder · ')}{row.path}</span></span>
              <a className="btn small ghost" href={`/workspace?root=${encodeURIComponent(row.id)}`}>{tr('Open')}</a></div>
          ))}
        </div>
      )}
      <p className="faint" style={{ marginTop: 8 }}>{tr('Each chat keeps its own workspaces. A persona\'s default sets pre-fill its new chats (set them in the persona panel).')}{' '}{ws.sets.length ? tr('Sets: {0}.', [ws.sets.map((set) => set.name).join(', ')]) : ''}</p>
    </>
  );
}

function SystemBlock({ owner, settings, patchSettings }: { owner: boolean; settings: SettingsShape | null; patchSettings?: (body: Record<string, unknown>) => Promise<void> }) {
  const usable = useUsableModels();
  const [providers, setProviders] = useState<ProviderItem[]>([]);
  const [allModels, setAllModels] = useState<ModelItem[]>([]);
  const [autoRoles, setAutoRoles] = useState<AutoRoles | null>(null);
  const [resident, setResident] = useState<string[]>([]);
  const [llamaUrl, setLlamaUrl] = useState('http://host.docker.internal:8080/v1');
  const [savingLlama, setSavingLlama] = useState(false);
  const [searxUrl, setSearxUrl] = useState('');
  const [searxNote, setSearxNote] = useState('');
  const [testingSearx, setTestingSearx] = useState(false);
  const [sysInfo, setSysInfo] = useState<{ version: string; commit: string | null; backupsCount: number; inDocker: boolean } | null>(null);
  const [vpnStatus, setVpnStatus] = useState<VpnStatusShape | null>(null);
  const [vpnMode, setVpnMode] = useState<'wireguard' | 'proxy'>('wireguard');
  const [vpnConf, setVpnConf] = useState('');
  const [vpnProxyUrl, setVpnProxyUrl] = useState('');
  const [vpnBusy, setVpnBusy] = useState(false);
  const [obscuraInfo, setObscuraInfo] = useState<{ available: boolean; binary: string | null } | null>(null);

  const loadVpn = (check = false) => {
    if (!owner) return;
    void api<VpnStatusShape>(`/api/vpn${check ? '?check=1' : ''}`).then((s) => {
      setVpnStatus(s);
      if (s.mode) setVpnMode(s.mode);
    }).catch(() => undefined);
  };

  useEffect(() => {
    if (settings?.searxngUrl !== undefined) setSearxUrl(settings.searxngUrl || '');
  }, [settings?.searxngUrl]);

  const loadModels = () => {
    if (!owner) return;
    void api<{ models: ModelItem[]; providers: ProviderItem[]; resident: string[]; autoRoles?: AutoRoles | null }>('/api/models').then((data) => {
      setAllModels(data.models || []);
      setProviders(data.providers || []);
      setResident(data.resident || []);
      setAutoRoles(data.autoRoles ?? null);
      const llama = (data.providers || []).find((p) => p.id === 'prov_llama');
      if (llama?.baseUrl) setLlamaUrl(llama.baseUrl);
    }).catch(() => undefined);
  };

  useEffect(() => {
    loadModels();
    loadVpn(false);
    if (owner) {
      void api<{ version: string; commit: string | null; backupsCount: number; inDocker: boolean }>('/api/system/update-status').then(setSysInfo).catch(() => undefined);
      void api<{ obscura?: { available: boolean; binary: string | null } }>('/api/browser').then((d) => {
        if (d.obscura) setObscuraInfo(d.obscura);
      }).catch(() => undefined);
    }
  }, [owner]);

  const count = usable.models.local.length + usable.models.cloud.filter((m) => !m.disabled).length;
  const localModels = allModels.filter((m) => m.local && m.enabled && m.providerId !== 'prov_rehearsal');

  return (
    <>
      <div className="card">
        <div className="card-head">
          <div>
            <h3>{tr('Models')}</h3>
            <p className="faint">{usable.loaded ? (count ? tr('{0} model{1} ready', [count, count === 1 ? '' : 's']) : tr('No model yet')) : tr('Checking…')}{usable.models.geminiConnected ? tr(' · Gemini connected') : ''}</p>
          </div>
          {owner && (
            <button className="btn small" disabled={usable.refreshing} onClick={async () => { await usable.refresh(); loadModels(); }}>
              <RefreshCw size={14} className={usable.refreshing ? 'spin' : undefined} aria-hidden />{' '}{usable.refreshing ? tr('Refreshing…') : tr('Refresh models')}
            </button>
          )}
        </div>
        {owner && (
          <>
            <div style={{ marginBottom: 12 }}>
              <PullModel suggestion="gpt-oss:20b" onDone={() => { void usable.refresh().then(loadModels); }} />
            </div>
            {localModels.length > 0 && (
              <div className="item-list" style={{ marginBottom: 12 }}>
                {localModels.map((model) => {
                  const prov = providers.find((p) => p.id === model.providerId);
                  const loadedNow = resident.includes(model.apiName) || resident.includes(model.name);
                  return (
                    <div key={model.id} className="item-row">
                      <span className={loadedNow ? 'dot ok' : 'dot'} aria-hidden />
                      <span className="grow">
                        <strong>{model.name}</strong>
                        <span className="faint mono">
                          {prov?.name || 'Local'}{model.parameterSize ? ` · ${model.parameterSize}` : ''}{model.practicalBudget ? ` · ${Math.round(model.practicalBudget / 1024)}K ctx` : ''}{loadedNow ? ' · loaded' : ''}
                        </span>
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
            {autoRoles && autoRoles.roles.length > 0 && (
              <div style={{ marginBottom: 12 }}>
                <h4>{tr('Auto roles')}</h4>
                <p className="faint">{tr('How Auto picks a model for each role. If a configured model is missing, Auto uses the best installed one instead.')}</p>
                <div className="item-list">
                  {autoRoles.roles.map((row) => (
                    <div key={row.role} className="item-row">
                      <span className={row.available ? (row.fallback ? 'dot warn' : 'dot ok') : 'dot bad'} aria-hidden />
                      <span className="grow">
                        <strong>{autoRoleLabel(row.role)}</strong>
                        <span className="faint">
                          {row.available
                            ? `${row.modelName || ''}${row.providerName ? ` · ${row.providerName}` : ''}`
                            : tr('No usable model')}
                          {row.note ? ` — ${row.note}` : ''}
                        </span>
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
        {owner && settings && patchSettings && (
          <label className="field settings-line"><span>{tr('Gemini tier')}</span>
            <select value={settings.geminiTier} onChange={(event) => void patchSettings({ geminiTier: event.target.value })}>
              <option value="free">{tr('Free tier (respect the documented limits)')}</option>
              <option value="paid">{tr('Paid (Argon and Pro become eligible)')}</option>
            </select>
          </label>
        )}
      </div>

      {owner && (
        <div className="card">
          <h3><Server size={15} aria-hidden />{' '}{tr('llama-server (OpenAI-compatible provider)')}</h3>
          <p className="faint">{tr('Connect a local llama-server instance (with DFlash2 draft sidecar under /opt/llama-server). Inside Docker use http://host.docker.internal:8080/v1; natively use http://127.0.0.1:8080/v1.')}</p>
          <form className="row" onSubmit={async (e) => {
            e.preventDefault();
            if (!llamaUrl.trim()) return;
            setSavingLlama(true);
            try {
              await post('/api/providers', { id: 'prov_llama', name: 'llama-server', kind: 'openai_compat', baseUrl: llamaUrl.trim(), enabled: true });
              await usable.refresh();
              loadModels();
              toast(tr('llama-server saved and scanned.'), 'ok');
            } catch (error) { toast((error as Error).message, 'error'); } finally { setSavingLlama(false); }
          }}>
            <input className="mono grow" type="url" value={llamaUrl} onChange={(e) => setLlamaUrl(e.target.value)} placeholder="http://127.0.0.1:8080/v1" aria-label={tr('llama-server base URL')} />
            <button className="btn primary small" disabled={savingLlama}>{savingLlama ? tr('Connecting…') : tr('Save & scan')}</button>
          </form>
        </div>
      )}

      {owner && settings && patchSettings && (
        <div className="card">
          <h3><Search size={15} aria-hidden />{' '}{tr('SearXNG web search URL')}</h3>
          <p className="faint">{tr('Inside Docker bridge networking use http://local-agent-searxng:8080 or http://host.docker.internal:8088 (never 127.0.0.1). Leave blank to auto-detect.')}</p>
          <div className="row">
            <input className="mono grow" type="url" value={searxUrl} onChange={(e) => setSearxUrl(e.target.value)} placeholder="http://local-agent-searxng:8080" aria-label={tr('SearXNG URL')} />
            <button type="button" className="btn small" onClick={() => void patchSettings({ searxngUrl: searxUrl.trim() })}>{tr('Save')}</button>
            <button type="button" className="btn ghost small" disabled={testingSearx} onClick={async () => {
              setTestingSearx(true); setSearxNote('');
              try {
                const res = await post<{ ok: boolean; url: string | null; detail: string }>('/api/settings/searxng/test', { url: searxUrl.trim() });
                setSearxNote(res.detail);
                if (res.ok && res.url) {
                  setSearxUrl(res.url);
                  await patchSettings({ searxngUrl: res.url });
                  toast(res.detail, 'ok');
                } else toast(res.detail, 'error');
              } catch (error) { toast((error as Error).message, 'error'); } finally { setTestingSearx(false); }
            }}>{testingSearx ? tr('Testing…') : tr('Auto-detect & test')}</button>
          </div>
          {searxNote && <p className="faint" style={{ marginTop: 6 }}>{searxNote}</p>}
        </div>
      )}

      <ImageRole />

      {owner && settings && patchSettings && (
        <div className="card" id="browser-engine">
          <div className="card-head">
            <h3><Globe size={15} aria-hidden />{' '}{tr('Browser engine')}</h3>
            {obscuraInfo && (
              <span className={`badge ${obscuraInfo.available ? 'ok' : 'warn'}`}>
                {obscuraInfo.available ? tr('Obscura ready') : tr('Obscura unavailable — using Chromium')}
              </span>
            )}
          </div>
          <label className="field settings-line"><span>{tr('Browser engine')}</span>
            <select value={settings.browserEngine ?? 'auto'} onChange={(event) => void patchSettings({ browserEngine: event.target.value })}>
              <option value="auto">{tr('Auto (Obscura fast / RAM-aware, Chromium fallback)')}</option>
              <option value="obscura">{tr('Obscura (fast, ~35 MB RAM)')}</option>
              <option value="chromium">{tr('Chromium (full visual & Live Computer)')}</option>
            </select>
          </label>
        </div>
      )}

      {owner && (
        <div className="card" id="vpn">
          <div className="card-head">
            <h3><Globe size={15} aria-hidden />{' '}{tr('Agent VPN')}</h3>
            {vpnStatus && (
              <span className={`badge ${vpnStatus.running && vpnStatus.proxyReady ? 'ok' : vpnStatus.configured ? 'warn' : ''}`}>
                {vpnStatus.running && vpnStatus.proxyReady
                  ? (vpnStatus.ip ? `${tr('Connected')} · ${vpnStatus.ip}${vpnStatus.country ? ` (${vpnStatus.country})` : ''}` : tr('Connected'))
                  : vpnStatus.configured ? tr('Stopped') : tr('Not configured')}
              </span>
            )}
          </div>
          <p className="faint">{tr('Runs in an isolated sidecar (la-vpn). Only the vpn tool and shell/browse calls with use_vpn=true route through it — local models, SearXNG, and LAN access stay untouched.')}</p>
          <div className="row" style={{ marginBottom: 8 }}>
            <button type="button" className={vpnMode === 'wireguard' ? 'btn small primary' : 'btn small ghost'} onClick={() => setVpnMode('wireguard')}>{tr('WireGuard .conf')}</button>
            <button type="button" className={vpnMode === 'proxy' ? 'btn small primary' : 'btn small ghost'} onClick={() => setVpnMode('proxy')}>{tr('HTTP Proxy URL')}</button>
          </div>
          {vpnMode === 'wireguard' ? (
            <textarea
              className="mono"
              rows={5}
              value={vpnConf}
              onChange={(e) => setVpnConf(e.target.value)}
              placeholder={'[Interface]\nPrivateKey = ...\nAddress = 10.2.0.2/32\n\n[Peer]\nPublicKey = ...\nEndpoint = 1.2.3.4:51820'}
              aria-label={tr('WireGuard configuration')}
              style={{ width: '100%', fontFamily: 'var(--mono)' }}
            />
          ) : (
            <input
              className="mono"
              type="url"
              value={vpnProxyUrl}
              onChange={(e) => setVpnProxyUrl(e.target.value)}
              placeholder="http://user:pass@proxy-host:8080"
              aria-label={tr('HTTP proxy URL')}
              style={{ width: '100%' }}
            />
          )}
          <div className="row wrap" style={{ marginTop: 10 }}>
            <button
              type="button"
              className="btn primary small"
              disabled={vpnBusy || (vpnMode === 'wireguard' ? (!vpnConf.trim() && !(vpnStatus?.configured && vpnStatus.mode === 'wireguard')) : !vpnProxyUrl.trim())}
              onClick={async () => {
                setVpnBusy(true);
                try {
                  const body = vpnMode === 'wireguard'
                    ? (vpnConf.trim() ? { mode: 'wireguard', config: vpnConf.trim() } : { mode: 'wireguard' })
                    : { mode: 'proxy', proxyUrl: vpnProxyUrl.trim() };
                  const next = await post<VpnStatusShape>('/api/vpn', body);
                  setVpnStatus(next);
                  setVpnConf('');
                  setVpnProxyUrl('');
                  toast(next.ip ? tr('VPN connected ({0}).', [next.ip]) : tr('VPN saved.'), next.error ? 'info' : 'ok');
                } catch (err) { toast(errorText(err), 'error'); } finally { setVpnBusy(false); }
              }}
            >
              {vpnBusy ? tr('Connecting…') : tr('Save & Connect')}
            </button>
            <button
              type="button"
              className="btn small"
              disabled={vpnBusy || !vpnStatus?.configured}
              onClick={async () => {
                setVpnBusy(true);
                try {
                  const next = await api<VpnStatusShape>('/api/vpn?check=1');
                  setVpnStatus(next);
                  if (next.ip) toast(`${next.ip}${next.country ? ` (${next.country})` : ''}`, 'ok');
                  else if (next.error) toast(next.error, 'error');
                } catch (err) { toast(errorText(err), 'error'); } finally { setVpnBusy(false); }
              }}
            >
              {tr('Check IP')}
            </button>
            {vpnStatus?.running && vpnStatus.mode === 'wireguard' && (
              <button
                type="button"
                className="btn ghost small"
                disabled={vpnBusy}
                onClick={async () => {
                  setVpnBusy(true);
                  try {
                    const next = await post<VpnStatusShape>('/api/vpn/stop', {});
                    setVpnStatus(next);
                    toast(tr('VPN stopped.'), 'info');
                  } catch (err) { toast(errorText(err), 'error'); } finally { setVpnBusy(false); }
                }}
              >
                {tr('Stop')}
              </button>
            )}
            {vpnStatus?.configured && (
              <button
                type="button"
                className="btn ghost danger small"
                disabled={vpnBusy}
                onClick={async () => {
                  setVpnBusy(true);
                  try {
                    const next = await api<VpnStatusShape>('/api/vpn', { method: 'DELETE' });
                    setVpnStatus(next);
                    setVpnConf('');
                    setVpnProxyUrl('');
                    toast(tr('VPN cleared.'), 'info');
                  } catch (err) { toast(errorText(err), 'error'); } finally { setVpnBusy(false); }
                }}
              >
                {tr('Clear')}
              </button>
            )}
          </div>
          {vpnStatus?.error && <p className="faint" style={{ marginTop: 6 }}>{vpnStatus.error}</p>}
        </div>
      )}

      {sysInfo && (
        <p className="faint mono" style={{ marginTop: 8 }}>
          v{sysInfo.version}{sysInfo.commit ? ` (${sysInfo.commit})` : ''} · {sysInfo.inDocker ? 'Docker' : 'Native'} · {sysInfo.backupsCount} backup{sysInfo.backupsCount === 1 ? '' : 's'}
        </p>
      )}
      {!owner && <QuotaCard />}
    </>
  );
}

export function Settings({ role = 'owner' }: { role?: 'owner' | 'member' }) {
  if (role === 'member') {
    return (
      <SettingsPage owner={false}>
        {(show) => <>
          {show('appearance') && <Block id="appearance"><Appearance /><NotificationsCard /></Block>}
          {show('language') && <Block id="language"><LanguageSettings /></Block>}
          {show('system') && <Block id="system"><SystemBlock owner={false} settings={null} /></Block>}
          {show('personas') && <Block id="personas"><PersonasBlock /></Block>}
          {show('brain') && <Block id="brain"><BrainBlock /></Block>}
          {show('workspaces') && <Block id="workspaces"><WorkspacesBlock /></Block>}
          {show('data') && <Block id="data"><AccountCard /></Block>}
          {show('updates') && <Block id="updates"><UpdatesBlock /></Block>}
        </>}
      </SettingsPage>
    );
  }
  return <OwnerSettings />;
}

function NotificationsCard() {
  const [enabled, setEnabled] = useState(() => desktopNotifyEnabled());
  const [alwaysUrgent, setAlwaysUrgent] = useState(() => desktopNotifyAlwaysUrgent());
  const [status, setStatus] = useState<Awaited<ReturnType<typeof getNotificationStatus>> | null>(null);
  useEffect(() => { void getNotificationStatus().then(setStatus); }, [enabled]);
  return (
    <div className="card">
      <h3>{tr('Desktop notifications')}</h3>
      <label className="check">
        <input
          type="checkbox"
          checked={enabled}
          onChange={async (e) => {
            const on = e.target.checked;
            setEnabled(on);
            setDesktopNotifyEnabled(on);
            if (on) {
              const perm = await requestNotificationPermission();
              if (perm === 'denied') toast(tr('Notifications are blocked in browser settings.'), 'error');
              void getNotificationStatus().then(setStatus);
            }
          }}
        />
        <span>{tr('Notify on Windows when an agent needs approval or finishes running.')}</span>
      </label>
      <label className="check" style={{ marginTop: 6 }}>
        <input
          type="checkbox"
          checked={alwaysUrgent}
          disabled={!enabled}
          onChange={(e) => {
            const on = e.target.checked;
            setAlwaysUrgent(on);
            setDesktopNotifyAlwaysUrgent(on);
          }}
        />
        <span>{tr('Pop up Windows alerts for approvals & secrets even while this window is open')}</span>
      </label>
      <div className="row wrap" style={{ marginTop: 8, gap: 8 }}>
        <button
          type="button"
          className="btn ghost small"
          onClick={async () => {
            const perm = await requestNotificationPermission();
            if (perm === 'denied') {
              toast(tr('Notifications are blocked in browser settings.'), 'error');
              return;
            }
            const ok = await sendDesktopNotification({
              title: tr('local-agent'),
              body: tr('Notifications work! You will see alerts when an agent needs approval or finishes.'),
              route: '/',
              urgent: true,
            });
            toast(ok ? tr('Test sent.') : tr('Notifications are blocked in browser settings.'), ok ? 'ok' : 'error');
          }}
        >
          {tr('Test notification')}
        </button>
        <button
          type="button"
          className="btn ghost small"
          onClick={async () => {
            const perm = await requestNotificationPermission();
            if (perm === 'denied') {
              toast(tr('Notifications are blocked in browser settings.'), 'error');
              return;
            }
            const ok = await sendDesktopNotification({
              title: `${tr('Agent')} — ${tr('Approval needed')}`,
              body: tr('Test approval buttons right from Windows Action Center.'),
              route: '/',
              tag: 'approval-test',
              approvalId: 'test',
              requireInteraction: true,
              urgent: true,
              actions: [
                { action: 'approve', title: tr('Approve') },
                { action: 'deny', title: tr('Deny') },
              ],
            });
            toast(ok ? tr('Test sent.') : tr('Notifications are blocked in browser settings.'), ok ? 'ok' : 'error');
          }}
        >
          {tr('Test approval buttons')}
        </button>
      </div>
      <p className="faint small" style={{ marginTop: 8, marginBottom: 0 }}>
        {status?.channel === 'web'
          ? tr('Action buttons need HTTPS (or the Windows desktop app). In Windows 11 Settings -> System -> Notifications, keep Banners enabled for your browser.')
          : tr('In Windows 11 Settings -> System -> Notifications, keep Banners enabled for your browser or app so alerts pop on the bottom-right.')}
      </p>
    </div>
  );
}

function OwnerSettings() {
  const [secrets, setSecrets] = useState<Secret[]>([]);
  const [secretRequests, setSecretRequests] = useState<SecretRequest[]>([]);
  const [audit, setAudit] = useState<Audit[]>([]);
  const [settings, setSettings] = useState<SettingsShape | null>(null);
  const [name, setName] = useState('GEMINI_API_KEY');
  const [value, setValue] = useState('');
  const [password, setPassword] = useState('');
  const [revealed, setRevealed] = useState<{ id: string; value: string } | null>(null);
  const [revealing, setRevealing] = useState<string | null>(null);
  const [clis, setClis] = useState<string[]>([]);
  const [logs, setLogs] = useState<{ id: number; level: string; component: string; message: string; createdAt: string }[]>([]);
  const [component, setComponent] = useState('');
  const [query, setQuery] = useState('');
  const [debugLevel, setDebugLevel] = useState('info');
  const [health, setHealth] = useState<{ id: string; ok: boolean; detail: string }[]>([]);
  const [toolTests, setToolTests] = useState<{ tool: string; query: string; ok: boolean; ms: number; output: string; error?: string }[]>([]);
  const [runId, setRunId] = useState('');
  const [inspection, setInspection] = useState('');
  const devModels = useUsableModels().models.dev.length > 0;
  const timers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const debounce = (key: string, fn: () => void, ms = 700) => { clearTimeout(timers.current[key]); timers.current[key] = setTimeout(fn, ms); };
  const trackRef = useRef<(<T>(work: Promise<T>) => Promise<T>) | null>(null);

  async function load() {
    const data = await api<{ settings: SettingsShape; vault: Secret[]; audit: Audit[]; clis: string[] }>('/api/settings');
    setSettings(data.settings);
    setSecrets(data.vault);
    setAudit(data.audit);
    setClis(data.clis);
    try {
      const vaultData = await api<{ requests: SecretRequest[] }>('/api/vault');
      setSecretRequests(vaultData.requests);
    } catch {
      setSecretRequests([]);
    }
  }
  /** Every settings change autosaves through here and shows the "Saved" tick. */
  async function patchSettings(body: Record<string, unknown>) {
    const work = api('/api/settings', { method: 'PATCH', body: JSON.stringify(body) });
    await (trackRef.current ? trackRef.current(work) : work);
    await load();
  }
  const [allAudit, setAllAudit] = useState(false);
  const [checking, setChecking] = useState<string | null>(null);
  async function refreshHealth() {
    setChecking('all');
    try { setHealth((await api<{ checks: typeof health }>('/api/debug/health')).checks); } finally { setChecking(null); }
  }
  useEffect(() => {
    void load();
    void refreshHealth().catch(() => undefined);
  }, []);

  return (
    <SettingsPage owner>
      {(show, track) => { trackRef.current = track; return <>
      {show('appearance') && <Block id="appearance"><Appearance /><NotificationsCard /></Block>}
          {show('language') && <Block id="language"><LanguageSettings /></Block>}
      {show('system') && <Block id="system"><SystemBlock owner settings={settings} patchSettings={patchSettings} /></Block>}
      {show('personas') && <Block id="personas"><PersonasBlock /></Block>}
      {show('brain') && <Block id="brain"><BrainBlock owner /></Block>}
      {show('workspaces') && <Block id="workspaces"><WorkspacesBlock /></Block>}
      {show('data') && <Block id="data">
        <div className="card" id="backups">
          <h3>{tr('Backups')}</h3>
          <p className="muted">{tr('A snapshot includes the database, the encrypted vault, its master key, and persona workspaces. Treat the file as private. Restore restarts the process.')}</p>
          <button className="btn" onClick={async () => { const result = await track(post<{ backup: { id: string }; shipped: { detail: string } }>('/api/backups')); toast(tr('Saved {0}. {1}', [result.backup.id, result.shipped.detail]), 'ok'); }}>{tr('Take a snapshot')}</button>
          <p className="faint">{tr('Schedule and target live in the setup site (Defaults → Backup cron, Backup target).')}</p>
        </div>
        <FreshStartCard track={track} />
        <AccountCard />
      </Block>}
      {show('people') && <Block id="people"><People /></Block>}
      {show('health') && <Block id="health">{null}</Block>}
      {show('health') && <div className="card" id="health">
        <div className="card-head"><h3>{tr('System health')}</h3><button className="btn" type="button" disabled={checking === 'all'} onClick={() => void refreshHealth()}>{checking === 'all' ? tr('Checking…') : tr('Refresh health')}</button></div>
        {health.length === 0 && <p className="faint">{checking ? tr('Checking Ollama, Docker, SearXNG and the rest…') : tr('No results yet.')}</p>}
        <ul className="health-list">
          {health.map((check) => (
            <li key={check.id}>
              <span className={check.ok ? 'badge ok' : 'badge warn'}>{check.ok ? 'ok' : 'check'}</span>
              <span className="health-detail"><strong>{check.id}</strong> <span className="muted">{check.detail}</span></span>
              <button className="btn ghost small" type="button" disabled={checking === check.id} onClick={async () => { setChecking(check.id); try { const data = await post<{ check: typeof check }>(`/api/debug/health/${encodeURIComponent(check.id)}`); setHealth((items) => items.map((item) => item.id === data.check.id ? data.check : item)); } finally { setChecking(null); } }}>{checking === check.id ? tr('Testing…') : tr('Test')}</button>
            </li>
          ))}
        </ul>
      </div>}
      {show('policy') && <Block id="policy">{null}</Block>}
      {show('policy') && settings && (
        <div className="card" id="policy">
          <h3>{tr('Approvals')}</h3>
          <label className="field"><span>{tr('Ask before')}</span>
            <select value={settings.approvalMode ?? (settings.approvalForDestructive ? 'balanced' : 'autonomous')} onChange={async (event) => { await patchSettings({ approvalMode: event.target.value }); await load(); }}>
              <option value="cautious">{tr('Cautious: any change, even inside the workspace')}</option>
              <option value="balanced">{tr('Balanced: deleting, containers, scripts and anything risky')}</option>
              <option value="autonomous">{tr('Autonomous: only high risk (push, send, pay, delete, sudo)')}</option>
            </select>
          </label>
          <p className="faint">{tr('High-risk actions always ask, in every mode. Reading and searching never ask.')}</p>
          <label className="field"><span>{tr('Code edits')}</span>
            <select value={settings.codeApproval} onChange={async (event) => { await patchSettings({ codeApproval: event.target.value }); await load(); }}>
              <option value="sandbox-auto">{tr('Auto inside the workspace, ask for host paths and push')}</option>
              <option value="always">{tr('Ask before every edit batch')}</option>
            </select>
          </label>
          <label className="row" style={{ marginTop: 12, gap: 8, alignItems: 'center', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={settings.personaAutoStart !== false}
              onChange={async (event) => { await patchSettings({ personaAutoStart: event.target.checked }); await load(); }}
            />
            <span>{tr("Personas can start each other's runs")}</span>
          </label>
          <p className="faint">{tr('Sandbox:')}{' '}{settings.sandbox}. Destructive shell commands ask first: {settings.approvalForDestructive ? 'yes' : 'no'}. Interrupted runs resume on restart: {settings.autoResume ? 'yes' : 'no'}.</p>
          <h3 style={{ marginTop: 18 }}>{tr('Limits')}</h3>
          <label className="field"><span>{tr('Daily token cap')}</span>
            <input type="number" min={1} placeholder={tr('No cap')} defaultValue={settings.dailyTokenLimit ?? ''} onChange={(event) => { const raw = event.target.value; debounce('cap', () => void patchSettings({ dailyTokenLimit: raw ? Number(raw) : null })); }} />
          </label>
          <h3 style={{ marginTop: 18 }}>{tr('Emergency')}</h3>
          <p className="faint">{tr('Read-only blocks every write and tool that changes something. The kill switch stops all running turns and refuses new ones until you clear it.')}</p>
          <div className="row">
            <button className="btn" onClick={async () => { await patchSettings({ readOnly: !settings.readOnly }); await load(); toast(settings.readOnly ? tr('Read-only is off.') : tr('Read-only is on.'), 'ok'); }}>{settings.readOnly ? tr('Turn off read-only') : tr('Turn on read-only')}</button>
            <button className="btn danger" onClick={async () => { if (!window.confirm(tr('Stop every running turn now?'))) return; await post('/api/control/kill'); await load(); toast(tr('Kill switch on. Nothing runs until you clear it.'), 'ok'); }}>{tr('Kill switch')}</button>
            <button className="btn ghost" onClick={async () => { await post('/api/control/resume'); await load(); toast(tr('Kill switch cleared.'), 'ok'); }}>{tr('Clear kill switch')}</button>
          </div>
        </div>
      )}
      {show('vault') && <Block id="vault">{null}</Block>}
      {show('vault') && <>
      {secretRequests.length > 0 && (
        <div className="card" id="pending-secrets">
          <h3>{tr('Pending secret requests')}</h3>
          {secretRequests.map((request) => (
            <div key={request.id} className="item-row">
              <span className="dot off" aria-hidden />
              <span className="grow">
                <strong className="mono">{request.name}</strong>
                <span className="muted">{request.reason}</span>
              </span>
              <button className="btn" type="button" onClick={() => { setName(request.name); setValue(''); document.getElementById('vault')?.scrollIntoView({ block: 'start', behavior: 'smooth' }); }}>{tr('Provide')}</button>
            </div>
          ))}
        </div>
      )}
      <form className="card" id="vault" onSubmit={async (event) => { event.preventDefault(); await post('/api/vault', { name, value, scope: 'global' }); setValue(''); await load(); toast(tr('Saved {0}.', [name]), 'ok'); }}>
        <h3>{tr('Add a secret')}</h3>
        <div className="row">
          <label className="field" style={{ flex: '1 1 220px' }}><span>{tr('Name')}</span><input value={name} onChange={(event) => setName(event.target.value.toUpperCase())} placeholder={tr('GEMINI_API_KEY')} /></label>
          <label className="field" style={{ flex: '2 1 280px' }}><span>{tr('Value')}</span><input type="password" autoComplete="off" value={value} onChange={(event) => setValue(event.target.value)} /></label>
        </div>
        <button className="btn primary" disabled={!name || !value}>{tr('Save secret')}</button>
      </form>
      <div className="card">
        <h3>{tr('Stored secrets')}</h3>
        {secrets.length === 0 && <EmptyState icon={KeyRound} title={tr('No secrets yet')}>{tr('Add GEMINI_API_KEY to use Gemini, or GITHUB_TOKEN to push to GitHub.')}</EmptyState>}
        <div className="item-list">
          {secrets.map((secret) => (
            <div key={secret.id} className="item-row">
              <span className={secret.revokedAt ? 'dot off' : 'dot on'} aria-hidden />
              <span className="grow"><strong className="mono">{secret.handle}</strong><span className="faint">{secret.scope}{secret.revokedAt ? tr(' · revoked') : ''}</span>
                {revealed?.id === secret.id && <span className="mono wrap">{revealed.value}</span>}
              </span>
              {revealing === secret.id ? (
                <form className="row" onSubmit={async (event) => { event.preventDefault(); const data = await post<{ value: string }>(`/api/vault/${secret.id}/reveal`, { password }); setRevealed({ id: secret.id, value: data.value }); setPassword(''); setRevealing(null); }}>
                  <input type="password" autoFocus aria-label={tr('Your password')} placeholder={tr('Your password')} value={password} onChange={(event) => setPassword(event.target.value)} onKeyDown={(event) => { if (event.key === 'Escape') setRevealing(null); }} />
                  <button className="btn small">{tr('Reveal')}</button>
                </form>
              ) : revealed?.id === secret.id ? <button className="btn ghost small" onClick={() => setRevealed(null)}>{tr('Hide')}</button>
                : <button className="btn ghost small" disabled={Boolean(secret.revokedAt)} onClick={() => { setRevealing(secret.id); setPassword(''); }}>{tr('Reveal…')}</button>}
              <button className="btn danger small" disabled={Boolean(secret.revokedAt)} onClick={async () => { if (!window.confirm(tr('Revoke {0}? Tools using it stop working.', [secret.handle]))) return; await post(`/api/vault/${secret.id}/revoke`); await load(); }}>{tr('Revoke')}</button>
            </div>
          ))}
        </div>
      </div>
      </>}
      {show('audit') && <Block id="audit">{null}</Block>}
      {show('audit') && <div className="card" id="audit">
        <h3>{tr('Audit')}</h3>
        {audit.length === 0 && <p className="faint">{tr('Nothing logged yet.')}</p>}
        {(allAudit ? audit : audit.slice(0, 12)).map((row) => <p key={row.id} className="mono faint wrap">{row.createdAt} · {row.action} · {row.actor}</p>)}
        {audit.length > 12 && <button className="btn ghost" onClick={() => setAllAudit((value) => !value)}>{allAudit ? tr('Show fewer') : tr('Show all {0}', [audit.length])}</button>}
      </div>}
      {show('debug') && <Block id="debug">{null}</Block>}
      {show('debug') && <div className="card" id="debug">
        <h3>{tr('Logs')}</h3>
        <p className="muted">{tr('Owner only. Logs stay on this machine, rotate when they grow past 2 MB, and exports are redacted. Nothing here is sent anywhere.')}</p>
        <label className="field"><span>{tr('Log level')}</span>
          <select value={debugLevel} onChange={async (event) => { await patchSettings({ debugLevel: event.target.value }); setDebugLevel(event.target.value); }}>
            <option value="info">{tr('Info')}</option>
            <option value="debug">{tr('Debug')}</option>
          </select>
        </label>
        <div className="row">
          <select aria-label={tr('Component')} value={component} onChange={(event) => setComponent(event.target.value)}>
            <option value="">{tr('All components')}</option>
            {['engine', 'router', 'context', 'providers', 'mcp', 'docker', 'triggers', 'repos', 'kb', 'setup', 'notify'].map((item) => <option key={item}>{item}</option>)}
          </select>
          <input aria-label={tr('Search logs')} value={query} placeholder={tr('Search')} onChange={(event) => setQuery(event.target.value)} />
          <button className="btn" type="button" onClick={async () => { const data = await api<{ logs: typeof logs; debugLevel: string }>(`/api/logs?component=${component}&q=${encodeURIComponent(query)}`); setLogs(data.logs); setDebugLevel(data.debugLevel); }}>{tr('Tail')}</button>
        </div>
        {logs.slice(0, 40).map((row) => <p key={row.id} className="mono faint wrap">{row.createdAt} · {row.level} · {row.component} · {row.message}</p>)}
        <h3>{tr('Run inspector')}</h3>
        <div className="row">
          <input aria-label={tr('Run id')} value={runId} placeholder={tr('run id')} onChange={(event) => setRunId(event.target.value)} />
          <button className="btn" type="button" onClick={async () => setInspection(JSON.stringify(await api(`/api/debug/runs/${runId}`), null, 2))}>{tr('Inspect')}</button>
          {devModels && <button className="btn" type="button" onClick={async () => { try { const data = await post<{ run: { id: string } }>(`/api/debug/runs/${runId}/replay`); setInspection(`Replayed as ${data.run.id}`); } catch (error) { toast((error as Error).message, 'error'); } }}>{tr('Replay (dev)')}</button>}
        </div>
        {inspection && <pre className="command">{inspection.slice(0, 8000)}</pre>}
        <h3>{tr('Tool test')}</h3>
        <button className="btn" type="button" onClick={async () => setToolTests((await post<{ results: typeof toolTests }>('/api/debug/tool-test', {})).results)}>{tr('Test web_search and kb_search')}</button>
        {toolTests.map((test) => (
          <div key={test.tool}>
            <p className="row"><span className={test.ok ? 'badge' : 'badge warn'}>{test.ok ? 'ok' : 'check'}</span> {test.tool} “{test.query}{tr('” in')}{' '}{test.ms} ms{test.error ? `: ${test.error}` : ''}</p>
            {test.output && <pre className="command">{test.output.slice(0, 1200)}</pre>}
          </div>
        ))}
        <p><a className="btn" href="/api/debug/bundle">{tr('Download redacted diagnostics')}</a></p>
        <p className="faint">{tr('Over SSH:')}{' '}<span className="mono">{tr('npm run doctor')}</span>. To recover a forgotten password: <span className="mono">{tr('npm run reset-owner')}</span>.</p>
      </div>}
      {show('updates') && <Block id="updates"><UpdatesBlock /></Block>}
      {show('remote') && <Block id="remote">{null}</Block>}
      {show('remote') && <div className="card" id="remote">
        <h3>{tr('Tailscale (recommended)')}</h3>
        <p>{tr('Tailscale is the path to use from university. Install it on this box and on the phone, then open')}{' '}<span className="mono">http://&lt;tailscale-ip&gt;:8787</span>. The login still applies. Cloudflare Tunnel works too: <span className="mono">{tr('cloudflared tunnel --url http://127.0.0.1:8787')}</span>. Do not publish the port on the public internet without one of those and this login.</p>
        <p className="faint">{tr('Coding CLIs on PATH:')}{' '}{clis.length ? clis.join(', ') : tr('none detected. Built-in edit tools still run.')}</p>
      </div>}
      </>; }}
    </SettingsPage>
  );
}

function FreshStartCard({ track }: { track: <T>(p: Promise<T>) => Promise<T> }) {
  const [preview, setPreview] = useState<{ counts: { label: string; rows: number }[]; total: number; filesUnlinked: number } | null>(null);
  const [phrase, setPhrase] = useState('');
  const [busy, setBusy] = useState(false);

  const openPreview = async () => {
    setBusy(true);
    try {
      const data = await track(post<{ counts: { label: string; rows: number }[]; total: number; filesUnlinked: number }>('/api/admin/reset', {}));
      if (!data.total) { toast(tr('There are no chats to delete.'), 'ok'); return; }
      setPreview(data);
      setPhrase('');
    } catch (error) {
      toast(errorText(error), 'error');
    } finally {
      setBusy(false);
    }
  };

  const confirmReset = async () => {
    if (phrase.trim() !== 'DELETE ALL CHATS') { toast(tr('Not confirmed. Nothing was deleted.'), 'error'); return; }
    setBusy(true);
    try {
      const done = await track(post<{ total: number; backup?: { id: string } }>('/api/admin/reset', { confirm: true, phrase: phrase.trim() }));
      toast(tr('Deleted {0} rows. Backup {1}.', [done.total, done.backup?.id ?? '']), 'ok');
      setPreview(null);
      window.setTimeout(() => window.location.assign('/'), 800);
    } catch (error) {
      toast(errorText(error), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card" id="fresh-start">
      <h3>{tr('Start fresh')}</h3>
      <p className="muted">{tr('Delete every chat, run and its history after a backup. Personas, skills, memory, the knowledge base, settings, secrets and models stay.')}</p>
      {!preview ? (
        <button className="btn danger" type="button" disabled={busy} onClick={() => void openPreview()}>
          {tr('Start fresh…')}
        </button>
      ) : (
        <div className="stack" style={{ gap: 10, marginTop: 10 }}>
          <p className="faint" style={{ whiteSpace: 'pre-line', margin: 0 }}>
            {tr('This deletes:\n{0}\n\nA backup is taken first. Type {1} to confirm.', [
              preview.counts.filter((row) => row.rows > 0).map((row) => `${row.rows} ${row.label}`).join('\n'),
              'DELETE ALL CHATS',
            ])}
          </p>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <input
              value={phrase}
              onChange={(e) => setPhrase(e.target.value)}
              placeholder="DELETE ALL CHATS"
              aria-label="DELETE ALL CHATS"
              autoFocus
            />
            <button
              className="btn danger"
              type="button"
              disabled={busy || phrase.trim() !== 'DELETE ALL CHATS'}
              onClick={() => void confirmReset()}
            >
              {tr('Start fresh')}
            </button>
            <button className="btn ghost" type="button" disabled={busy} onClick={() => { setPreview(null); setPhrase(''); }}>
              {tr('Cancel')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
