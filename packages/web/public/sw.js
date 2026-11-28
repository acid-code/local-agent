const CACHE = 'local-agent-shell-v4';
const SHELL = ['/', '/manifest.webmanifest', '/favicon.svg', '/apple-touch-icon.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)))).then(() => self.clients.claim()));
});

async function notifyClients(message) {
  const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const client of list) {
    try {
      client.postMessage(message);
    } catch { /* ignore */ }
  }
}

async function focusOrOpen(route) {
  const target = typeof route === 'string' && route.startsWith('/') ? route : '/';
  const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const client of list) {
    try {
      if (new URL(client.url).origin === self.location.origin) {
        await client.focus();
        client.postMessage({ type: 'la:navigate', route: target });
        return;
      }
    } catch { /* try next client */ }
  }
  await self.clients.openWindow(target);
}

self.addEventListener('push', (event) => {
  const data = event.data ? event.data.json() : { title: 'local-agent', body: 'Something needs you.' };
  const options = {
    body: data.body || '',
    icon: '/apple-touch-icon.png',
    badge: '/favicon.svg',
    data: { url: data.route || '/' },
  };
  if (data.kind === 'approval' && data.approvalId) {
    options.tag = `approval-${data.approvalId}`;
    options.requireInteraction = true;
    options.data = { url: data.route || '/', approvalId: data.approvalId, risk: data.risk || 'high' };
    options.actions = [
      { action: 'approve', title: 'Approve' },
      { action: 'deny', title: 'Deny' },
    ];
  }
  event.waitUntil(self.registration.showNotification(data.title || 'local-agent', options));
});

async function decide(id, decision) {
  if (id === 'test') {
    await notifyClients({ type: 'la:approval-decided', id: 'test', decision, ok: true });
    await self.registration.showNotification('local-agent', {
      body: `Test action clicked: ${decision === 'approve' ? 'Approve' : 'Deny'}`,
      tag: 'approval-test',
      icon: '/apple-touch-icon.png',
      silent: true,
    });
    return;
  }
  let text = 'Could not reach local-agent. Open the app to decide.';
  let ok = false;
  try {
    const response = await fetch(`/api/approvals/${encodeURIComponent(id)}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision }),
    });
    ok = response.ok;
    text = response.ok
      ? (decision === 'approve' ? 'Approved' : 'Denied')
      : response.status === 409
        ? 'Already decided'
        : text;
  } catch { /* keep fallback error message */ }
  await notifyClients({ type: 'la:approval-decided', id, decision, ok });
  await self.registration.showNotification('local-agent', {
    body: text,
    tag: `approval-${id}`,
    icon: '/apple-touch-icon.png',
    silent: true,
  });
}

self.addEventListener('notificationclick', (event) => {
  const data = event.notification.data || {};
  event.notification.close();
  if (data.approvalId && (event.action === 'approve' || event.action === 'deny')) {
    event.waitUntil(decide(data.approvalId, event.action));
    return;
  }
  event.waitUntil(focusOrOpen(data.url || '/'));
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.pathname.startsWith('/api/')) return;
  event.respondWith(fetch(event.request).then((response) => {
    const copy = response.clone();
    caches.open(CACHE).then((cache) => cache.put(event.request, copy));
    return response;
  }).catch(() => caches.match(event.request)));
});
