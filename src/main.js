'use strict';
const { app, BrowserWindow, Tray, Menu, globalShortcut, ipcMain, dialog, Notification, nativeImage, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { fork } = require('child_process');
const { loadSettings, saveSettings } = require('./settings');

const configPath = path.join(app.getPath('userData'), 'settings.json');
const auditPath = path.join(app.getPath('userData'), 'audit.jsonl');
let settings = loadSettings(configPath);
if (!fs.existsSync(configPath)) saveSettings(configPath, settings);

let museWindow = null;
let settingsWindow = null;
let tray = null;
let daemonChild = null;
let sudoWindow = null;
let sudoPromptShown = false;
let approvalTimer = null;
const seenApprovals = new Set();

function iconPath() {
  return path.join(__dirname, '..', 'assets', 'ai.linmuse.LinMuse.png');
}

function startDaemon() {
  stopDaemon();
  if (!settings.daemonEnabled) return;
  // 'ipc' ties the daemon's life to this process: if LinMuse.ai exits for any
  // reason, the channel closes and the daemon clears the session password.
  daemonChild = fork(path.join(__dirname, 'daemon.js'), [], {
    env: { ...process.env, LINMUSE_CONFIG: configPath, LINMUSE_AUDIT: auditPath, LINMUSE_RUNTIME_DIR: app.getPath('userData') },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc']
  });
  daemonChild.on('exit', () => { daemonChild = null; });
}

function stopDaemon() {
  if (daemonChild) {
    const child = daemonChild;
    daemonChild = null;
    try { child.send({ type: 'clear-sudo' }); } catch { /* already gone */ }
    child.kill();
  }
}

// ---- Sudo helper (one password prompt per app opening) ----

function sudoDaemonRequest(method, route, body) {
  // sudo checks can take a few seconds (failure delays included).
  return daemonRequest(method, route, settings.approvalToken, body, 30000);
}

async function sudoStatus() {
  if (!daemonChild) return { running: false, unlocked: false, passwordStored: false };
  for (let i = 0; i < 10; i += 1) {
    const data = await sudoDaemonRequest('GET', '/sudo/status');
    if (data && data.ok) return { running: true, ...data };
    await new Promise((r) => setTimeout(r, 300));
  }
  return { running: false, unlocked: false, passwordStored: false };
}

function closeSudoWindow() {
  if (sudoWindow && !sudoWindow.isDestroyed()) sudoWindow.close();
  sudoWindow = null;
}

function openSudoWindow() {
  if (sudoWindow && !sudoWindow.isDestroyed()) { sudoWindow.show(); sudoWindow.focus(); return; }
  sudoWindow = new BrowserWindow({
    width: 520,
    height: 560,
    minWidth: 320,
    minHeight: 480,
    resizable: true,
    title: 'Unlock sudo for LinMuse.ai',
    icon: iconPath(),
    autoHideMenuBar: true,
    backgroundColor: settings.theme === 'light' ? '#ffffff' : '#101418',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'sudo-preload.js')
    }
  });
  sudoWindow.loadFile(path.join(__dirname, '..', 'ui', 'sudo.html'));
  sudoWindow.on('closed', () => { sudoWindow = null; });
}

async function promptSudoOnOpen() {
  if (sudoPromptShown) return;
  sudoPromptShown = true;
  const status = await sudoStatus();
  if (!status.running) return;
  if (status.passwordless || status.passwordStored) return;
  // Accounts that never need a password, or where sudo is unreachable, get no prompt.
  if (status.hostBlocked || !status.sudoFound) return;
  const probe = await sudoDaemonRequest('POST', '/sudo/unlock', { password: '' });
  if (probe && probe.ok) { createTrayMenuRefresh(); return; }
  if (probe && (probe.reason === 'host-blocked' || probe.reason === 'no-sudo' || probe.reason === 'not-sudoer')) return;
  openSudoWindow();
}

ipcMain.handle('sudo:info', () => ({ theme: settings.theme }));

ipcMain.handle('sudo:unlock', async (_event, password) => {
  const result = await sudoDaemonRequest('POST', '/sudo/unlock', { password: typeof password === 'string' ? password : '' });
  password = '';
  if (result && result.ok) {
    closeSudoWindow();
    createTrayMenuRefresh();
    return { ok: true };
  }
  return { ok: false, message: (result && result.message) || 'LinMuse.ai could not reach its daemon to check the password. Try again.' };
});

ipcMain.handle('sudo:skip', () => { closeSudoWindow(); return { ok: true }; });

ipcMain.handle('sudo:status', () => sudoStatus());

ipcMain.handle('sudo:open', () => { openSudoWindow(); return { ok: true }; });

ipcMain.handle('sudo:lock', async () => {
  await sudoDaemonRequest('POST', '/sudo/lock', {});
  createTrayMenuRefresh();
  return { ok: true };
});

function daemonRequest(method, route, token, body, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      host: settings.bindHost === '0.0.0.0' ? '127.0.0.1' : settings.bindHost,
      port: settings.port,
      path: route,
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {})
      },
      timeout: timeoutMs
    }, (res) => {
      let out = '';
      res.on('data', (c) => { out += c; });
      res.on('end', () => { try { resolve(JSON.parse(out)); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    if (data) req.write(data);
    req.end();
  });
}

async function pollApprovals() {
  if (!settings.daemonEnabled) return;
  const data = await daemonRequest('GET', '/approvals', settings.approvalToken);
  if (!data || !Array.isArray(data.pending)) return;
  for (const item of data.pending) {
    if (seenApprovals.has(item.id)) continue;
    seenApprovals.add(item.id);
    const parent = settingsWindow && !settingsWindow.isDestroyed() ? settingsWindow : museWindow;
    const choice = await dialog.showMessageBox(parent, {
      type: 'question',
      title: 'LinMuse.ai approval',
      message: item.kind === 'shell' ? 'Your agent asks to run this command:' : 'Your agent asks to take a screenshot.',
      detail: item.detail,
      buttons: ['Deny', 'Approve'],
      defaultId: 0,
      cancelId: 0
    });
    await daemonRequest('POST', `/approvals/${item.id}`, settings.approvalToken, { approved: choice.response === 1 });
  }
}

function applyStartup() {
  try { app.setLoginItemSettings({ openAtLogin: settings.runOnStartup }); } catch { /* Linux varies */ }
  const autostartDir = path.join(app.getPath('home'), '.config', 'autostart');
  const autostartFile = path.join(autostartDir, 'ai.linmuse.LinMuse.desktop');
  try {
    if (settings.runOnStartup) {
      fs.mkdirSync(autostartDir, { recursive: true });
      fs.writeFileSync(autostartFile, [
        '[Desktop Entry]', 'Type=Application', 'Name=LinMuse.ai',
        `Exec=${process.execPath}`, 'X-GNOME-Autostart-enabled=true', ''
      ].join('\n'));
    } else if (fs.existsSync(autostartFile)) {
      fs.unlinkSync(autostartFile);
    }
  } catch { /* autostart is best effort outside Flatpak portals */ }
}

function createMuseWindow() {
  if (museWindow && !museWindow.isDestroyed()) { museWindow.show(); museWindow.focus(); return; }
  museWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 360,
    minHeight: 520,
    title: 'LinMuse.ai',
    icon: iconPath(),
    backgroundColor: settings.theme === 'light' ? '#ffffff' : '#101418',
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  museWindow.loadURL('https://muse.ai');
  museWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  museWindow.on('close', (event) => {
    if (!app.isQuitting) { event.preventDefault(); museWindow.hide(); }
  });
}

function createSettingsWindow() {
  if (settingsWindow && !settingsWindow.isDestroyed()) { settingsWindow.show(); settingsWindow.focus(); return; }
  settingsWindow = new BrowserWindow({
    width: 880,
    height: 760,
    minWidth: 360,
    minHeight: 520,
    title: 'LinMuse.ai settings',
    icon: iconPath(),
    backgroundColor: settings.theme === 'light' ? '#ffffff' : '#101418',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js')
    }
  });
  settingsWindow.loadFile(path.join(__dirname, '..', 'ui', 'index.html'));
}

function toggleQuickChat() {
  if (museWindow && !museWindow.isDestroyed() && museWindow.isVisible() && museWindow.isFocused()) {
    museWindow.hide();
  } else {
    createMuseWindow();
  }
}

function createTray() {
  const image = nativeImage.createFromPath(iconPath()).resize({ width: 22, height: 22 });
  tray = new Tray(image);
  tray.setToolTip('LinMuse.ai — unofficial Linux client for Muse');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Muse', click: createMuseWindow },
    { label: 'Settings and permissions', click: createSettingsWindow },
    { type: 'separator' },
    { label: 'Unlock sudo…', click: openSudoWindow },
    { label: 'Lock sudo (forget password)', click: async () => { await sudoDaemonRequest('POST', '/sudo/lock', {}); createTrayMenuRefresh(); } },
    {
      label: 'Daemon kill switch',
      type: 'checkbox',
      checked: !settings.daemonEnabled,
      click: (item) => {
        settings.daemonEnabled = !item.checked;
        saveSettings(configPath, settings);
        if (settings.daemonEnabled) startDaemon(); else stopDaemon();
        createTrayMenuRefresh();
      }
    },
    { type: 'separator' },
    { label: 'Quit LinMuse.ai', click: () => { app.isQuitting = true; app.quit(); } }
  ]));
  tray.on('click', toggleQuickChat);
}

function createTrayMenuRefresh() {
  if (tray) { tray.destroy(); tray = null; }
  createTray();
}

ipcMain.handle('settings:get', () => {
  const { approvalToken, ...safe } = settings;
  return safe;
});

ipcMain.handle('settings:save', (_event, next) => {
  const merged = {
    ...settings,
    ...next,
    approvalToken: settings.approvalToken,
    permissions: { ...settings.permissions, ...(next.permissions || {}) },
    allowlist: Array.isArray(next.allowlist) ? next.allowlist : settings.allowlist
  };
  const daemonShapeChanged = merged.daemonEnabled !== settings.daemonEnabled
    || merged.bindHost !== settings.bindHost || merged.port !== settings.port;
  settings = merged;
  saveSettings(configPath, settings);
  applyStartup();
  if (daemonShapeChanged) startDaemon();
  createTrayMenuRefresh();
  return { ok: true };
});

ipcMain.handle('settings:regenerateToken', () => {
  settings.token = require('crypto').randomBytes(32).toString('hex');
  saveSettings(configPath, settings);
  return { ok: true, token: settings.token };
});

ipcMain.handle('dialog:pickFolder', async () => {
  const result = await dialog.showOpenDialog(settingsWindow, { properties: ['openDirectory'] });
  return result.canceled ? null : result.filePaths[0];
});

ipcMain.handle('audit:get', () => {
  try {
    return fs.readFileSync(auditPath, 'utf8').trim().split('\n').filter(Boolean)
      .slice(-100).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).reverse();
  } catch { return []; }
});

ipcMain.handle('daemon:status', async () => {
  const health = await daemonRequest('GET', '/health', settings.token);
  return { running: Boolean(health && health.ok), enabled: settings.daemonEnabled, bindHost: settings.bindHost, port: settings.port };
});

ipcMain.handle('window:openMuse', () => { createMuseWindow(); return { ok: true }; });

app.whenReady().then(() => {
  startDaemon();
  createTray();
  globalShortcut.register('Control+Alt+Space', toggleQuickChat);
  approvalTimer = setInterval(pollApprovals, 1000);
  if (settings.setupComplete) createMuseWindow(); else createSettingsWindow();
  promptSudoOnOpen();
  if (Notification.isSupported() && settings.permissions.notifications) {
    new Notification({ title: 'LinMuse.ai', body: 'Unofficial Linux client for Muse is running.' }).show();
  }
});

app.on('window-all-closed', (event) => event.preventDefault());
app.on('before-quit', () => {
  app.isQuitting = true;
  if (approvalTimer) clearInterval(approvalTimer);
  globalShortcut.unregisterAll();
  stopDaemon();
  try { fs.rmSync(path.join(app.getPath('userData'), 'sudo-helper'), { recursive: true, force: true }); } catch { /* best effort */ }
});
