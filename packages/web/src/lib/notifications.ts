/** Desktop + browser notification helpers (Electron native notifications when present, Service Worker + Web Notification API fallback). */

export const DESKTOP_NOTIFY_KEY = 'la-desktop-notify';
export const DESKTOP_NOTIFY_ALWAYS_URGENT_KEY = 'la-desktop-notify-always-urgent';

export interface DesktopNotificationAction {
  action: string;
  title: string;
}

export function desktopNotifyEnabled(): boolean {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(DESKTOP_NOTIFY_KEY) !== 'off' : true;
  } catch {
    return true;
  }
}

export function setDesktopNotifyEnabled(enabled: boolean) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(DESKTOP_NOTIFY_KEY, enabled ? 'on' : 'off');
  } catch { /* ignore */ }
}

export function desktopNotifyAlwaysUrgent(): boolean {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(DESKTOP_NOTIFY_ALWAYS_URGENT_KEY) !== 'off' : true;
  } catch {
    return true;
  }
}

export function setDesktopNotifyAlwaysUrgent(enabled: boolean) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(DESKTOP_NOTIFY_ALWAYS_URGENT_KEY, enabled ? 'on' : 'off');
  } catch { /* ignore */ }
}

export function shouldSendNotification(input: {
  kind: 'approval' | 'secret' | 'done';
  status?: string;
  focused: boolean;
  hidden: boolean;
  muted?: boolean;
  enabled: boolean;
  samePersona?: boolean;
  alwaysUrgent?: boolean;
}): boolean {
  if (!input.enabled || input.muted) return false;
  if (input.kind === 'approval' || input.kind === 'secret') {
    if (input.alwaysUrgent) return true;
    return !input.focused || input.hidden || !input.samePersona;
  }
  if (!input.focused || input.hidden) {
    return input.status === 'completed' || input.status === 'failed';
  }
  return false;
}

export interface DesktopNotifyActionEvent {
  kind: 'approval' | 'open';
  approvalId?: string;
  decision?: 'approve' | 'deny';
  route?: string;
}

type DesktopNotifyBridge = {
  notify?: (payload: {
    title: string;
    body: string;
    route?: string;
    tag?: string;
    approvalId?: string;
    actions?: DesktopNotificationAction[];
    flash?: boolean;
    urgent?: boolean;
    silent?: boolean;
  }) => Promise<{ ok?: boolean }>;
  onNotificationAction?: (callback: (payload: DesktopNotifyActionEvent) => void) => () => void;
};

function getBridge(): DesktopNotifyBridge | undefined {
  return typeof window !== 'undefined' ? (window as unknown as { localAgent?: DesktopNotifyBridge }).localAgent : undefined;
}

async function getReadyRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  try {
    const existing = await navigator.serviceWorker.getRegistration();
    if (existing?.active) return existing;
    const reg = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 1200)),
    ]);
    return reg && reg.active ? reg : (existing ?? null);
  } catch {
    return null;
  }
}

export async function getNotificationStatus(): Promise<{
  channel: 'desktop' | 'service-worker' | 'web' | 'unsupported';
  permission: NotificationPermission | 'native' | 'unsupported';
  supportsButtons: boolean;
}> {
  const bridge = getBridge();
  if (bridge && typeof bridge.notify === 'function') {
    return { channel: 'desktop', permission: 'native', supportsButtons: true };
  }
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return { channel: 'unsupported', permission: 'unsupported', supportsButtons: false };
  }
  const sw = await getReadyRegistration();
  if (sw) {
    return { channel: 'service-worker', permission: window.Notification.permission, supportsButtons: true };
  }
  return { channel: 'web', permission: window.Notification.permission, supportsButtons: false };
}

export async function requestNotificationPermission(): Promise<'granted' | 'denied' | 'default' | 'native' | 'unsupported'> {
  const bridge = getBridge();
  if (bridge && typeof bridge.notify === 'function') return 'native';
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
  if (window.Notification.permission === 'granted' || window.Notification.permission === 'denied') {
    return window.Notification.permission;
  }
  try {
    return await window.Notification.requestPermission();
  } catch {
    return 'default';
  }
}

export async function sendDesktopNotification(input: {
  title: string;
  body: string;
  route?: string;
  tag?: string;
  urgent?: boolean;
  approvalId?: string;
  requireInteraction?: boolean;
  actions?: DesktopNotificationAction[];
}): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  const bridge = getBridge();
  if (bridge && typeof bridge.notify === 'function') {
    try {
      const res = await bridge.notify({
        title: input.title,
        body: input.body,
        route: input.route,
        tag: input.tag,
        approvalId: input.approvalId,
        actions: input.actions,
        flash: input.urgent ?? true,
        urgent: input.urgent,
      });
      if (res?.ok) return true;
    } catch { /* fall through to Web Notification */ }
  }
  if (!('Notification' in window)) return false;
  let perm = window.Notification.permission;
  if (perm === 'default') {
    try { perm = await window.Notification.requestPermission(); } catch { return false; }
  }
  if (perm !== 'granted') return false;

  const title = input.title.slice(0, 120);
  const body = input.body.slice(0, 240);
  const requireInteraction = Boolean(input.requireInteraction ?? input.urgent);
  const sw = await getReadyRegistration();
  if (sw && typeof sw.showNotification === 'function') {
    try {
      const opts: NotificationOptions & { actions?: DesktopNotificationAction[]; badge?: string } = {
        body,
        tag: input.tag,
        icon: '/apple-touch-icon.png',
        badge: '/favicon.svg',
        requireInteraction,
        data: { url: input.route || '/', approvalId: input.approvalId },
      };
      if (input.actions && input.actions.length > 0) {
        opts.actions = input.actions.slice(0, 3);
      }
      await sw.showNotification(title, opts);
      return true;
    } catch { /* fall through to plain window.Notification */ }
  }

  const n = new window.Notification(title, {
    body,
    tag: input.tag,
    icon: '/apple-touch-icon.png',
    requireInteraction,
  });
  n.onclick = () => {
    try { window.focus(); } catch { /* ignore */ }
    if (input.route && input.route.startsWith('/')) {
      window.dispatchEvent(new CustomEvent('la:navigate', { detail: input.route }));
    }
    n.close();
  };
  return true;
}

export async function closeDesktopNotification(tag: string): Promise<void> {
  if (!tag || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg || typeof reg.getNotifications !== 'function') return;
    const list = await reg.getNotifications({ tag });
    for (const item of list) item.close();
  } catch { /* ignore */ }
}
