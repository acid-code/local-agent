const test = require('node:test');
const assert = require('node:assert/strict');
const { escapeXml, buildWindowsToastXml, parseProtocolUrl } = require('../notifications');

test('escapeXml escapes XML entities and strips unsafe control chars', () => {
  assert.equal(escapeXml('A & B <tag> "hi" \'yo\'\x00\x07'), 'A &amp; B &lt;tag&gt; &quot;hi&quot; &apos;yo&apos;');
});

test('buildWindowsToastXml builds reminder toast with Approve & Deny protocol buttons', () => {
  const xml = buildWindowsToastXml({
    title: 'Coder — Approval needed',
    body: 'Run git push origin main & deploy <prod>?',
    route: '/?persona=ag_1',
    approvalId: 'apr_42',
    actions: [
      { action: 'approve', title: 'Approve' },
      { action: 'deny', title: 'Deny' },
    ],
  });

  assert.match(xml, /^<toast scenario="reminder" activationType="protocol" launch="local-agent:\/\/open\?route=%2F%3Fpersona%3Dag_1">/);
  assert.match(xml, /<text>Coder — Approval needed<\/text>/);
  assert.match(xml, /<text>Run git push origin main &amp; deploy &lt;prod&gt;\?<\/text>/);
  assert.match(xml, /<action content="Approve" activationType="protocol" arguments="local-agent:\/\/approval\/apr_42\/approve\?route=%2F%3Fpersona%3Dag_1" \/>/);
  assert.match(xml, /<action content="Deny" activationType="protocol" arguments="local-agent:\/\/approval\/apr_42\/deny\?route=%2F%3Fpersona%3Dag_1" \/>/);
  assert.doesNotMatch(xml, /<audio silent="true"/);
});

test('buildWindowsToastXml includes silent audio and omits reminder without actions', () => {
  const xml = buildWindowsToastXml({
    title: 'Done',
    body: 'Finished.',
    silent: true,
    actions: [],
  });
  assert.match(xml, /^<toast activationType="protocol"/);
  assert.match(xml, /<audio silent="true" \/>/);
  assert.doesNotMatch(xml, /<actions>/);
});

test('parseProtocolUrl handles approval, open, and invalid URLs cleanly', () => {
  assert.deepEqual(
    parseProtocolUrl('local-agent://approval/apr_123/approve?route=%2F%3Fpersona%3Dabc'),
    { kind: 'approval', approvalId: 'apr_123', decision: 'approve', route: '/?persona=abc' },
  );
  assert.deepEqual(
    parseProtocolUrl('local-agent://approval/apr_123/deny'),
    { kind: 'approval', approvalId: 'apr_123', decision: 'deny', route: '/' },
  );
  assert.deepEqual(
    parseProtocolUrl('local-agent://open?route=%2Fsettings%23vault'),
    { kind: 'open', route: '/settings#vault' },
  );
  // Reject non-local routes
  assert.deepEqual(
    parseProtocolUrl('local-agent://open?route=https://evil.example'),
    { kind: 'open', route: '/' },
  );
  assert.equal(parseProtocolUrl('https://example.com'), null);
  assert.equal(parseProtocolUrl('local-agent://approval/apr_123/maybe'), null);
});
