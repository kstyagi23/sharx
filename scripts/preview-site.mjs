// A self-contained, temporary visual-check document. Not a deployment artifact.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const built = path.join(root, 'site', 'dist');
let html = await fs.readFile(path.join(built, 'index.html'), 'utf8');
let css = await fs.readFile(path.join(built, 'assets', 'styles.css'), 'utf8');
for (const name of ['geist', 'geist-mono']) {
  const font = await fs.readFile(path.join(built, 'assets', 'fonts', `${name}-latin.woff2`));
  css = css.replace(`"./fonts/${name}-latin.woff2"`, `"data:font/woff2;base64,${font.toString('base64')}"`);
}
html = html.replace(/<link rel="preload"[^>]+>/g, '');
html = html.replace('<link rel="stylesheet" href="./assets/styles.css">', `<style>${css}</style>`);
html = html.replace('<script src="./assets/site.js" defer></script>', `<script>${await fs.readFile(path.join(built, 'assets', 'site.js'), 'utf8')}</script>`);
if (process.argv.includes('--dark')) html = html.replace('</body>', '<script>document.documentElement.dataset.theme="light";document.querySelector("[data-theme-toggle]").click();</script></body>');
html = html.replace('content="index, follow, max-image-preview:large"', 'content="noindex, nofollow"');
const temporary = process.platform === 'win32' ? path.join(os.tmpdir(), 'opencode') : os.tmpdir();
await fs.mkdir(temporary, { recursive: true });
const output = path.join(temporary, `sharx-site-preview-${randomUUID()}.html`);
await fs.writeFile(output, html);
console.log(output);
