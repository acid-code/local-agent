import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { backoffMs } from '../lib/live-sync';
import { createPortal } from 'react-dom';
import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import { LayoutGrid, Plus, Search, Star, Activity, Bell, BellOff, Info, MessageSquarePlus, Settings2, ArrowDown, ArrowUp, EyeOff, GitBranch, BookOpen, Box, CalendarClock, Gauge, LogOut, Menu as MenuIcon, MessageSquare, MoreHorizontal, Palette, PanelLeftClose, PanelLeftOpen, Pin, PinOff, Radio, Settings, Sparkles, Users, Wrench, X, KeyRound, type LucideIcon } from 'lucide-react';
import { Menu } from './ui';
import { Toaster } from './Toaster';
import { api, post } from '../lib/api';
import { errorText, toast } from '../lib/toast';
import { closeDesktopNotification, desktopNotifyAlwaysUrgent, desktopNotifyEnabled, sendDesktopNotification, shouldSendNotification, type DesktopNotifyActionEvent } from '../lib/notifications';
import { Face, type FaceAgent } from './Face';
import { t, fmt } from '../i18n';

/** Pages a member account can open. Everything else is owner admin and the server refuses it anyway. */
const MEMBER_PAGES = new Set(['/', '/agents', '/workspace', '/runs', '/schedules', '/library', '/settings']);

interface NavItem { to: string; label: string; icon: LucideIcon; hint: string }
/** Grouped so the sidebar reads as: what you talk to, what runs on its own, and the machine. */
const GROUPS: { title: string; items: NavItem[] }[] = [
  { title: t('Work'), items: [
    { to: '/', label: t('Chats'), icon: MessageSquare, hint: t('Talk to your agents') },
    { to: '/agents', label: t('Agents'), icon: Users, hint: t('Personas, faces and voices') },
    { to: '/workspace', label: t('Workspaces'), icon: GitBranch, hint: t('Folders, repos and git') },
    { to: '/library', label: t('Library'), icon: BookOpen, hint: t('Knowledge and files') },
  ] },
  { title: t('Automation'), items: [
    { to: '/runs', label: t('Runs'), icon: Activity, hint: t('Every turn and its trace') },
    { to: '/schedules', label: t('Schedules'), icon: CalendarClock, hint: t('Prompts on a timer') },
    { to: '/triggers', label: t('Triggers'), icon: Radio, hint: t('Webhooks, mail and files') },
    { to: '/skills', label: t('Skills'), icon: Sparkles, hint: t('Reusable instructions') },
  ] },
  { title: t('System'), items: [
    { to: '/tools', label: t('Tools'), icon: Wrench, hint: t('MCP servers') },
    { to: '/containers', label: t('Containers'), icon: Box, hint: t('Sandboxes and services') },
    { to: '/resources', label: t('Resources'), icon: Gauge, hint: t('CPU, RAM and disk') },
    { to: '/settings', label: t('Settings'), icon: Settings, hint: t('Models, SearXNG, appearance, vault') },
  ] },
];

interface Persona extends FaceAgent { id: string; title?: string; pinned?: boolean; hidden?: boolean; unread?: number; notify?: 'all' | 'mute'; templateId?: string | null; lastMessage?: { text: string; role: string; at: string } | null; chat?: { id: string; title: string; titleSource?: string } | null }

/** Short relative time for the persona list ("now", "5m", "3h", "Mon", "12 Nov"). */
function when(iso?: string) {
  if (!iso) return '';
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 60_000) return 'now';
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h`;
  const date = new Date(iso);
  return ms < 6 * 86_400_000 ? fmt.date(date, { weekday: 'short' }) : fmt.date(date, { day: 'numeric', month: 'short' });
}

export function Shell({ username, role = 'owner', onLogout, children }: { username: string; role?: 'owner' | 'member'; onLogout: () => void; children: ReactNode }) {
  const groups = GROUPS.map((group) => ({ ...group, items: role === 'owner' ? group.items : group.items.filter((item) => MEMBER_PAGES.has(item.to)) })).filter((group) => group.items.length);
  const links = groups.flatMap((group) => group.items.map((item) => ({ ...item, group: group.title })));
  const [open, setOpen] = useState(false);
  const [palette, setPalette] = useState(false);
  const [query, setQuery] = useState('');
  // Secret requests a run is waiting on (the server expires ones whose run or chat ended).
  const [secretReqs, setSecretReqs] = useState<{ id: string; name: string }[]>([]);
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [restartKeys, setRestartKeys] = useState<string[]>([]);
  const [selected, setSelected] = useState(0);
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('la-sidebar') === 'collapsed');
  // Admin pages stay folded away; personas come first.
  const [pagesOpen, setPagesOpen] = useState(() => localStorage.getItem('la-pages') === 'open');
  useEffect(() => { localStorage.setItem('la-pages', pagesOpen ? 'open' : 'closed'); }, [pagesOpen]);
  const [apps, setApps] = useState(false);
  const [appsPos, setAppsPos] = useState<{ bottom: number; left: number } | null>(null);
  const appsBtnRef = useRef<HTMLButtonElement>(null);
  const appsPopRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!apps || !appsBtnRef.current) return;
    const rect = appsBtnRef.current.getBoundingClientRect();
    const w = Math.min(340, window.innerWidth - 24);
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - w - 12));
    const bottom = Math.max(12, window.innerHeight - rect.top + 8);
    setAppsPos({ bottom, left });
  }, [apps]);
  useEffect(() => {
    if (!apps) return;
    const onDown = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node;
      if (appsPopRef.current?.contains(target) || appsBtnRef.current?.contains(target)) return;
      setApps(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('touchstart', onDown); };
  }, [apps]);
  useEffect(() => { localStorage.setItem('la-sidebar', collapsed ? 'collapsed' : 'open'); }, [collapsed]);
  const isWide = () => window.matchMedia('(min-width: 981px)').matches;
  const navigate = useNavigate();
  const location = useLocation();
  const chatRoute = location.pathname === '/';
  const [codeMode, setCodeMode] = useState(false);
  const codeOverlayRef = useRef(false);
  codeOverlayRef.current = codeMode && chatRoute;
  const toggleSidebar = () => {
    if (isWide() && !codeOverlayRef.current) setCollapsed((value) => !value);
    else setOpen((value) => !value);
  };
  useEffect(() => { if (!chatRoute) setCodeMode(false); }, [chatRoute]);
  // The chat page reports whose chat is open, so that persona's row reads as selected.
  const [activePersona, setActivePersona] = useState<string | null>(null);
  const personasRef = useRef<Persona[]>([]);
  personasRef.current = personas;
  const activePersonaRef = useRef<string | null>(null);
  activePersonaRef.current = activePersona;
  useEffect(() => {
    const goTo = (route?: string) => { if (route && route.startsWith('/')) navigate(route); };
    const bridge = (window as unknown as {
      localAgent?: {
        onNotificationClick?: (cb: (p: { route?: string }) => void) => () => void;
        onNotificationAction?: (cb: (p: DesktopNotifyActionEvent) => void) => () => void;
      };
    }).localAgent;
    const offNative = bridge?.onNotificationClick?.((p) => goTo(p?.route));
    const offNativeAction = bridge?.onNotificationAction?.(async (p) => {
      if (p?.kind === 'approval' && p.approvalId && (p.decision === 'approve' || p.decision === 'deny')) {
        if (p.approvalId === 'test') {
          toast(p.decision === 'approve' ? t('Test action clicked: Approve') : t('Test action clicked: Deny'), 'ok');
          return;
        }
        try {
          await post(`/api/approvals/${encodeURIComponent(p.approvalId)}`, { decision: p.decision });
          toast(p.decision === 'approve' ? t('Approved') : t('Denied'), 'ok');
        } catch (err) {
          toast(errorText(err), 'error');
        }
        window.dispatchEvent(new CustomEvent('la:resync'));
      } else if (p?.route) {
        goTo(p.route);
      }
    });
    const onWebNav = (event: Event) => goTo((event as CustomEvent<string>).detail);
    const onSwMessage = (event: MessageEvent) => {
      const msg = event.data as { type?: string; route?: string; id?: string; decision?: string } | undefined;
      if (!msg?.type) return;
      if (msg.type === 'la:navigate') goTo(msg.route);
      if (msg.type === 'la:approval-decided') {
        if (msg.id === 'test') {
          toast(msg.decision === 'approve' ? t('Test action clicked: Approve') : t('Test action clicked: Deny'), 'ok');
        }
        window.dispatchEvent(new CustomEvent('la:resync'));
      }
    };
    window.addEventListener('la:navigate', onWebNav);
    navigator.serviceWorker?.addEventListener('message', onSwMessage);
    return () => {
      offNative?.();
      offNativeAction?.();
      window.removeEventListener('la:navigate', onWebNav);
      navigator.serviceWorker?.removeEventListener('message', onSwMessage);
    };
  }, [navigate]);
  useEffect(() => {
    const onActive = (event: Event) => setActivePersona((event as CustomEvent<string | null>).detail ?? null);
    const onOpen = () => setOpen(true);
    const onCodeView = (event: Event) => {
      const next = Boolean((event as CustomEvent<boolean>).detail);
      setCodeMode(next);
      if (next) setOpen(false);
    };
    window.addEventListener('la:active-persona', onActive);
    window.addEventListener('la:open-sidebar', onOpen);
    window.addEventListener('la:code-view', onCodeView);
    return () => {
      window.removeEventListener('la:active-persona', onActive);
      window.removeEventListener('la:open-sidebar', onOpen);
      window.removeEventListener('la:code-view', onCodeView);
    };
  }, []);

  async function loadPersonas() {
    const data = await api<{ agents: Persona[] }>('/api/agents');
    setPersonas(data.agents.filter((agent) => !agent.hidden));
  }
  useEffect(() => { void loadPersonas().catch(() => undefined); }, []);
  useEffect(() => {
    api<{ restartKeys?: string[] }>('/api/auth/me').then((me) => setRestartKeys(me.restartKeys || [])).catch(() => undefined);
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPalette(true);
      }
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'b') {
        event.preventDefault();
        toggleSidebar();
      }
      if (event.key === 'Escape') { setPalette(false); setOpen(false); setApps(false); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    const owner = role === 'owner';
    const tick = () => { if (owner) void api<{ requests?: { id: string; name: string }[] }>('/api/vault').then((data) => setSecretReqs((data.requests || []).map((row) => ({ id: row.id, name: row.name })))).catch(() => undefined); };
    tick();
    const id = owner ? setInterval(tick, 8000) : undefined;
    // Live channel: reconnects with backoff (1s → 15s) after the server restarts, the laptop sleeps or the network
    // changes; pages hear 'la:resync' after a reconnect so they can catch up on what they missed.
    let socket: WebSocket | null = null;
    let attempt = 0;
    let retry: number | undefined;
    let stopped = false;
    const connect = (reconnecting: boolean) => {
      if (stopped) return;
      try {
        const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
        socket = new WebSocket(`${proto}://${window.location.host}/api/live`);
      } catch { socket = null; retry = window.setTimeout(() => connect(true), backoffMs(attempt++)); return; }
      socket.onopen = () => {
        attempt = 0;
        if (reconnecting) { tick(); window.dispatchEvent(new CustomEvent('la:resync')); }
      };
      socket.onmessage = (event) => {
        const data = JSON.parse(event.data);
        // A run ending can expire its requests on the server; refresh the notice at once.
        if (data.type === 'secret' || data.type === 'approval' || data.type === 'done') tick();
        const enabled = desktopNotifyEnabled();
        const focused = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
        const hidden = Boolean(document.hidden);
        const alwaysUrgent = desktopNotifyAlwaysUrgent();
        if (data.type === 'approval' && data.approval) {
          if (data.approval.status === 'pending') {
            const aid = data.agentId as string | undefined;
            const p = aid ? personasRef.current.find((row) => row.id === aid) : undefined;
            if (shouldSendNotification({ kind: 'approval', focused, hidden, muted: p?.notify === 'mute', enabled, samePersona: Boolean(aid && activePersonaRef.current === aid), alwaysUrgent })) {
              void sendDesktopNotification({
                title: `${p?.name || t('Agent')} — ${t('Approval needed')}`,
                body: String(data.approval.reason || data.approval.toolName || ''),
                route: aid ? `/?persona=${aid}` : '/',
                tag: `approval-${data.approval.id}`,
                approvalId: String(data.approval.id),
                requireInteraction: true,
                urgent: true,
                actions: [
                  { action: 'approve', title: t('Approve') },
                  { action: 'deny', title: t('Deny') },
                ],
              });
            }
          } else {
            void closeDesktopNotification(`approval-${data.approval.id}`);
          }
        } else if (data.type === 'secret' && data.request) {
          const aid = data.agentId as string | undefined;
          const p = aid ? personasRef.current.find((row) => row.id === aid) : undefined;
          if (shouldSendNotification({ kind: 'secret', focused, hidden, muted: p?.notify === 'mute', enabled, samePersona: Boolean(aid && activePersonaRef.current === aid), alwaysUrgent })) {
            void sendDesktopNotification({
              title: `${p?.name || t('Agent')} — ${t('Secret needed')}`,
              body: `${data.request.name}: ${String(data.request.reason || '')}`.trim(),
              route: '/settings#vault',
              tag: `secret-${data.request.id}`,
              requireInteraction: true,
              urgent: true,
              actions: [{ action: 'open', title: t('Open vault') }],
            });
          }
        } else if (data.type === 'done' && data.run && !data.run.parentRunId && !data.run.cursor?.helperId) {
          const aid = data.run.agentId as string | undefined;
          const p = aid ? personasRef.current.find((row) => row.id === aid) : undefined;
          if (shouldSendNotification({ kind: 'done', status: data.run.status, focused, hidden, muted: p?.notify === 'mute', enabled })) {
            const failed = data.run.status === 'failed';
            const chatTitle = p?.chat?.title && p.chat.title !== 'New chat' ? p.chat.title : '';
            void sendDesktopNotification({
              title: `${p?.name || t('Agent')} — ${failed ? t('Run failed') : t('Finished')}`,
              body: failed ? String(data.run.error || t('Check the chat for details.')) : (chatTitle || t('Reply is ready.')),
              route: aid ? `/?persona=${aid}` : '/',
              tag: `done:${data.runId}`,
              urgent: false,
            });
          }
        }
        // Pages listen for runs starting in the chat they show (the server only sends this account's runs).
        window.dispatchEvent(new CustomEvent('la:live', { detail: data }));
      };
      socket.onclose = () => {
        socket = null;
        if (!stopped) retry = window.setTimeout(() => connect(true), backoffMs(attempt++));
      };
    };
    connect(false);
    const onOnline = () => { if (!socket) { window.clearTimeout(retry); attempt = 0; connect(true); } };
    window.addEventListener('online', onOnline);
    return () => { stopped = true; window.clearTimeout(retry); window.removeEventListener('online', onOnline); if (id) clearInterval(id); socket?.close(); };
  }, [role]);

  async function dismissSecrets() {
    const rows = secretReqs;
    if (!rows.length || !window.confirm(t('Dismiss {0} secret requests? Replies waiting for them carry on without the secret.', [rows.length]))) return;
    setSecretReqs([]);
    await Promise.all(rows.map((row) => post(`/api/secret-requests/${row.id}`, { deny: true }).catch(() => undefined)));
    void api<{ requests?: { id: string; name: string }[] }>('/api/vault').then((data) => setSecretReqs((data.requests || []).map((row) => ({ id: row.id, name: row.name })))).catch(() => undefined);
  }

  async function move(index: number, delta: number) {
    const next = personas.slice();
    const [row] = next.splice(index, 1);
    if (!row) return;
    next.splice(index + delta, 0, row);
    setPersonas(next);
    await post('/api/agents/reorder', { ids: next.map((persona) => persona.id) });
  }

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return links.filter((item) => !q || item.label.toLowerCase().includes(q) || item.hint.toLowerCase().includes(q));
  }, [query, role]);
  useEffect(() => setSelected(0), [query, palette]);
  const go = (to: string) => { navigate(to); setPalette(false); setQuery(''); };
  // Big faces on top: pinned personas, or the first few when none are pinned. The default assistant wears the star.
  const pinned = (personas.some((persona) => persona.pinned) ? personas.filter((persona) => persona.pinned) : personas.slice(0, 4)).slice(0, 8);
  const primaryId = (personas.find((persona) => persona.templateId === 'assistant') ?? personas[0])?.id;
  // Refresh previews when a reply lands or the open chat changes.
  useEffect(() => { void loadPersonas().catch(() => undefined); }, [activePersona]);
  useEffect(() => {
    const reload = () => void loadPersonas().catch(() => undefined);
    window.addEventListener('la-personas-changed', reload);
    return () => window.removeEventListener('la-personas-changed', reload);
  }, []);
  const initials = username.split(/\s+/).map((part) => part[0]).join('').slice(0, 2).toUpperCase();

  return (
    <div className={`app${collapsed && !(codeMode && chatRoute) ? ' collapsed' : ''}${chatRoute ? ' route-chat' : ''}${codeMode && chatRoute ? ' code-mode' : ''}`}>
      <div className="win-titlebar" aria-hidden="true">
        <span className="win-titlebar-label">local-agent</span>
      </div>
      {open && <div className="scrim drawer-scrim" onClick={() => setOpen(false)} />}
      <aside id="main-sidebar" className={open ? 'sidebar open' : 'sidebar'} aria-label={t('Main menu')}>
        <div className="side-top">
          <span className="sr-only">{t('local agent')}</span>
          <button
            className="icon-btn round sidebar-toggle"
            aria-label={collapsed ? t('Expand') : t('Collapse')}
            title={`${collapsed ? t('Expand') : t('Collapse')} (Ctrl+B)`}
            onClick={toggleSidebar}
          >
            {collapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
          </button>
          <span className="grow" />
          <button className="icon-btn round" aria-label={t('Search (Ctrl+K)')} title={t('Search or jump (Ctrl+K)')} onClick={() => setPalette(true)}><Search size={17} /></button>
          <Menu label={t('New')} icon={Plus} className="icon-btn round menu-trigger" items={[
            { label: t('New chat'), icon: MessageSquarePlus, hint: activePersona ? t('with this persona') : undefined, onSelect: () => { navigate(activePersona ? `/?persona=${activePersona}&new=1` : '/'); setOpen(false); } },
            { label: t('Add a persona from the gallery'), icon: LayoutGrid, onSelect: () => { navigate('/gallery'); setOpen(false); } },
            { label: t('Create a persona'), icon: Users, onSelect: () => { navigate('/agents?new=1'); setOpen(false); } },
          ]} />
          <button className="icon-btn drawer-close" aria-label={t('Close menu')} onClick={() => setOpen(false)}><X size={18} /></button>
        </div>
        {pinned.length > 0 && (
          <div className="pin-faces" role="list" aria-label={t('Pinned personas')}>
            {pinned.map((persona) => (
              <button key={persona.id} role="listitem" className={activePersona === persona.id ? 'pin-face on' : 'pin-face'} title={persona.title ? `${persona.name} · ${persona.title}` : persona.name}
                onClick={() => { navigate(`/?persona=${persona.id}`); setOpen(false); }}>
                <span className="pin-face-art"><Face agent={persona} size={58} />{persona.id === primaryId && <span className="star-badge" role="img" aria-label={t('Primary')}><Star size={10} /></span>}{persona.unread && persona.notify !== 'mute' ? <span className="unread-dot" role="img" aria-label="unread" /> : null}</span>
                <span className="pin-face-name ellipsis" dir="auto">{persona.name}</span>
              </button>
            ))}
          </div>
        )}
        <div className="persona-list" role="list" aria-label={t('Personas')}>
          {personas.map((persona, index) => (
            <div key={persona.id} role="listitem" className={activePersona === persona.id ? 'persona-row on' : 'persona-row'} style={{ ['--accent' as string]: persona.accent || 'var(--brass)' }}
              onContextMenu={(event) => { event.preventDefault(); (event.currentTarget.querySelector('.menu-trigger') as HTMLButtonElement | null)?.click(); }}>
              <button className="persona-open" aria-current={activePersona === persona.id ? 'true' : undefined} title={[persona.chat?.title && persona.chat.title !== 'New chat' ? `${persona.chat.title} · ${persona.name}` : persona.name, persona.lastMessage ? `\n${persona.lastMessage.role === 'user' ? t('You: ') : ''}\u2068${persona.lastMessage.text.slice(0, 280)}\u2069` : ''].join('')} onClick={() => { navigate(`/?persona=${persona.id}`); setOpen(false); }}>
                <Face agent={persona} size={36} />
                <span className="label persona-text">
                  <span className="row persona-line"><span className="ellipsis persona-row-name" dir="auto">{persona.chat?.title && persona.chat.title !== 'New chat' ? persona.chat.title : `${persona.emoji ? `${persona.emoji} ` : ''}${persona.name}`}</span><span className="faint persona-when">{when(persona.lastMessage?.at)}</span></span>
                  <span className="ellipsis faint persona-preview" dir="auto">{(() => {
                    if (!persona.lastMessage) return persona.title || t('Say hi');
                    const pm = persona.lastMessage.text.match(/^\[persona-message\|[^|\]]+\|[^|\]]+\|[^|\]]+\|([^|\]]+)\|[^\]]*\]\s*/);
                    if (pm) return `${t('From {0}', [pm[1]!])}: ${persona.lastMessage.text.slice(pm[0].length)}`;
                    return `${persona.lastMessage.role === 'user' ? t('You: ') : ''}${persona.lastMessage.text}`;
                  })()}</span>
                </span>
                {persona.unread && persona.notify !== 'mute' ? <span className="unread-dot" role="status" aria-label={`${persona.unread} unread`} /> : null}
              </button>
              <Menu label={t('Options for {0}', [persona.name])} items={[
                { label: t('Open chat'), icon: MessageSquare, onSelect: () => { navigate(`/?persona=${persona.id}`); setOpen(false); } },
                { label: t('New chat'), icon: MessageSquarePlus, onSelect: () => { navigate(`/?persona=${persona.id}&new=1`); setOpen(false); } },
                { label: t('Info'), icon: Info, onSelect: () => { navigate(`/?persona=${persona.id}&pane=info`); setOpen(false); } },
                { label: t('Settings'), icon: Settings2, onSelect: () => { navigate(`/?persona=${persona.id}&pane=settings`); setOpen(false); } },
                { label: persona.notify === 'mute' ? t('Show unread dot') : t('Mute unread dot'), icon: persona.notify === 'mute' ? Bell : BellOff, onSelect: () => void api(`/api/agents/${persona.id}`, { method: 'PATCH', body: JSON.stringify({ notify: persona.notify === 'mute' ? 'all' : 'mute' }) }).then(loadPersonas) },
                { label: persona.pinned ? t('Unpin') : t('Pin to top'), separator: true, icon: persona.pinned ? PinOff : Pin, onSelect: () => void api(`/api/agents/${persona.id}`, { method: 'PATCH', body: JSON.stringify({ pinned: !persona.pinned }) }).then(loadPersonas) },
                { label: t('Move up'), icon: ArrowUp, disabled: index === 0, onSelect: () => void move(index, -1) },
                { label: t('Move down'), icon: ArrowDown, disabled: index === personas.length - 1, onSelect: () => void move(index, 1) },
                { label: t('Hide from sidebar'), icon: EyeOff, onSelect: () => void api(`/api/agents/${persona.id}`, { method: 'PATCH', body: JSON.stringify({ hidden: true }) }).then(loadPersonas) },
              ]} />
            </div>
          ))}
        </div>
        {secretReqs.length > 0 && (
          <div className="side-alert" role="status">
            <button type="button" className="side-alert-main" onClick={() => navigate('/settings#vault')} title={secretReqs.map((row) => row.name).join(', ')}>
              <KeyRound size={15} aria-hidden />
              <span className="label">{secretReqs.length === 1 ? t('1 secret request waiting') : t('{0} secret requests waiting', [secretReqs.length])}</span>
              <span className="side-alert-count" aria-hidden>{secretReqs.length}</span>
            </button>
            <button type="button" className="side-alert-x" aria-label={t('Dismiss secret requests')} title={t('Dismiss secret requests')} onClick={() => void dismissSecrets()}><X size={14} aria-hidden /></button>
          </div>
        )}
        <div className="side-foot">
          <span className="user-chip" title={`${username} · ${role === 'member' ? 'Member' : 'Owner'}`}>
            <span className="avatar" aria-hidden>{initials || '?'}</span>
            <span className="who label"><span className="ellipsis">{username}</span></span>
          </span>
          <button ref={appsBtnRef} className="icon-btn round apps-btn" aria-label={t('All apps and pages')} title={t('All apps and pages')} aria-expanded={apps} aria-controls="apps-pop" onClick={() => setApps((value) => !value)}><LayoutGrid size={17} /></button>
          {apps && createPortal(
            <div ref={appsPopRef} className="apps-pop portaled" id="apps-pop" role="dialog" aria-label={t('All apps and pages')} style={{ bottom: appsPos?.bottom ?? 64, left: appsPos?.left ?? 12 }} onKeyDown={(event) => { if (event.key === 'Escape') setApps(false); }}>
              <div className="apps-group">
                <span className="nav-heading">{t('Personas')}</span>
                <div className="apps-grid">
                  <button className="app-tile" onClick={() => { navigate('/gallery'); setApps(false); setOpen(false); }}><LayoutGrid size={20} aria-hidden /><span>{t('Gallery')}</span></button>
                </div>
              </div>
              {groups.map((group) => (
                <div key={group.title} className="apps-group" role="group" aria-label={group.title}>
                  <span className="nav-heading" aria-hidden>{group.title}</span>
                  <div className="apps-grid">
                    {group.items.map((item) => (
                      <NavLink key={item.to} to={item.to} end={item.to === '/'} title={item.hint} className={({ isActive }) => isActive ? 'app-tile active' : 'app-tile'} onClick={() => { setApps(false); setOpen(false); }}><item.icon size={20} aria-hidden /><span>{item.label}</span></NavLink>
                    ))}
                  </div>
                </div>
              ))}
              <div className="apps-foot">
                <button className="btn ghost small" onClick={() => { navigate('/settings#appearance'); setApps(false); setOpen(false); }}><Palette size={14} aria-hidden />{' '}{t('Appearance')}</button>
                <button className="btn ghost small collapse-toggle" onClick={() => { toggleSidebar(); setApps(false); }}>{collapsed ? <PanelLeftOpen size={14} aria-hidden /> : <PanelLeftClose size={14} aria-hidden />} {collapsed ? t('Expand') : t('Collapse')}</button>
                <button className="btn ghost small danger" onClick={onLogout}><LogOut size={14} aria-hidden />{' '}{t('Sign out')}</button>
              </div>
            </div>,
            document.body,
          )}
        </div>
      </aside>
      <div className="main">
        {restartKeys.length > 0 && <p className="restart-note">{t('Restart needed. secrets.env changed for')}{' '}{restartKeys.join(', ')}. This process is still using the values it loaded at startup.</p>}
        <header className="topbar">
          <button className="icon-btn menu-btn" aria-label={t('Menu')} aria-expanded={open} onClick={() => setOpen((value) => !value)}><MenuIcon size={20} /></button>
          {collapsed && <button className="icon-btn collapse-btn" aria-controls="main-sidebar" aria-expanded={false} aria-label={t('Expand sidebar (Ctrl+B)')} title={t('Expand sidebar (Ctrl+B)')} onClick={() => setCollapsed(false)}><PanelLeftOpen size={19} /></button>}
          <button className="palette-btn" onClick={() => setPalette(true)}><span>{t('Search or jump')}</span> <span className="kbd">{t('Ctrl K')}</span></button>
        </header>
        {children}
        <nav className="bottom-nav" aria-label={t('Quick navigation')}>
          <NavLink to="/" end><MessageSquare size={18} /><span>{t('Chat')}</span></NavLink>
          <NavLink to="/agents"><Users size={18} /><span>{t('Agents')}</span></NavLink>
          <NavLink to="/settings#system"><Settings size={18} /><span>{t('Settings')}</span></NavLink>
          <button type="button" className={open ? 'active' : ''} onClick={() => setOpen(true)}><MoreHorizontal size={18} /><span>{t('More')}</span></button>
        </nav>
        <Toaster />
      </div>
      {palette && (
        <div className="palette" onClick={() => setPalette(false)}>
          <div className="card" role="dialog" aria-label={t('Go to a page')} onClick={(event) => event.stopPropagation()}>
            <input autoFocus placeholder={t('Go to a page…')} aria-label={t('Search pages')} aria-controls="palette-list" aria-activedescendant={filtered[selected] ? `pal-${selected}` : undefined} value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => {
              if (event.key === 'ArrowDown') { event.preventDefault(); setSelected((value) => Math.min(filtered.length - 1, value + 1)); }
              if (event.key === 'ArrowUp') { event.preventDefault(); setSelected((value) => Math.max(0, value - 1)); }
              if (event.key === 'Enter' && filtered[selected]) go(filtered[selected].to);
            }} />
            <div className="palette-list" id="palette-list" role="listbox">
              {filtered.length === 0 && <p className="faint" style={{ padding: '8px 12px' }}>{t('No page matches “')}{query}”.</p>}
              {filtered.map((item, index) => (
                <div key={item.to} role="none">
                  {(index === 0 || filtered[index - 1]!.group !== item.group) && <div className="palette-group">{item.group}</div>}
                  <button id={`pal-${index}`} role="option" aria-selected={index === selected} className={index === selected ? 'active' : ''} onMouseEnter={() => setSelected(index)} onClick={() => go(item.to)}>
                    <item.icon aria-hidden /> {item.label} <small>{item.hint}</small>
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
