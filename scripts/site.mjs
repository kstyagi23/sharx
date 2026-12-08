import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { marked } from 'marked';
import { Resvg } from '@resvg/resvg-js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.join(root, 'site');
const description = 'Sharx is a secure, cross-platform SSH CLI. Save servers, connect by name, run commands, copy files, and open tunnels with encrypted credential storage.';
export const themeBoot = `try{document.documentElement.dataset.theme=localStorage.getItem('sharx.theme')==='dark'?'dark':'light'}catch{document.documentElement.dataset.theme='light'}`;
const copyIcon = '<svg data-copy-icon viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/></svg><svg data-check-icon viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="m5 12 4 4L19 6"/></svg>';
const platforms = [
  ['sharx-windows-x64.exe', 'Windows · x64'],
  ['sharx-windows-arm64.exe', 'Windows · ARM64'],
  ['sharx-darwin-arm64', 'macOS · Apple Silicon'],
  ['sharx-darwin-x64', 'macOS · Intel'],
  ['sharx-linux-x64', 'Linux · x64'],
  ['sharx-linux-arm64', 'Linux · ARM64'],
  ['sharx-linux-x64-musl', 'Linux · x64 / Alpine'],
  ['sharx-linux-arm64-musl', 'Linux · ARM64 / Alpine'],
];
const pages = [
  ['guide/', 'README.md', 'Sharx guide', 'Installation, saved SSH servers, remote commands, SFTP transfers, tunnels, credentials, and team workflows.'],
  ['security/', 'SECURITY.md', 'Sharx security model', 'How Sharx protects SSH credentials, verifies host fingerprints, and keeps team configuration safe.'],
  ['guide/architecture.html', 'docs/architecture.md', 'Sharx architecture', 'The Node.js and TypeScript architecture behind the Sharx SSH command-line workspace.'],
  ['guide/plugins.html', 'docs/plugins.md', 'Sharx plugin API', 'Write explicitly approved, hash-checked JavaScript hooks for your Sharx SSH workflow.'],
  ['guide/status.html', 'docs/status.md', 'Sharx implementation status', 'Implemented features, local validation, platform limitations, and release requirements for Sharx.'],
  ['guide/site.html', 'site/README.md', 'Sharx site setup', 'Build and deploy the minimal Sharx landing page with correct canonical URLs, downloads, and sitemap metadata.'],
];
const escape = value => String(value).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
const hash = value => createHash('sha256').update(value).digest('base64');

export function deploymentURL(value, name = 'SITE_URL') {
  if (!value) return undefined;
  let url;
  try { url = new URL(value); } catch { throw new Error(`${name} must be an absolute HTTPS URL.`); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new Error(`${name} must use HTTPS (HTTP is allowed only for localhost).`);
  if (url.username || url.password || url.search || url.hash) throw new Error(`${name} cannot contain credentials, a query or a fragment.`);
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url.href;
}

async function exists(file) { return (await fs.stat(file).catch(() => undefined))?.isFile() === true; }
async function write(file, data) { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, data); }
async function copy(file, destination) { await fs.mkdir(path.dirname(destination), { recursive: true }); await fs.copyFile(file, destination); }
function relinkGuide(html) {
  return html.replace(/href="([^"]+)"/g, (all, href) => {
    const links = {
      'docs/architecture.md': './architecture.html', 'docs/plugins.md': './plugins.html',
      'docs/status.md': './status.html', 'SECURITY.md': '../security/',
      'README.md': './', '../README.md': './', '../SECURITY.md': '../security/',
      'site/README.md': './site.html',
    };
    return links[href] ? `href="${links[href]}"` : all;
  }).replace(/<table>/g, '<div class="table-wrap"><table>').replace(/<\/table>/g, '</table></div>');
}
function navigation(prefix) {
  return `<header class="header"><a class="wordmark" href="${prefix}" aria-label="Sharx home">sharx<span aria-hidden="true">.</span></a><nav aria-label="Main navigation"><a href="${prefix}guide/">Guide ↗</a><button class="icon-button theme-toggle" type="button" data-theme-toggle aria-label="Switch to dark mode" aria-pressed="false"><svg data-icon="moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M20.4 13.3A8.5 8.5 0 0 1 10.7 3.6 8.5 8.5 0 1 0 20.4 13.3Z"/></svg><svg data-icon="sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg><span class="sr-only">Toggle dark mode</span></button></nav></header>`;
}

export async function buildSite(options = {}) {
  const output = path.resolve(options.output ?? path.join(source, 'dist'));
  const base = deploymentURL(options.siteURL ?? process.env.SHARX_SITE_URL);
  const repository = deploymentURL(options.repositoryURL ?? process.env.SHARX_REPO_URL, 'SHARX_REPO_URL');
  const downloadBase = deploymentURL(options.downloadURL ?? process.env.SHARX_DOWNLOAD_BASE, 'SHARX_DOWNLOAD_BASE');
  const artifacts = path.resolve(options.artifacts ?? path.join(root, 'dist'));
  const includeDownloads = options.includeDownloads !== false;
  const { version } = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  const routes = ['', ...pages.map(([route]) => route)];
  const scriptHashes = new Set([hash(themeBoot)]);

  await fs.mkdir(output, { recursive: true });
  for (const [from, to] of [['styles.css', 'assets/styles.css'], ['site.js', 'assets/site.js'], ['favicon.svg', 'assets/favicon.svg']]) {
    await write(path.join(output, to), await fs.readFile(path.join(source, from)));
  }
  for (const font of ['geist', 'geist-mono']) {
    const folder = path.join(root, 'node_modules', '@fontsource-variable', font);
    await write(path.join(output, 'assets', 'fonts', `${font}-latin.woff2`), await fs.readFile(path.join(folder, 'files', `${font}-latin-wght-normal.woff2`)));
    await write(path.join(output, 'assets', 'fonts', `${font}-LICENSE.txt`), await fs.readFile(path.join(folder, 'LICENSE')));
  }
  const social = new Resvg(await fs.readFile(path.join(source, 'social.svg')), {
    font: { loadSystemFonts: true, defaultFontFamily: process.platform === 'win32' ? 'Arial' : 'DejaVu Sans' },
    logLevel: 'off',
  }).render().asPng();
  await write(path.join(output, 'assets', 'social.png'), social);

  function head(title, summary, route = '', prefix = './', application = false) {
    const url = base ? new URL(route, base).href : undefined;
    const image = base ? new URL('assets/social.png', base).href : undefined;
    const schema = {
      '@context': 'https://schema.org', '@type': application ? 'SoftwareApplication' : 'TechArticle',
      ...(application ? { name: 'Sharx', applicationCategory: 'DeveloperApplication', operatingSystem: 'Windows, macOS, Linux', softwareVersion: version } : { headline: title }),
      description: summary, ...(url ? { url } : {}), ...(image ? { image } : {}),
      ...(repository && application ? { sameAs: repository } : {}),
    };
    const json = JSON.stringify(schema).replace(/</g, '\\u003c');
    scriptHashes.add(hash(json));
    return `<meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escape(title)}</title>
  <meta name="description" content="${escape(summary)}">
  <meta name="robots" content="index, follow, max-image-preview:large">
  <meta name="theme-color" content="#ffffff">
  <meta name="color-scheme" content="light dark">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="Sharx">
  <meta property="og:title" content="${escape(title)}">
  <meta property="og:description" content="${escape(summary)}">
  <meta property="og:locale" content="en_US">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escape(title)}">
  <meta name="twitter:description" content="${escape(summary)}">
  ${url ? `<link rel="canonical" href="${escape(url)}"><meta property="og:url" content="${escape(url)}">` : ''}
  ${image ? `<meta property="og:image" content="${escape(image)}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:image:alt" content="Sharx. Your servers. A name away."><meta name="twitter:image" content="${escape(image)}">` : ''}
  <link rel="icon" type="image/svg+xml" href="${prefix}assets/favicon.svg">
  <link rel="preload" href="${prefix}assets/fonts/geist-latin.woff2" as="font" type="font/woff2" crossorigin>
  <script>${themeBoot}</script>
  <link rel="stylesheet" href="${prefix}assets/styles.css">
  <script type="application/ld+json">${json}</script>`;
  }

  const available = [];
  const downloads = new Map();
  for (const [name, label] of platforms) {
    const file = path.join(artifacts, 'binaries', name);
    if (downloadBase) { available.push([name, label, new URL(name, downloadBase).href]); continue; }
    if (includeDownloads && await exists(file)) {
      await copy(file, path.join(output, 'downloads', name));
      available.push([name, label, `./downloads/${name}`]);
    }
  }
  for (const [name, file] of [
    ['SHA256SUMS', path.join(artifacts, 'binaries', 'SHA256SUMS')],
    [`sharx-${version}.tgz`, path.join(artifacts, `sharx-${version}.tgz`)],
  ]) {
    if (downloadBase) downloads.set(name, new URL(name, downloadBase).href);
    else if (includeDownloads && await exists(file)) {
      await copy(file, path.join(output, 'downloads', name));
      downloads.set(name, `./downloads/${name}`);
    }
  }
  const installCommand = name => name.endsWith('.exe') ? `.\\${name} regpath add` : `chmod +x ./${name}\n./${name} regpath add`;
  const installShell = name => name.endsWith('.exe') ? 'PowerShell' : 'Terminal';
  let install = '<p class="unavailable">Release downloads are not configured for this build. <a href="./guide/">Build from source ↗</a></p>';
  if (available.length) {
    install = `<ol class="install-steps">
      <li><span class="step-number" aria-hidden="true">01</span><div>
        <div class="step-heading"><h3>Download your build.</h3></div>
        <div class="download-row"><div class="select-wrap" id="download-select" hidden><label class="sr-only" for="download-platform">Choose your operating system and chip</label><select id="download-platform">${available.map(([name, label, href]) => `<option value="${escape(href)}" data-filename="${name}" data-install="${escape(installCommand(name)).replaceAll('\n', '&#10;')}" data-shell="${installShell(name)}">${escape(label)}</option>`).join('')}</select></div><a class="download-button" id="download-button" href="${escape(available[0][2])}" download="${available[0][0]}">Download <span aria-hidden="true">↓</span></a></div>
        <noscript><p class="install-hint">The download and commands below are for ${escape(available[0][1])}. Other platforms are listed under All builds; see the install guide for setup.</p></noscript>
        <div class="download-notes">${downloads.has('SHA256SUMS') ? `<a href="${escape(downloads.get('SHA256SUMS'))}">Checksums ↗</a>` : ''}${downloads.has(`sharx-${version}.tgz`) ? `<a href="${escape(downloads.get(`sharx-${version}.tgz`))}" download>Node.js package ↗</a>` : ''}<a href="./guide/">Install guide ↗</a></div>
        <details class="download-alternatives"><summary>All builds</summary><ul>${available.map(([, label, href]) => `<li><a href="${escape(href)}" download>${escape(label)}</a></li>`).join('')}</ul></details>
      </div></li>
      <li><span class="step-number" aria-hidden="true">02</span><div>
        <div class="step-heading"><h3>Put it on your PATH.</h3><span id="install-shell">${installShell(available[0][0])}</span></div>
        <p class="install-hint">Keep the file in a permanent folder. Run this from that folder.</p>
        <div class="install-code"><pre><code id="command-install">${escape(installCommand(available[0][0]))}</code></pre><button class="icon-button copy-button" type="button" data-copy="command-install" aria-label="Copy PATH registration commands">${copyIcon}</button></div>
      </div></li>
      <li><span class="step-number" aria-hidden="true">03</span><div class="install-start">
        <div class="step-heading"><h3>Open a new terminal.</h3></div>
        <div class="command-row"><span class="prompt" aria-hidden="true">$</span><code id="command-first-server">sharx add</code><button class="icon-button copy-button" type="button" data-copy="command-first-server" aria-label="Copy first server command">${copyIcon}</button></div>
        <p class="install-hint">Follow the prompts to save your first server.</p>
      </div></li>
    </ol>`;
  }
  const template = await fs.readFile(path.join(source, 'index.html'), 'utf8');
  const html = template.replace('{{head}}', head('Sharx — Save SSH servers. Connect by name.', description, '', './', true))
    .replaceAll('{{version}}', escape(version)).replaceAll('{{copy_icon}}', copyIcon).replace('{{downloads}}', install)
    .replace('{{repo_link}}', repository ? `<a href="${escape(repository)}" rel="noopener noreferrer">Source ↗</a>` : '<a href="./guide/">Guide</a>');
  await write(path.join(output, 'index.html'), html);

  for (const [route, file, title, summary] of pages) {
    const markdown = (await fs.readFile(path.join(root, file), 'utf8')).replace(/^# [^\n]+\r?\n/, '');
    const content = relinkGuide(await marked.parse(markdown));
    const filename = route.endsWith('/') ? `${route}index.html` : route;
    const page = `<!doctype html><html lang="en" data-theme="light"><head>${head(`${title} — Sharx`, summary, route, '../')}</head><body><a class="skip-link" href="#main">Skip to content</a><div class="page">${navigation('../')}<main id="main" class="guide"><a class="back-link" href="../">← Back to Sharx</a><h1>${escape(title)}</h1>${content}</main><footer class="footer"><span>Sharx v${escape(version)}</span><nav aria-label="Footer navigation"><a href="../security/">Security</a><a href="../guide/">Guide</a></nav></footer></div><script src="../assets/site.js" defer></script></body></html>`;
    await write(path.join(output, filename), page);
  }

  let robots = 'User-agent: *\nAllow: /\n';
  if (base) {
    const sitemap = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${routes.map(route => `  <url><loc>${escape(new URL(route, base).href)}</loc></url>`).join('\n')}\n</urlset>\n`;
    await write(path.join(output, 'sitemap.xml'), sitemap);
    robots += `Sitemap: ${new URL('sitemap.xml', base).href}\n`;
  } else {
    // This is our own generated file; remove a stale deployment sitemap when
    // returning to a local build, not any source or user configuration.
    await fs.unlink(path.join(output, 'sitemap.xml')).catch(() => {});
  }
  await write(path.join(output, 'robots.txt'), robots);
  await write(path.join(output, '404.html'), `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Page not found — Sharx</title><meta name="robots" content="noindex, follow"><link rel="stylesheet" href="${base ?? './'}assets/styles.css"></head><body><main class="page guide"><h1>Nothing here.</h1><p><a href="${base ?? './'}">Back to Sharx →</a></p></main></body></html>`);
  const csp = `default-src 'self'; script-src 'self' ${[...scriptHashes].map(value => `'sha256-${value}'`).join(' ')}; style-src 'self'; font-src 'self'; img-src 'self'; base-uri 'self'; frame-ancestors 'none'; form-action 'none'`;
  await write(path.join(output, '_headers'), `/*\n  Content-Security-Policy: ${csp}\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: strict-origin-when-cross-origin\n/assets/*\n  Cache-Control: public, max-age=86400\n`);
  return { output, siteURL: base, routes, downloads: available.length, bytes: Buffer.byteLength(html) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await buildSite({ includeDownloads: !process.argv.includes('--no-downloads') });
  console.log(`Built Sharx landing page in ${result.output} (${result.downloads} downloadable builds).`);
  if (!result.siteURL) console.log('Set SHARX_SITE_URL to the real deployment URL to emit canonical URLs and sitemap.xml.');
}
