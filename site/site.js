(() => {
  'use strict';
  const root = document.documentElement;
  const toggle = document.querySelector('[data-theme-toggle]');
  const themeMeta = document.querySelector('meta[name="theme-color"]');
  const status = document.querySelector('#copy-status');
  const copyTimers = new WeakMap();
  const labels = new WeakMap();

  function setTheme(theme, persist = true) {
    const dark = theme === 'dark';
    root.dataset.theme = dark ? 'dark' : 'light';
    if (toggle) {
      toggle.setAttribute('aria-pressed', String(dark));
      toggle.setAttribute('aria-label', dark ? 'Switch to light mode' : 'Switch to dark mode');
    }
    if (themeMeta) themeMeta.setAttribute('content', dark ? '#101012' : '#ffffff');
    if (persist) {
      try { localStorage.setItem('sharx.theme', dark ? 'dark' : 'light'); } catch { /* Storage is optional. */ }
    }
  }

  setTheme(root.dataset.theme, false);
  toggle?.addEventListener('click', () => setTheme(root.dataset.theme === 'dark' ? 'light' : 'dark'));
  window.addEventListener('storage', event => {
    if (event.key === 'sharx.theme') setTheme(event.newValue, false);
  });

  async function copy(text) {
    if (navigator.clipboard?.writeText) {
      try { await navigator.clipboard.writeText(text); return; } catch { /* file: URLs and older browsers need a fallback. */ }
    }
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.className = 'clipboard-fallback';
    textarea.setAttribute('readonly', '');
    document.body.append(textarea);
    const active = document.activeElement;
    textarea.select();
    let copied = false;
    try { copied = document.execCommand('copy'); }
    finally { textarea.remove(); active?.focus(); }
    if (!copied) throw new Error('Clipboard unavailable');
  }

  document.querySelectorAll('[data-copy]').forEach(button => {
    labels.set(button, button.getAttribute('aria-label'));
    button.addEventListener('click', async () => {
      const code = document.getElementById(button.dataset.copy);
      if (!code) return;
      try {
        await copy(code.textContent.trim());
        if (copyTimers.has(button)) clearTimeout(copyTimers.get(button));
        button.dataset.copied = 'true';
        button.setAttribute('aria-label', 'Command copied');
        if (status) status.textContent = 'Command copied to clipboard.';
        copyTimers.set(button, setTimeout(() => {
          delete button.dataset.copied;
          button.setAttribute('aria-label', labels.get(button));
        }, 1800));
      } catch {
        if (status) status.textContent = 'Clipboard unavailable. Select the command to copy it.';
        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(code);
        selection?.removeAllRanges();
        selection?.addRange(range);
      }
    });
  });

  const platform = document.querySelector('#download-platform');
  const download = document.querySelector('#download-button');
  const install = document.querySelector('#command-install');
  const shell = document.querySelector('#install-shell');
  const selector = document.querySelector('#download-select');
  function updateDownload() {
    if (!platform || !download) return;
    const selected = platform.selectedOptions[0];
    if (!selected) return;
    download.href = selected.value;
    download.setAttribute('download', selected.dataset.filename);
    download.setAttribute('aria-label', `Download Sharx for ${selected.textContent}`);
    if (install) install.textContent = selected.dataset.install;
    if (shell) shell.textContent = selected.dataset.shell;
  }
  if (platform) {
    platform.addEventListener('change', updateDownload);
    updateDownload();
    if (selector) selector.hidden = false;
  }
})();
