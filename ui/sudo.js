'use strict';
const $ = (id) => document.getElementById(id);

async function init() {
  const info = await window.linmuseSudo.info();
  document.documentElement.dataset.theme = info.theme === 'light' ? 'light' : 'dark';
  const field = $('sudoPassword');
  const error = $('sudoError');
  field.focus();

  function showError(message) {
    error.textContent = message;
    error.hidden = !message;
    field.setAttribute('aria-invalid', message ? 'true' : 'false');
    field.focus();
    field.select();
  }

  $('sudoForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = $('sudoUnlock');
    button.disabled = true;
    button.textContent = 'Checking…';
    let result;
    try {
      result = await window.linmuseSudo.unlock(field.value);
    } catch {
      result = { ok: false, message: 'LinMuse.ai could not check the password. Try again.' };
    }
    field.value = '';
    button.disabled = false;
    button.textContent = 'Unlock sudo';
    if (!result || !result.ok) showError((result && result.message) || 'That password did not unlock sudo. Check it and try again.');
  });

  $('sudoSkip').addEventListener('click', () => {
    field.value = '';
    window.linmuseSudo.skip();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      field.value = '';
      window.linmuseSudo.skip();
    }
  });
}

init();
