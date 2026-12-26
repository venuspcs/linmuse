'use strict';
/*
 * LinMuse.ai local permission daemon.
 * Plain Node, no external dependencies.
 *
 * Security model:
 * - Bearer token (agent token) on every route except GET /health.
 * - Separate approval token, known only to the local UI, gates approval
 *   decisions so the agent can never approve its own shell/screenshot asks.
 * - Every call, allowed or denied, appends one JSON line to the audit log.
 * - Settings reload from disk on every request, so toggles and the kill
 *   switch take effect immediately.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, exec } = require('child_process');
const { spawn } = require('child_process');
const { loadSettings } = require('./settings');
const sudoSession = require('./sudo-session');

const configPath = process.env.LINMUSE_CONFIG
  || path.join(process.env.HOME || '.', '.config', 'linmuse', 'settings.json');
const auditPath = process.env.LINMUSE_AUDIT
  || path.join(path.dirname(configPath), 'audit.jsonl');

const APPROVAL_TIMEOUT_MS = Number(process.env.LINMUSE_APPROVAL_TIMEOUT_MS || 120000);
const approvals = new Map(); // id -> {kind, detail, resolve, timer, createdAt}

function audit(entry) {
  try {
    fs.mkdirSync(path.dirname(auditPath), { recursive: true });
    fs.appendFileSync(auditPath, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
  } catch { /* audit failure never crashes the daemon */ }
}

function tokenMatches(given, expected) {
  if (!given || !expected) return false;
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function bearer(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7) : '';
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1024 * 1024) req.destroy(); });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

function requestApproval(kind, detail) {
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      approvals.delete(id);
      resolve(false);
    }, APPROVAL_TIMEOUT_MS);
    approvals.set(id, { id, kind, detail, createdAt: new Date().toISOString(), resolve, timer });
  });
}

function insideAllowlist(settings, target) {
  let real;
  try { real = fs.realpathSync(target); } catch { return null; }
  for (const root of settings.allowlist) {
    let realRoot;
    try { realRoot = fs.realpathSync(root); } catch { continue; }
    if (real === realRoot || real.startsWith(realRoot + path.sep)) return real;
  }
  return null;
}

function tryExecFile(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 10000, maxBuffer: 8 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      resolve({ err, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

// Runs a capture/clipboard tool inside the sandbox first; when the tool is
// missing there and host access is allowed, tries the same tool on the host.
async function tryToolAnywhere(cmd, args, opts = {}) {
  const local = await tryExecFile(cmd, args, opts);
  if (!local.err) return { ...local, where: cmd };
  if (sudoSession.IN_FLATPAK && await sudoSession.hostWorks()) {
    const host = await sudoSession.run('flatpak-spawn', ['--host', cmd, ...args], { timeout: 10000 });
    if (host.code === 0) return { err: null, stdout: host.stdout, stderr: host.stderr, where: cmd + ' on the host' };
  }
  return { ...local, where: cmd };
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const route = `${req.method} ${url.pathname}`;
  const settings = loadSettings(configPath);
  const body = req.method === 'POST' ? await readBody(req) : {};
  const log = (decision, detail) => audit({ route, decision, detail: detail || '' });

  if (route === 'GET /health') {
    log('allowed', 'health');
    return send(res, 200, { ok: true, name: 'LinMuse.ai daemon', version: '0.1.0', daemonEnabled: settings.daemonEnabled });
  }

  const isApprovalRoute = url.pathname.startsWith('/approvals') || url.pathname.startsWith('/sudo/');
  const authed = isApprovalRoute
    ? tokenMatches(bearer(req), settings.approvalToken)
    : tokenMatches(bearer(req), settings.token);
  if (!authed) {
    log('denied', 'bad token');
    return send(res, 401, { ok: false, error: 'unauthorized' });
  }
  if (!settings.daemonEnabled && !isApprovalRoute) {
    log('denied', 'kill switch off');
    return send(res, 403, { ok: false, error: 'daemon disabled by kill switch' });
  }

  const perm = settings.permissions;

  // Sudo helper control channel: only the local UI (approval token) may use it.
  if (url.pathname.startsWith('/sudo/')) {
    if (!tokenMatches(bearer(req), settings.approvalToken)) {
      log('denied', 'sudo helper needs the local UI token');
      return send(res, 401, { ok: false, error: 'unauthorized' });
    }
    if (route === 'GET /sudo/status') {
      return send(res, 200, { ok: true, ...(await sudoSession.capabilities()) });
    }
    if (route === 'POST /sudo/unlock') {
      const result = await sudoSession.unlock(typeof body.password === 'string' ? body.password : '');
      log(result.ok ? 'allowed' : 'denied', result.ok
        ? (result.passwordless ? 'sudo unlocked (no password needed on this account)' : 'sudo unlocked for this session')
        : 'sudo unlock failed: ' + (result.reason || 'unknown'));
      return send(res, result.ok ? 200 : 403, result);
    }
    if (route === 'POST /sudo/lock') {
      sudoSession.clear();
      log('allowed', 'sudo locked; session password cleared');
      return send(res, 200, { ok: true, ...sudoSession.status() });
    }
    return send(res, 404, { ok: false, error: 'unknown route' });
  }

  if (route === 'GET /audit') {
    let lines = [];
    try { lines = fs.readFileSync(auditPath, 'utf8').trim().split('\n').filter(Boolean); } catch { /* empty */ }
    const entries = lines.slice(-100).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    log('allowed', 'audit read');
    return send(res, 200, { ok: true, entries });
  }

  if (route === 'GET /approvals') {
    const pending = [...approvals.values()].map(({ id, kind, detail, createdAt }) => ({ id, kind, detail, createdAt }));
    return send(res, 200, { ok: true, pending });
  }

  const approvalMatch = url.pathname.match(/^\/approvals\/([0-9a-f-]+)$/);
  if (req.method === 'POST' && approvalMatch) {
    const item = approvals.get(approvalMatch[1]);
    if (!item) { log('denied', 'unknown approval id'); return send(res, 404, { ok: false, error: 'unknown approval' }); }
    approvals.delete(item.id);
    clearTimeout(item.timer);
    const approved = body.approved === true;
    log(approved ? 'allowed' : 'denied', `approval ${item.kind}: ${item.detail}`);
    item.resolve(approved);
    return send(res, 200, { ok: true, approved });
  }

  if (route === 'POST /notify') {
    if (!perm.notifications) { log('denied', 'notifications off'); return send(res, 403, { ok: false, error: 'notifications permission is off' }); }
    const title = String(body.title || 'LinMuse.ai').slice(0, 120);
    const text = String(body.body || '').slice(0, 500);
    const r = await tryExecFile('notify-send', [title, text]);
    log('allowed', `notify: ${title}`);
    return send(res, 200, { ok: true, accepted: true, delivered: !r.err });
  }

  if (route === 'POST /clipboard/read') {
    if (!perm.clipboard) { log('denied', 'clipboard off'); return send(res, 403, { ok: false, error: 'clipboard permission is off' }); }
    for (const [cmd, args] of [['wl-paste', ['--no-newline']], ['xclip', ['-selection', 'clipboard', '-o']], ['xsel', ['--clipboard', '--output']]]) {
      const r = await tryToolAnywhere(cmd, args);
      if (!r.err) { log('allowed', `clipboard read via ${r.where}`); return send(res, 200, { ok: true, text: r.stdout }); }
    }
    log('denied', 'no clipboard tool available');
    return send(res, 501, { ok: false, error: 'no clipboard tool available (install wl-clipboard, xclip, or xsel)' });
  }

  if (route === 'POST /files/list' || route === 'POST /files/read') {
    if (!perm.files) { log('denied', 'files off'); return send(res, 403, { ok: false, error: 'file permission is off' }); }
    const target = String(body.path || '');
    const real = target ? insideAllowlist(settings, target) : null;
    if (!real) { log('denied', `outside allowlist: ${target}`); return send(res, 403, { ok: false, error: 'path is outside the allowlisted folders' }); }
    if (route === 'POST /files/list') {
      const names = fs.readdirSync(real, { withFileTypes: true })
        .map((d) => ({ name: d.name, type: d.isDirectory() ? 'dir' : 'file' }));
      log('allowed', `list ${real}`);
      return send(res, 200, { ok: true, path: real, entries: names });
    }
    const stat = fs.statSync(real);
    if (!stat.isFile()) { log('denied', `not a file: ${real}`); return send(res, 400, { ok: false, error: 'not a file' }); }
    if (stat.size > 2 * 1024 * 1024) { log('denied', `too large: ${real}`); return send(res, 413, { ok: false, error: 'file larger than 2 MB' }); }
    log('allowed', `read ${real}`);
    return send(res, 200, { ok: true, path: real, content: fs.readFileSync(real, 'utf8') });
  }

  if (route === 'POST /shell') {
    if (!perm.shell) { log('denied', 'shell off'); return send(res, 403, { ok: false, error: 'shell permission is off' }); }
    const command = String(body.command || '').slice(0, 2000);
    if (!command) return send(res, 400, { ok: false, error: 'command is required' });
    log('pending', `shell approval requested: ${command}`);
    const approved = await requestApproval('shell', command);
    if (!approved) { log('denied', `shell not approved: ${command}`); return send(res, 403, { ok: false, error: 'command was not approved' }); }
    const prep = await sudoSession.prepareShell(command);
    const finalCommand = sudoSession.wrapCommand(command, prep);
    const result = await runShell(finalCommand, prep);
    if (prep.sudo && prep.note === 'sudo is locked' && result.code !== 0) {
      result.stderr = (result.stderr ? result.stderr + '\n' : '') + 'LinMuse.ai: sudo is locked for this session. Unlock sudo from the LinMuse.ai tray or settings to let approved commands use sudo.';
    }
    if (prep.sudo && sudoSession.status().passwordStored && result.code !== 0
        && /incorrect password|a password is required|no password was provided/i.test(result.stderr)) {
      if (!(await sudoSession.passwordStillValid())) {
        sudoSession.clear();
        result.stderr += '\nLinMuse.ai: the stored sudo password no longer works and is cleared. Unlock sudo again from LinMuse.ai.';
      }
    }
    log('allowed', `shell executed${prep.host ? ' on the host' : ''}: ${command} (exit ${result.code})`);
    return send(res, 200, { ok: true, ...result });
  }

  if (route === 'POST /screenshot') {
    if (!perm.screenshot) { log('denied', 'screenshot off'); return send(res, 403, { ok: false, error: 'screenshot permission is off' }); }
    log('pending', 'screenshot approval requested');
    const approved = await requestApproval('screenshot', 'Take a screenshot of the desktop');
    if (!approved) { log('denied', 'screenshot not approved'); return send(res, 403, { ok: false, error: 'screenshot was not approved' }); }
    // The app config dir is visible at the same path on the host, so host
    // capture tools can write the image where the sandbox reads it.
    const shotDir = sudoSession.IN_FLATPAK ? path.dirname(configPath) : require('os').tmpdir();
    const tmp = path.join(shotDir, `linmuse-shot-${Date.now()}.png`);
    for (const [cmd, args] of [['grim', [tmp]], ['scrot', [tmp]], ['import', ['-window', 'root', tmp]], ['gnome-screenshot', ['-f', tmp]], ['spectacle', ['-b', '-n', '-o', tmp]]]) {
      const r = await tryToolAnywhere(cmd, args);
      if (!r.err && fs.existsSync(tmp)) {
        const png = fs.readFileSync(tmp).toString('base64');
        fs.unlinkSync(tmp);
        log('allowed', `screenshot via ${cmd}`);
        return send(res, 200, { ok: true, format: 'png', base64: png });
      }
    }
    // Last resort on X11: ffmpeg's x11grab, tried on the host first when allowed.
    if (process.env.DISPLAY) {
      const ff = ['-loglevel', 'error', '-y', '-f', 'x11grab', '-i', process.env.DISPLAY, '-frames:v', '1', tmp];
      let ok = false;
      if (sudoSession.IN_FLATPAK && await sudoSession.hostWorks()) {
        const host = await sudoSession.run('flatpak-spawn', ['--host', 'ffmpeg', ...ff], { timeout: 15000 });
        ok = host.code === 0 && fs.existsSync(tmp);
        if (ok) log('allowed', 'screenshot via ffmpeg on the host');
      }
      if (!ok) {
        const local = await tryExecFile('ffmpeg', ff, { timeout: 15000 });
        ok = !local.err && fs.existsSync(tmp);
        if (ok) log('allowed', 'screenshot via ffmpeg');
      }
      if (ok) {
        const png = fs.readFileSync(tmp).toString('base64');
        fs.unlinkSync(tmp);
        return send(res, 200, { ok: true, format: 'png', base64: png });
      }
    }
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    log('denied', 'no screenshot tool available');
    return send(res, 501, { ok: false, error: 'no screenshot tool available (install grim, scrot, or ffmpeg); portal capture arrives in a later version' });
  }

  log('denied', 'unknown route');
  return send(res, 404, { ok: false, error: 'unknown route' });
}

function runShell(command, prep) {
  return new Promise((resolve) => {
    const limit = 1024 * 1024;
    let child;
    const env = { ...process.env, ...prep.env };
    try {
      if (prep.host) {
        const envArgs = Object.entries(prep.env).map(([k, v]) => `--env=${k}=${v}`);
        child = spawn('flatpak-spawn', ['--host', ...envArgs, 'sh', '-c', command], { stdio: ['ignore', 'pipe', 'pipe'], env });
      } else {
        child = spawn('sh', ['-c', command], { stdio: ['ignore', 'pipe', 'pipe'], env });
      }
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: String(err.message) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch { /* gone */ } }, 30000);
    child.stdout.on('data', (c) => { if (stdout.length < limit) stdout += c; });
    child.stderr.on('data', (c) => { if (stderr.length < limit) stderr += c; });
    child.on('error', (err) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: stderr || String(err.message) }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: timedOut ? 124 : (code === null ? -1 : code), stdout, stderr });
    });
  });
}

function start() {
  const settings = loadSettings(configPath);
  const host = process.env.LINMUSE_BIND || settings.bindHost || '127.0.0.1';
  const port = Number(process.env.LINMUSE_PORT || settings.port || 7411);
  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => send(res, 500, { ok: false, error: 'internal error' }));
  });
  server.listen(port, host, () => {
    audit({ route: 'daemon', decision: 'allowed', detail: `listening on ${host}:${port}` });
    console.log(`LinMuse.ai daemon listening on http://${host}:${port}`);
  });
  return server;
}

if (require.main === module) {
  start();
  const bye = () => { sudoSession.clear(); process.exit(0); };
  process.on('SIGTERM', bye);
  process.on('SIGINT', bye);
  process.on('disconnect', bye);
  process.on('message', (msg) => { if (msg && msg.type === 'clear-sudo') sudoSession.clear(); });
}
module.exports = { start };
