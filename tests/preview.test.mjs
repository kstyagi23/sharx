import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { serveSite } from '../scripts/serve-site.mjs';

test('loopback site preview serves subpaths, content types, redirects, HEAD and the custom 404', async t => {
  const base = process.platform === 'win32' && process.env.OPENCODE_SESSION_ID ? path.join(os.tmpdir(), 'opencode') : os.tmpdir();
  await fs.mkdir(base, { recursive: true });
  const directory = await fs.mkdtemp(path.join(base, 'sharx-preview-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const site = path.join(directory, 'site');
  await fs.mkdir(path.join(site, 'guide'), { recursive: true });
  await fs.mkdir(path.join(site, 'assets'));
  await fs.writeFile(path.join(site, 'index.html'), '<h1>Sharx</h1>');
  await fs.writeFile(path.join(site, 'guide', 'index.html'), '<h1>Guide</h1>');
  await fs.writeFile(path.join(site, 'assets', 'styles.css'), 'body { color: black; }');
  await fs.writeFile(path.join(site, '404.html'), '<h1>Nothing here.</h1>');
  await fs.writeFile(path.join(directory, 'private.txt'), 'must never be served');
  const { server, url } = await serveSite({ directory: site, port: 0, basePath: '/tools/sharx/' });
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  assert.equal(server.address().address, '127.0.0.1');
  const origin = new URL(url).origin;
  const home = await fetch(url);
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-type'), /text\/html/);
  assert.equal(home.headers.get('cache-control'), 'no-store');
  assert.equal(await home.text(), '<h1>Sharx</h1>');
  const redirect = await fetch(origin + '/', { redirect: 'manual' });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), '/tools/sharx/');
  const guide = await fetch(url + 'guide', { redirect: 'manual' });
  assert.equal(guide.headers.get('location'), '/tools/sharx/guide/');
  assert.equal(await (await fetch(url + 'guide/')).text(), '<h1>Guide</h1>');
  const css = await fetch(url + 'assets/styles.css', { method: 'HEAD' });
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /text\/css/);
  assert.ok(Number(css.headers.get('content-length')) > 0);
  assert.equal(await css.text(), '');
  for (const route of ['missing', '%2e%2e%2fprivate.txt', '%2e%2e%5cprivate.txt']) {
    const response = await fetch(url + route);
    assert.equal(response.status, 404);
    assert.equal(await response.text(), '<h1>Nothing here.</h1>');
  }
  const invalid = await fetch(url + '%ZZ');
  assert.equal(invalid.status, 400);
  const method = await fetch(url, { method: 'POST' });
  assert.equal(method.status, 405);
  assert.equal(method.headers.get('allow'), 'GET, HEAD');
});

test('preview rejects invalid ports and traversal in its configured base path', async () => {
  for (const basePath of ['/../', '/tools/../', 'sharx/', '/sharx']) await assert.rejects(serveSite({ basePath, port: 0 }), /base path/);
  for (const port of [-1, 65536, 1.5, NaN]) await assert.rejects(serveSite({ port }), /port/);
});
