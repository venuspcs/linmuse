'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PORT = 17411;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'linmuse-smoke-'));
const allowed = path.join(tmp, 'allowed');
fs.mkdirSync(allowed);
fs.writeFileSync(path.join(allowed, 'hello.txt'), 'hello from allowlist\n');
fs.writeFileSync(path.join(tmp, 'secret.txt'), 'outside\n');
const config = path.join(tmp, 'settings.json');
fs.writeFileSync(config, JSON.stringify({
  version: 1, setupComplete: true, theme: 'dark', runOnStartup: false,
  daemonEnabled: true, bindHost: '127.0.0.1', port: PORT,
  token: 'test-agent-token', approvalToken: 'test-approval-token',
  permissions: { notifications: true, clipboard: false, files: true, shell: true, screenshot: false },
  allowlist: [allowed]
}, null, 2));

const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'daemon.js')], {
  env: { ...process.env, LINMUSE_CONFIG: config, LINMUSE_AUDIT: path.join(tmp, 'audit.jsonl'), LINMUSE_APPROVAL_TIMEOUT_MS: '1500' },
  stdio: ['ignore', 'pipe', 'pipe']
});

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
}

async function call(method, route, token, body) {
  const res = await fetch(`http://127.0.0.1:${PORT}${route}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  let json = null;
  try { json = await res.json(); } catch { /* no json */ }
  return { status: res.status, json };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  try {
    await sleep(600);
    let r = await call('GET', '/health');
    check('health ok', r.status === 200 && r.json.ok === true, `status ${r.status}`);

    r = await call('POST', '/notify', null, { title: 'x', body: 'y' });
    check('unauthorized rejected 401', r.status === 401, `status ${r.status}`);

    r = await call('POST', '/notify', 'wrong-token', { title: 'x', body: 'y' });
    check('wrong token rejected 401', r.status === 401, `status ${r.status}`);

    r = await call('POST', '/notify', 'test-agent-token', { title: 'Smoke', body: 'hello' });
    check('authorized notify accepted', r.status === 200 && r.json.accepted === true, `delivered=${r.json && r.json.delivered}`);

    r = await call('POST', '/files/read', 'test-agent-token', { path: path.join(allowed, 'hello.txt') });
    check('allowlisted file read', r.status === 200 && /hello from allowlist/.test(r.json.content || ''));

    r = await call('POST', '/files/read', 'test-agent-token', { path: path.join(tmp, 'secret.txt') });
    check('outside allowlist denied', r.status === 403, `status ${r.status}`);

    r = await call('POST', '/files/read', 'test-agent-token', { path: path.join(allowed, '..', 'secret.txt') });
    check('path traversal denied', r.status === 403, `status ${r.status}`);

    r = await call('POST', '/clipboard/read', 'test-agent-token', {});
    check('clipboard off denied', r.status === 403, `status ${r.status}`);

    const marker = path.join(tmp, 'shell-ran.txt');
    const shellPromise = call('POST', '/shell', 'test-agent-token', { command: `touch ${marker}` });
    await sleep(300);
    check('shell waits for approval', !fs.existsSync(marker));
    r = await shellPromise;
    check('shell without approval not executed', r.status === 403 && !fs.existsSync(marker), `status ${r.status}`);

    const shell2 = call('POST', '/shell', 'test-agent-token', { command: `touch ${marker} && echo approved-run` });
    await sleep(300);
    const pending = await call('GET', '/approvals', 'test-approval-token');
    check('approval listed for UI token', pending.status === 200 && pending.json.pending.length === 1);
    const badApprove = await call('POST', `/approvals/${pending.json.pending[0].id}`, 'test-agent-token', { approved: true });
    check('agent token cannot self-approve', badApprove.status === 401, `status ${badApprove.status}`);
    await call('POST', `/approvals/${pending.json.pending[0].id}`, 'test-approval-token', { approved: true });
    r = await shell2;
    check('approved shell executes', r.status === 200 && fs.existsSync(marker) && /approved-run/.test(r.json.stdout || ''));

    r = await call('GET', '/audit', 'test-agent-token');
    check('audit log returns entries', r.status === 200 && r.json.entries.length >= 8, `${r.json && r.json.entries.length} entries`);
  } finally {
    child.kill();
    const failed = results.filter((x) => !x.ok).length;
    console.log(`\n${results.length - failed}/${results.length} smoke checks passed`);
    process.exit(failed ? 1 : 0);
  }
})();
