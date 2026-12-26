'use strict';
const $ = (id) => document.getElementById(id);
let settings = null;
let currentStep = 1;

function applyTheme() {
  document.documentElement.dataset.theme = settings.theme;
  const toggle = $('themeToggle');
  toggle.textContent = settings.theme === 'dark' ? 'Light theme' : 'Dark theme';
  toggle.setAttribute('aria-pressed', String(settings.theme === 'light'));
}

function showStep(step) {
  currentStep = step;
  for (let i = 1; i <= 4; i += 1) $('view-' + i).hidden = i !== step;
  document.querySelectorAll('.steps li').forEach((li) => {
    if (Number(li.dataset.step) === step) li.setAttribute('aria-current', 'step');
    else li.removeAttribute('aria-current');
  });
  const heading = document.querySelector('#view-' + step + ' h1');
  if (heading) { heading.tabIndex = -1; heading.focus(); }
}

function renderAllowlist() {
  const list = $('allowlistList');
  list.innerHTML = '';
  $('allowlistEmpty').hidden = settings.allowlist.length > 0;
  settings.allowlist.forEach((folder, index) => {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.textContent = folder;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'btn btn-secondary';
    remove.textContent = 'Remove';
    remove.setAttribute('aria-label', 'Remove folder ' + folder);
    remove.addEventListener('click', async () => {
      settings.allowlist.splice(index, 1);
      await save();
      renderAllowlist();
    });
    li.append(span, remove);
    list.appendChild(li);
  });
}

function fillForm() {
  $('perm-notifications').checked = settings.permissions.notifications;
  $('perm-clipboard').checked = settings.permissions.clipboard;
  $('perm-files').checked = settings.permissions.files;
  $('perm-shell').checked = settings.permissions.shell;
  $('perm-screenshot').checked = settings.permissions.screenshot;
  $('runOnStartup').checked = settings.runOnStartup;
  $('daemonEnabled').checked = settings.daemonEnabled;
  $('tokenField').value = settings.token;
  $('portField').value = settings.port;
  if (settings.bindHost === '127.0.0.1') {
    $('bindHost').value = '127.0.0.1';
    $('tailscaleIp').value = '';
  } else {
    $('bindHost').value = 'tailscale';
    $('tailscaleIp').value = settings.bindHost;
  }
  renderAllowlist();
  applyTheme();
}

function readForm() {
  settings.permissions = {
    notifications: $('perm-notifications').checked,
    clipboard: $('perm-clipboard').checked,
    files: $('perm-files').checked,
    shell: $('perm-shell').checked,
    screenshot: $('perm-screenshot').checked
  };
  settings.runOnStartup = $('runOnStartup').checked;
  settings.daemonEnabled = $('daemonEnabled').checked;
  settings.port = Number($('portField').value) || 7411;
  settings.bindHost = $('bindHost').value === 'tailscale'
    ? ($('tailscaleIp').value.trim() || '127.0.0.1')
    : '127.0.0.1';
}

async function save() {
  readForm();
  await window.linmuse.saveSettings(settings);
  refreshStatus();
}

async function refreshStatus() {
  const status = await window.linmuse.daemonStatus();
  $('daemonStatus').textContent = status.enabled
    ? (status.running
      ? `Daemon answers on ${status.bindHost}:${status.port}.`
      : 'Daemon starts now; check again in a moment.')
    : 'Daemon is off. The kill switch blocks every agent call.';
}


async function refreshSudo() {
  const status = await window.linmuse.sudoStatus();
  const text = $('sudoStatusText');
  if (!status || status.running === false) {
    text.textContent = 'The daemon is off, so sudo status is unavailable right now.';
  } else if (status.passwordless) {
    text.textContent = 'Sudo needs no password on this account, so approved sudo commands run without asking.';
  } else if (status.passwordStored) {
    text.textContent = 'Sudo is unlocked for this session. Approved commands that use sudo do not ask again.';
  } else if (status.hostBlocked) {
    text.textContent = 'LinMuse.ai cannot reach sudo on this computer from inside its sandbox.';
  } else {
    text.textContent = 'Sudo is locked. Approved commands that use sudo cannot ask for your password themselves.';
  }
  $('sudoLockBtn').hidden = !(status && status.passwordStored);
  $('sudoUnlockBtn').hidden = Boolean(status && (status.passwordStored || status.passwordless));
}

async function refreshAudit() {
  const entries = await window.linmuse.getAudit();
  const body = $('auditBody');
  body.innerHTML = '';
  $('auditEmpty').hidden = entries.length > 0;
  $('auditTable').hidden = entries.length === 0;
  entries.forEach((entry) => {
    const tr = document.createElement('tr');
    [entry.ts, entry.route, entry.decision, entry.detail].forEach((value, i) => {
      const td = document.createElement('td');
      td.textContent = value || '';
      if (i === 2) td.className = 'decision-' + entry.decision;
      tr.appendChild(td);
    });
    body.appendChild(tr);
  });
}

async function init() {
  settings = await window.linmuse.getSettings();
  fillForm();
  showStep(settings.setupComplete ? 2 : 1);
  refreshStatus();
  refreshAudit();
  refreshSudo();

  document.querySelectorAll('[data-goto]').forEach((button) => {
    button.addEventListener('click', async () => {
      const next = Number(button.dataset.goto);
      if (next === 4) settings.setupComplete = true;
      await save();
      showStep(next);
      refreshAudit();
    });
  });
  document.querySelectorAll('.switch').forEach((input) => {
    input.addEventListener('change', save);
  });
  ['bindHost', 'tailscaleIp', 'portField'].forEach((id) => {
    $(id).addEventListener('change', save);
  });
  $('themeToggle').addEventListener('click', async () => {
    settings.theme = settings.theme === 'dark' ? 'light' : 'dark';
    applyTheme();
    await save();
  });
  $('addFolder').addEventListener('click', async () => {
    const folder = await window.linmuse.pickFolder();
    if (folder && !settings.allowlist.includes(folder)) {
      settings.allowlist.push(folder);
      await save();
      renderAllowlist();
    }
  });
  $('copyToken').addEventListener('click', async () => {
    await navigator.clipboard.writeText($('tokenField').value);
    $('tokenHelper').textContent = 'Token copied. Paste it into your agent secure vault, then clear your clipboard.';
  });
  $('regenToken').addEventListener('click', async () => {
    const result = await window.linmuse.regenerateToken();
    settings.token = result.token;
    $('tokenField').value = result.token;
    $('tokenHelper').textContent = 'New token ready. The old token stops working now.';
  });
  $('openMuse').addEventListener('click', async () => {
    settings.setupComplete = true;
    await save();
    await window.linmuse.openMuse();
  });
  $('refreshAudit').addEventListener('click', refreshAudit);
  $('sudoUnlockBtn').addEventListener('click', async () => {
    await window.linmuse.sudoOpen();
  });
  $('sudoLockBtn').addEventListener('click', async () => {
    await window.linmuse.sudoLock();
    refreshSudo();
  });
  setInterval(refreshSudo, 3000);
}

init();
