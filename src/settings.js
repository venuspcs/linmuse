'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function defaultSettings() {
  return {
    version: 1,
    setupComplete: false,
    theme: 'dark',
    runOnStartup: false,
    daemonEnabled: true,
    bindHost: '127.0.0.1',
    port: 7411,
    token: crypto.randomBytes(32).toString('hex'),
    approvalToken: crypto.randomBytes(32).toString('hex'),
    permissions: {
      notifications: true,
      clipboard: false,
      files: false,
      shell: false,
      screenshot: false
    },
    allowlist: []
  };
}

function loadSettings(configPath) {
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    const base = defaultSettings();
    return {
      ...base,
      ...parsed,
      permissions: { ...base.permissions, ...(parsed.permissions || {}) },
      allowlist: Array.isArray(parsed.allowlist) ? parsed.allowlist : []
    };
  } catch {
    return defaultSettings();
  }
}

function saveSettings(configPath, settings) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const tmp = configPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, configPath);
  try { fs.chmodSync(configPath, 0o600); } catch { /* best effort */ }
}

module.exports = { defaultSettings, loadSettings, saveSettings };
