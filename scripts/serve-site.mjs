import { promises as fs } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mime = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.woff2': 'font/woff2',
};
const inside = (directory, file) => {
  const relative = path.relative(directory, file);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
};

export async function serveSite(options = {}) {
  const directory = await fs.realpath(options.directory ?? path.join(root, 'docs'));
  const metadata = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  const basePath = options.basePath ?? new URL(metadata.homepage).pathname;
  const port = options.port ?? 4173;
  if (!/^\/(?:[a-zA-Z0-9_.-]+\/)*$/.test(basePath) || basePath.split('/').some(part => part === '.' || part === '..')) {
    throw new Error('Preview base path must start and end with / and contain no traversal segments.');
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Preview port must be an integer from 0 to 65535.');

  async function respond(request, response) {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    if (!['GET', 'HEAD'].includes(request.method)) {
      response.writeHead(405, { Allow: 'GET, HEAD' });
      response.end('Method not allowed');
      return;
    }
    const send = (status, content, type) => {
      response.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(content) });
      response.end(request.method === 'HEAD' ? undefined : content);
    };
    const notFound = async () => {
      const content = await fs.readFile(path.join(directory, '404.html')).catch(() => Buffer.from('Page not found'));
      send(404, content, 'text/html; charset=utf-8');
    };
    let url, pathname;
    try {
      url = new URL(request.url, 'http://127.0.0.1');
      pathname = decodeURIComponent(url.pathname);
    } catch {
      send(400, 'Invalid URL', 'text/plain; charset=utf-8');
      return;
    }
    if ((pathname === '/' && basePath !== '/') || pathname === basePath.slice(0, -1)) {
      response.writeHead(302, { Location: basePath + url.search });
      response.end();
      return;
    }
    if (!pathname.startsWith(basePath) || pathname.includes('\0')) { await notFound(); return; }
    let file = path.resolve(directory, pathname.slice(basePath.length) || '.');
    if (!inside(directory, file)) { await notFound(); return; }
    const stat = await fs.stat(file).catch(() => undefined);
    if (stat?.isDirectory()) {
      if (!pathname.endsWith('/')) {
        response.writeHead(302, { Location: url.pathname + '/' + url.search });
        response.end();
        return;
      }
      file = path.join(file, 'index.html');
    }
    const resolved = await fs.realpath(file).catch(() => undefined);
    if (!resolved || !inside(directory, resolved) || !(await fs.stat(resolved)).isFile()) { await notFound(); return; }
    send(200, await fs.readFile(resolved), mime[path.extname(resolved)] ?? 'application/octet-stream');
  }

  const server = http.createServer((request, response) => {
    void respond(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Unable to serve preview');
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
  });
  return { server, url: `http://127.0.0.1:${server.address().port}${basePath}` };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { port: { type: 'string' }, 'out-dir': { type: 'string' } } });
  const { server, url } = await serveSite({ port: values.port === undefined ? undefined : Number(values.port), directory: values['out-dir'] });
  console.log(`Sharx site preview: ${url}\nPress Ctrl+C to stop. Restart after source edits.`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    server.close();
    server.closeAllConnections();
  });
}
