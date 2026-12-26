'use strict';
/*
 * LinMuse.ai one-time sudo password helper (session side, runs in the daemon).
 *
 * - The password lives only in this process's memory (a Buffer). It is never
 *   written to disk, never put in the environment, never logged or audited.
 * - sudo never receives the password on its command line or stdin. Instead
 *   sudo -A calls a tiny askpass shim, and the shim fetches the password over
 *   a private channel (an inherited socketpair inside the sandbox, or a
 *   127.0.0.1 socket guarded by a random nonce when commands run on the host).
 * - Everything is cleared when the app quits, when the user locks sudo, or
 *   when sudo rejects the stored password.
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const IN_FLATPAK = fs.existsSync('/.flatpak-info');
const MAX_PASSWORD = 512;

let secret = null;          // Buffer | null
let unlockedNoPassword = false;
let hostAvailable = null;   // null = unknown
let shimDir = null;
let tcpServer = null;
let tcpPort = 0;
let nonce = crypto.randomBytes(24).toString('hex');

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], ...opts.spawn });
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: String(err && err.message), error: err });
      return;
    }
    let stdout = '';
    let stderr = '';
    let done = false;
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, opts.timeout || 20000);
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', (err) => {
      if (done) return;
      done = true; clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr || String(err.message), error: err });
    });
    child.on('close', (code) => {
      if (done) return;
      done = true; clearTimeout(timer);
      resolve({ code: code === null ? -1 : code, stdout, stderr });
    });
    if (opts.input !== undefined) child.stdin.end(opts.input); else child.stdin.end();
  });
}

async function hostWorks() {
  if (!IN_FLATPAK) return false;
  if (hostAvailable !== null) return hostAvailable;
  const r = await run('flatpak-spawn', ['--host', 'sh', '-c', 'command -v sudo >/dev/null && echo yes || echo nosudo'], { timeout: 8000 });
  hostAvailable = r.code === 0 && /yes/.test(r.stdout);
  return hostAvailable;
}

// Runs a program where sudo lives: on the host when inside a Flatpak that may
// talk to the host, otherwise directly (source runs, non-Flatpak installs).
async function runSudoSide(args, opts = {}) {
  if (await hostWorks()) {
    const envArgs = [];
    for (const [k, v] of Object.entries(opts.env || {})) envArgs.push(`--env=${k}=${v}`);
    return run('flatpak-spawn', ['--host', ...envArgs, ...args], opts);
  }
  return run(args[0], args.slice(1), { ...opts, spawn: { env: { ...process.env, ...(opts.env || {}) } } });
}

function ensureShims() {
  if (shimDir) return shimDir;
  const dir = path.join(process.env.LINMUSE_RUNTIME_DIR || path.dirname(process.env.LINMUSE_CONFIG || '.'), 'sudo-helper');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const askpass = path.join(dir, 'askpass.sh');
  // Contains no secret. Fetches the password from the session over 127.0.0.1,
  // proving it knows the per-session nonce. Works the same on the host.
  fs.writeFileSync(askpass, [
    '#!/bin/sh',
    '# LinMuse.ai sudo askpass shim. Holds no password; asks the running LinMuse.ai session.',
    '[ -n "$LINMUSE_ASKPASS_PORT" ] || exit 1',
    'if command -v python3 >/dev/null 2>&1; then',
    '  exec python3 -c \'import os,socket,sys',
    's=socket.create_connection(("127.0.0.1",int(os.environ["LINMUSE_ASKPASS_PORT"])),5)',
    's.sendall((os.environ.get("LINMUSE_ASKPASS_NONCE","")+"\\n").encode())',
    'd=b""',
    'while True:',
    '    c=s.recv(4096)',
    '    if not c: break',
    '    d+=c',
    'sys.stdout.buffer.write(d)\'',
    'fi',
    'if [ -n "$BASH_VERSION" ] || [ -x /bin/bash ]; then',
    '  exec /bin/bash -c \'exec 3<>/dev/tcp/127.0.0.1/$LINMUSE_ASKPASS_PORT || exit 1; printf "%s\\n" "$LINMUSE_ASKPASS_NONCE" >&3; cat <&3\'',
    'fi',
    'exit 1',
    ''
  ].join('\n'), { mode: 0o700 });
  fs.chmodSync(askpass, 0o700);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true, mode: 0o700 });
  const sudoShim = path.join(bin, 'sudo');
  // Adds -A so sudo asks the shim instead of a terminal. Leaves explicit
  // -A/-S/-n/-k style calls alone only when they already pick a source.
  fs.writeFileSync(sudoShim, [
    '#!/bin/sh',
    'real=""',
    'IFS=:',
    'for d in $LINMUSE_REAL_PATH; do',
    '  [ "$d" = "$(dirname "$0")" ] && continue',
    '  if [ -x "$d/sudo" ] && [ ! -d "$d/sudo" ]; then real="$d/sudo"; break; fi',
    'done',
    'unset IFS',
    '[ -n "$real" ] || real=/usr/bin/sudo',
    'for a in "$@"; do',
    '  case "$a" in',
    '    --) break ;;',
    '    -A|--askpass|-S|--stdin|-n|--non-interactive) exec "$real" "$@" ;;',
    '  esac',
    'done',
    'exec "$real" -A "$@"',
    ''
  ].join('\n'), { mode: 0o700 });
  fs.chmodSync(sudoShim, 0o700);
  shimDir = dir;
  return dir;
}

function startTcpServer() {
  if (tcpServer) return Promise.resolve(tcpPort);
  return new Promise((resolve) => {
    tcpServer = net.createServer((sock) => {
      sock.setTimeout(5000, () => sock.destroy());
      let buf = '';
      sock.on('data', (c) => {
        buf += c;
        if (!buf.includes('\n')) { if (buf.length > 200) sock.destroy(); return; }
        const given = Buffer.from(buf.split('\n')[0]);
        const want = Buffer.from(nonce);
        const ok = given.length === want.length && crypto.timingSafeEqual(given, want);
        if (ok && secret) sock.end(Buffer.concat([secret, Buffer.from('\n')]));
        else sock.end();
        buf = '';
      });
      sock.on('error', () => {});
    });
    tcpServer.on('error', () => { tcpServer = null; resolve(0); });
    tcpServer.listen(0, '127.0.0.1', () => { tcpPort = tcpServer.address().port; resolve(tcpPort); });
  });
}

function status() {
  return {
    unlocked: Boolean(secret) || unlockedNoPassword,
    passwordStored: Boolean(secret),
    passwordless: unlockedNoPassword,
    inFlatpak: IN_FLATPAK
  };
}

async function capabilities() {
  const host = await hostWorks();
  let sudoFound = host;
  if (!IN_FLATPAK) {
    const r = await run('sh', ['-c', 'command -v sudo']);
    sudoFound = r.code === 0;
  }
  return { ...status(), hostAccess: host, sudoFound, hostBlocked: IN_FLATPAK && !host };
}

function clear() {
  if (secret) secret.fill(0);
  secret = null;
  unlockedNoPassword = false;
  nonce = crypto.randomBytes(24).toString('hex');
}

async function unlock(password) {
  const pw = typeof password === 'string' ? password : '';
  if (pw.length > MAX_PASSWORD || pw.includes('\n') || pw.includes('\0')) {
    return { ok: false, reason: 'invalid', message: 'That password has characters sudo cannot read. Try again.' };
  }
  const caps = await capabilities();
  if (!caps.sudoFound) {
    return { ok: false, reason: caps.hostBlocked ? 'host-blocked' : 'no-sudo',
      message: caps.hostBlocked
        ? 'LinMuse.ai cannot reach sudo on this computer from inside its sandbox.'
        : 'sudo is not installed on this computer.' };
  }
  // Passwordless sudo (NOPASSWD) needs nothing stored.
  const noPass = await runSudoSide(['sudo', '-n', '-v'], { timeout: 10000 });
  if (noPass.code === 0) {
    clear();
    unlockedNoPassword = true;
    return { ok: true, passwordless: true };
  }
  if (!pw) return { ok: false, reason: 'empty', message: 'Enter your sudo password, or choose Skip for now.' };
  // -k drops any cached approval so the password itself gets checked.
  const input = Buffer.concat([Buffer.from(pw, 'utf8'), Buffer.from('\n')]);
  const check = await runSudoSide(['sudo', '-S', '-k', '-p', '', '-v'], { input, timeout: 20000 });
  input.fill(0);
  if (check.code === 0) {
    clear();
    secret = Buffer.from(pw, 'utf8');
    ensureShims();
    await startTcpServer();
    return { ok: true, passwordless: false };
  }
  const err = (check.stderr || '').toLowerCase();
  if (/not in the sudoers|not allowed to execute|may not run sudo/.test(err)) {
    return { ok: false, reason: 'not-sudoer', message: 'This account is not allowed to use sudo on this computer.' };
  }
  return { ok: false, reason: 'wrong', message: 'That password did not unlock sudo. Check it and try again.' };
}

function commandUsesSudo(command) {
  return /(^|[\s;&|(`])(\/[^\s;&|()]*\/)?sudo(\s|$)/.test(command) || /(^|[\s;&|(`])pkexec(\s|$)/.test(command);
}

// Returns spawn options for an approved shell command.
async function prepareShell(command) {
  const useHost = await hostWorks();
  const wantsSudo = commandUsesSudo(command);
  const result = { host: useHost, sudo: wantsSudo, env: {}, note: '' };
  if (!wantsSudo) return result;
  if (!secret) {
    result.note = unlockedNoPassword ? '' : 'sudo is locked';
    return result;
  }
  const dir = ensureShims();
  const port = await startTcpServer();
  // Inside a Flatpak the sandbox config dir is visible at the same path on the host.
  result.env = {
    SUDO_ASKPASS: path.join(dir, 'askpass.sh'),
    LINMUSE_ASKPASS_PORT: String(port),
    LINMUSE_ASKPASS_NONCE: nonce,
    LINMUSE_SUDO_SHIMS: path.join(dir, 'bin')
  };
  return result;
}

function wrapCommand(command, prep) {
  if (!prep.sudo || !secret) return command;
  // Put the sudo shim first on PATH and remember the original PATH.
  return 'LINMUSE_REAL_PATH="$PATH"; export LINMUSE_REAL_PATH; PATH="$LINMUSE_SUDO_SHIMS:$PATH"; export PATH; ' + command;
}

function attachFdChannel(child) {
  const sock = child.stdio[3];
  if (!sock) return;
  let buf = '';
  sock.on('data', (c) => {
    buf += c;
    if (!buf.includes('\n')) return;
    buf = '';
    if (secret) sock.write(Buffer.concat([secret, Buffer.from('\n')]));
    else sock.write('\n');
  });
  sock.on('error', () => {});
}

async function passwordStillValid() {
  if (!secret) return true;
  const input = Buffer.concat([secret, Buffer.from('\n')]);
  const r = await runSudoSide(['sudo', '-S', '-k', '-p', '', '-v'], { input, timeout: 20000 });
  input.fill(0);
  return r.code === 0;
}

module.exports = {
  IN_FLATPAK, hostWorks, status, capabilities, unlock, clear,
  commandUsesSudo, prepareShell, wrapCommand, attachFdChannel, passwordStillValid,
  run
};
