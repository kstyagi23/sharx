import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { buildSite, deploymentURL, themeBoot } from '../scripts/site.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
async function temporary(t) {
  const base = process.env.OPENCODE_SESSION_ID && process.platform === 'win32' ? path.join(os.tmpdir(), 'opencode') : os.tmpdir();
  await fs.mkdir(base, { recursive: true });
  const directory = await fs.mkdtemp(path.join(base, 'sharx-site-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}
const neutral = { siteURL: '', repositoryURL: '', downloadURL: '', includeDownloads: false };

test('landing is semantic, readable without JS, self-hosted and does not claim a public npm release', async t => {
  const output = await temporary(t);
  const result = await buildSite({ ...neutral, output });
  const html = await fs.readFile(path.join(output, 'index.html'), 'utf8');
  assert.equal(result.downloads, 0);
  assert.equal((html.match(/<h1\b/g) ?? []).length, 1);
  assert.match(html, /<html lang="en" data-theme="light">/);
  assert.match(html, /name="description"/);
  assert.match(html, /sharx connect production/);
  assert.match(html, /sharx exec production -- uptime/);
  assert.match(html, /data-theme-toggle/);
  assert.match(html, /aria-live="polite"/);
  assert.match(html, /Skip to content/);
  assert.match(html, /SoftwareApplication/);
  assert.ok(!html.includes('{{'));
  assert.ok(!html.includes('npm install -g sharx<'));
  assert.ok(!html.includes('fonts.googleapis.com'));
  assert.ok(!html.includes('rel="canonical"'));
  assert.ok(!html.includes('undefined'));
  assert.equal(await fs.stat(path.join(output, 'sitemap.xml')).catch(() => undefined), undefined);
  const font = await fs.readFile(path.join(output, 'assets', 'fonts', 'geist-latin.woff2'));
  assert.equal(font.subarray(0, 4).toString(), 'wOF2');
  const png = await fs.readFile(path.join(output, 'assets', 'social.png'));
  assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  assert.equal(png.readUInt32BE(16), 1200);
  assert.equal(png.readUInt32BE(20), 630);
});

test('real deployment URLs generate absolute canonical/social tags and a subpath-aware sitemap', async t => {
  const output = await temporary(t);
  const base = 'https://sharx.example/tools/sharx/';
  const result = await buildSite({ ...neutral, output, siteURL: base, repositoryURL: 'https://github.com/example/sharx' });
  const html = await fs.readFile(path.join(output, 'index.html'), 'utf8');
  assert.match(html, /rel="canonical" href="https:\/\/sharx\.example\/tools\/sharx\/"/);
  assert.match(html, /og:image" content="https:\/\/sharx\.example\/tools\/sharx\/assets\/social\.png"/);
  assert.match(html, /name="twitter:card" content="summary_large_image"/);
  const schema = JSON.parse(html.match(/<script type="application\/ld\+json">([^<]+)<\/script>/)[1]);
  assert.equal(schema.name, 'Sharx');
  assert.equal(schema.url, base);
  assert.equal(schema.sameAs, 'https://github.com/example/sharx/');
  const sitemap = await fs.readFile(path.join(output, 'sitemap.xml'), 'utf8');
  assert.equal((sitemap.match(/<loc>/g) ?? []).length, result.routes.length);
  assert.ok(sitemap.includes(base + 'guide/'));
  assert.ok(sitemap.includes(base + 'security/'));
  assert.match(await fs.readFile(path.join(output, 'robots.txt'), 'utf8'), /Sitemap: https:\/\/sharx\.example\/tools\/sharx\/sitemap\.xml/);
  const security = await fs.readFile(path.join(output, 'security', 'index.html'), 'utf8');
  assert.equal((security.match(/<h1\b/g) ?? []).length, 1);
  assert.match(security, /AES-256-GCM/);
  assert.match(security, /rel="canonical" href="https:\/\/sharx\.example\/tools\/sharx\/security\/"/);
  assert.match(await fs.readFile(path.join(output, '404.html'), 'utf8'), /noindex, follow/);
  assert.match(await fs.readFile(path.join(output, '_headers'), 'utf8'), /script-src 'self' 'sha256-/);
  assert.match(await fs.readFile(path.join(output, '_headers'), 'utf8'), /frame-ancestors 'none'/);
  await buildSite({ ...neutral, output }); // A local rebuild does not retain an old sitemap.
  assert.equal(await fs.stat(path.join(output, 'sitemap.xml')).catch(() => undefined), undefined);
});

test('package metadata supplies real Pages URLs and a working source installation by default', async t => {
  const output = await temporary(t);
  const artifacts = path.join(output, 'local-artifacts');
  await fs.mkdir(path.join(artifacts, 'binaries'), { recursive: true });
  await fs.writeFile(path.join(artifacts, 'binaries', 'sharx-windows-x64.exe'), 'not for publication');
  const result = await buildSite({ output, artifacts, siteURL: 'https://kstyagi23.github.io/sharx/', repositoryURL: 'https://github.com/kstyagi23/sharx', downloadURL: '' });
  assert.equal(result.downloads, 0);
  const html = await fs.readFile(path.join(output, 'index.html'), 'utf8');
  assert.match(html, /git clone https:\/\/github\.com\/kstyagi23\/sharx\.git/);
  assert.match(html, /npm ci\nnpm run build/);
  assert.match(html, /node dist\/index\.js regpath add/);
  assert.match(html, /rel="canonical" href="https:\/\/kstyagi23\.github\.io\/sharx\/"/);
  assert.match(html, /href="https:\/\/github\.com\/kstyagi23\/sharx\/"/);
  assert.ok(!html.includes('Release downloads are not configured'));
  assert.ok(!html.includes('id="download-platform"'));
  assert.equal(await fs.stat(path.join(output, 'downloads')).catch(() => undefined), undefined);
  assert.equal(await fs.readFile(path.join(output, '.nojekyll'), 'utf8'), '');
  const defaults = await buildSite({ output, artifacts, downloadURL: '' });
  const { homepage } = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  assert.equal(defaults.siteURL, homepage);
});

test('download links only point to supplied artifacts or an explicit release base', async t => {
  const temporaryRoot = await temporary(t), output = path.join(temporaryRoot, 'output'), artifacts = path.join(temporaryRoot, 'artifacts');
  await fs.mkdir(path.join(artifacts, 'binaries'), { recursive: true });
  await fs.writeFile(path.join(artifacts, 'binaries', 'sharx-windows-x64.exe'), 'test executable');
  await fs.writeFile(path.join(artifacts, 'binaries', 'SHA256SUMS'), 'test checksums');
  const { version } = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  await fs.writeFile(path.join(artifacts, `sharx-${version}.tgz`), 'test node package');
  const result = await buildSite({ ...neutral, output, artifacts, includeDownloads: true });
  assert.equal(result.downloads, 1);
  const html = await fs.readFile(path.join(output, 'index.html'), 'utf8');
  assert.match(html, /id="download-platform"/);
  assert.match(html, /Windows · x64/);
  assert.ok(!html.includes('macOS · Intel'));
  assert.equal(await fs.readFile(path.join(output, 'downloads', 'sharx-windows-x64.exe'), 'utf8'), 'test executable');
  const external = await buildSite({ ...neutral, output, downloadURL: 'https://downloads.sharx.example/v2/' });
  assert.equal(external.downloads, 8);
  assert.match(await fs.readFile(path.join(output, 'index.html'), 'utf8'), /https:\/\/downloads\.sharx\.example\/v2\/sharx-linux-arm64/);
  assert.equal(await fs.stat(path.join(output, 'downloads', 'sharx-windows-x64.exe')).catch(() => undefined), undefined);
});

test('rebuilds remove only obsolete generated downloads and preserve authored documentation', async t => {
  const temporaryRoot = await temporary(t), output = path.join(temporaryRoot, 'output'), artifacts = path.join(temporaryRoot, 'artifacts');
  await fs.mkdir(path.join(artifacts, 'binaries'), { recursive: true });
  await fs.writeFile(path.join(artifacts, 'binaries', 'sharx-linux-x64'), 'test executable');
  await fs.mkdir(output);
  await fs.writeFile(path.join(output, 'usage.md'), '# Keep this guide\n');
  await fs.writeFile(path.join(output, 'notes.txt'), 'User notes\n');
  await buildSite({ ...neutral, output, artifacts, includeDownloads: true });
  assert.equal((await fs.stat(path.join(output, 'downloads', 'sharx-linux-x64'))).isFile(), true);
  await buildSite({ ...neutral, output, artifacts });
  assert.equal(await fs.stat(path.join(output, 'downloads', 'sharx-linux-x64')).catch(() => undefined), undefined);
  assert.equal(await fs.readFile(path.join(output, 'usage.md'), 'utf8'), '# Keep this guide\n');
  assert.equal(await fs.readFile(path.join(output, 'notes.txt'), 'utf8'), 'User notes\n');
  const manifest = JSON.parse(await fs.readFile(path.join(output, '.site-manifest.json'), 'utf8'));
  assert.ok(manifest.files.includes('.nojekyll'));
  assert.ok(!manifest.files.some(file => file.endsWith('.md') || file.startsWith('downloads/')));
});

test('invalid output manifests cannot cause deletion of user files or parent paths', async t => {
  const output = await temporary(t);
  await fs.writeFile(path.join(output, 'usage.md'), 'keep');
  for (const file of ['usage.md', '../outside.txt', 'guide/../usage.md']) {
    await fs.writeFile(path.join(output, '.site-manifest.json'), JSON.stringify({ version: 1, files: [file] }));
    await assert.rejects(buildSite({ ...neutral, output }), /Invalid site manifest/);
    assert.equal(await fs.readFile(path.join(output, 'usage.md'), 'utf8'), 'keep');
  }
});

test('theme boot defaults white, restores an explicit dark preference and survives blocked storage', () => {
  const document = { documentElement: { dataset: {} } };
  vm.runInNewContext(themeBoot, { document, localStorage: { getItem: () => null } });
  assert.equal(document.documentElement.dataset.theme, 'light');
  vm.runInNewContext(themeBoot, { document, localStorage: { getItem: () => 'dark' } });
  assert.equal(document.documentElement.dataset.theme, 'dark');
  vm.runInNewContext(themeBoot, { document, localStorage: { getItem: () => { throw new Error('Storage disabled'); } } });
  assert.equal(document.documentElement.dataset.theme, 'light');
});
test('generated guide and landing links resolve to real local pages and assets', async t => {
  const output = await temporary(t);
  const result = await buildSite({ ...neutral, output });
  for (const route of result.routes) {
    const filename = route === '' || route.endsWith('/') ? `${route}index.html` : route;
    const html = await fs.readFile(path.join(output, filename), 'utf8');
    for (const match of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
      const href = match[1];
      if (/^(?:https?:|data:|#)/.test(href)) continue;
      const url = new URL(href, `https://local.example/${route}`);
      let file = path.join(output, decodeURIComponent(url.pathname.slice(1)));
      if (url.pathname.endsWith('/')) file = path.join(file, 'index.html');
      assert.equal((await fs.stat(file).catch(() => undefined))?.isFile(), true, `${route || 'index.html'} → ${href}`);
    }
  }
});

test('the full user guide retains advanced commands and adds working heading links and copy buttons', async t => {
  const output = await temporary(t);
  await buildSite({ ...neutral, output });
  const html = await fs.readFile(path.join(output, 'guide', 'index.html'), 'utf8');
  assert.match(html, /sharx team sync/);
  assert.match(html, /sharx scan aws/);
  assert.match(html, /AES-256-GCM/);
  assert.match(html, /aria-label="On this page"/);
  assert.match(html, /id="standalone-executables"/);
  assert.match(html, /href="#install-develop"/);
  assert.match(html, /data-copy="guide-code-1"/);
  assert.match(html, /id="copy-status"/);
  assert.match(html, /href="\.\/development\.html"/);
  for (const route of ['guide/index.html', 'guide/development.html', 'guide/site.html', 'security/index.html']) {
    const page = await fs.readFile(path.join(output, route), 'utf8');
    const ids = [...page.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
    assert.equal(new Set(ids).size, ids.length, `${route}: duplicate IDs`);
    for (const match of page.matchAll(/href="#([^"]+)"/g)) {
      assert.ok(ids.includes(match[1]), `${route}: missing anchor ${match[1]}`);
    }
  }
});

test('deployment URL configuration rejects unsafe URLs and credentials', () => {
  assert.equal(deploymentURL('https://sharx.example/cli'), 'https://sharx.example/cli/');
  assert.equal(deploymentURL('http://localhost:3000'), 'http://localhost:3000/');
  for (const url of ['javascript:alert(1)', 'http://sharx.example', 'https://user:password@sharx.example', 'https://sharx.example/?token=x', 'https://sharx.example/#x']) assert.throws(() => deploymentURL(url));
});
test('theme toggle, storage synchronization, copy feedback and build selection work without a framework', async () => {
  function element(initial = {}) {
    return { dataset: {}, attributes: {}, listeners: {}, ...initial,
      setAttribute(name, value) { this.attributes[name] = String(value); },
      getAttribute(name) { return this.attributes[name] ?? null; },
      addEventListener(name, handler) { this.listeners[name] = handler; } };
  }
  const rootElement = element({ dataset: { theme: 'light' } });
  const toggle = element(), meta = element(), status = element();
  const button = element({ dataset: { copy: 'snippet' }, attributes: { 'aria-label': 'Copy command' } });
  const option = element({
    value: './downloads/sharx-linux-arm64', textContent: 'Linux · ARM64',
    dataset: { filename: 'sharx-linux-arm64', install: 'chmod +x ./sharx-linux-arm64\n./sharx-linux-arm64 regpath add', shell: 'Terminal' },
  });
  const select = element({ selectedOptions: [option] }), download = element();
  const install = element(), shell = element(), selector = element({ hidden: true });
  const installCopy = element({ dataset: { copy: 'command-install' }, attributes: { 'aria-label': 'Copy PATH registration commands' } });
  const nodes = { '[data-theme-toggle]': toggle, 'meta[name="theme-color"]': meta, '#copy-status': status,
    '#download-platform': select, '#download-button': download, '#command-install': install,
    '#install-shell': shell, '#download-select': selector };
  const stored = new Map(), copied = [], timers = [], windowEvents = {};
  const document = { documentElement: rootElement, querySelector: key => nodes[key] ?? null,
    querySelectorAll: () => [button, installCopy],
    getElementById: id => id === 'command-install' ? install : { textContent: 'sharx connect production' } };
  const context = {
    document, navigator: { clipboard: { writeText: async value => { copied.push(value); } } },
    localStorage: { setItem: (key, value) => stored.set(key, value) },
    window: { addEventListener: (name, handler) => { windowEvents[name] = handler; } },
    setTimeout: handler => { timers.push(handler); return timers.length; }, clearTimeout: () => {},
  };
  vm.runInNewContext(await fs.readFile(path.join(root, 'site', 'site.js'), 'utf8'), context);
  assert.equal(toggle.attributes['aria-pressed'], 'false');
  toggle.listeners.click();
  assert.equal(rootElement.dataset.theme, 'dark');
  assert.equal(toggle.attributes['aria-label'], 'Switch to light mode');
  assert.equal(meta.attributes.content, '#101012');
  assert.equal(stored.get('sharx.theme'), 'dark');
  windowEvents.storage({ key: 'sharx.theme', newValue: 'light' });
  assert.equal(rootElement.dataset.theme, 'light');
  await button.listeners.click();
  assert.deepEqual(copied, ['sharx connect production']);
  assert.equal(button.dataset.copied, 'true');
  assert.equal(status.textContent, 'Command copied to clipboard.');
  timers[0]();
  assert.equal(button.attributes['aria-label'], 'Copy command');
  select.listeners.change();
  assert.equal(download.href, './downloads/sharx-linux-arm64');
  assert.equal(download.attributes.download, 'sharx-linux-arm64');
  assert.equal(selector.hidden, false);
  assert.equal(shell.textContent, 'Terminal');
  assert.equal(install.textContent, 'chmod +x ./sharx-linux-arm64\n./sharx-linux-arm64 regpath add');
  await installCopy.listeners.click();
  assert.equal(copied.at(-1), install.textContent);

  select.selectedOptions = [element({
    value: './downloads/sharx-windows-arm64.exe', textContent: 'Windows · ARM64',
    dataset: { filename: 'sharx-windows-arm64.exe', install: '.\\sharx-windows-arm64.exe regpath add', shell: 'PowerShell' },
  })];
  select.listeners.change();
  assert.equal(download.attributes.download, 'sharx-windows-arm64.exe');
  assert.equal(download.href, './downloads/sharx-windows-arm64.exe');
  assert.equal(download.attributes['aria-label'], 'Download Sharx for Windows · ARM64');
  assert.equal(shell.textContent, 'PowerShell');
  assert.equal(install.textContent, '.\\sharx-windows-arm64.exe regpath add');
  await installCopy.listeners.click();
  assert.equal(copied.at(-1), '.\\sharx-windows-arm64.exe regpath add');
});
