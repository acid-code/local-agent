/** Helpers for Windows 10/11 actionable Toast XML and local-agent:// protocol URLs. */

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

function escapeXml(value) {
  return String(value ?? '')
    .replace(CONTROL_CHARS, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function safeRoute(route) {
  return typeof route === 'string' && route.startsWith('/') ? route : '/';
}

function actionUrl({ action, route, approvalId }) {
  const encodedRoute = encodeURIComponent(safeRoute(route));
  if (approvalId && (action === 'approve' || action === 'deny')) {
    return `local-agent://approval/${encodeURIComponent(String(approvalId))}/${action}?route=${encodedRoute}`;
  }
  return `local-agent://open?route=${encodedRoute}&action=${encodeURIComponent(String(action || 'open'))}`;
}

function buildWindowsToastXml({ title, body, route, actions, approvalId, silent } = {}) {
  const cleanActions = Array.isArray(actions)
    ? actions
        .filter((item) => item && typeof item.title === 'string' && item.title.trim())
        .slice(0, 3)
    : [];
  const launch = `local-agent://open?route=${encodeURIComponent(safeRoute(route))}`;
  const scenarioAttr = cleanActions.length > 0 ? ' scenario="reminder"' : '';
  const audioNode = silent ? '<audio silent="true" />' : '';
  const actionsNode = cleanActions.length > 0
    ? `<actions>${cleanActions
        .map((item) => {
          const url = actionUrl({ action: item.action, route, approvalId });
          return `<action content="${escapeXml(item.title.trim().slice(0, 40))}" activationType="protocol" arguments="${escapeXml(url)}" />`;
        })
        .join('')}</actions>`
    : '';

  return (
    `<toast${scenarioAttr} activationType="protocol" launch="${escapeXml(launch)}">` +
    `<visual><binding template="ToastGeneric">` +
    `<text>${escapeXml(String(title || 'local-agent').slice(0, 120))}</text>` +
    `<text>${escapeXml(String(body || '').slice(0, 240))}</text>` +
    `</binding></visual>` +
    `${audioNode}${actionsNode}</toast>`
  );
}

function parseProtocolUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.toLowerCase().startsWith('local-agent://')) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'local-agent:') return null;
  const host = (parsed.hostname || '').toLowerCase();
  const route = safeRoute(parsed.searchParams.get('route') || '/');

  if (host === 'approval') {
    const parts = parsed.pathname.split('/').filter(Boolean);
    const approvalId = parts[0] ? decodeURIComponent(parts[0]) : '';
    const decision = parts[1] ? parts[1].toLowerCase() : '';
    if (!approvalId || (decision !== 'approve' && decision !== 'deny')) return null;
    return { kind: 'approval', approvalId, decision, route };
  }

  if (host === 'open') {
    return { kind: 'open', route };
  }

  return null;
}

module.exports = {
  escapeXml,
  buildWindowsToastXml,
  parseProtocolUrl,
};
