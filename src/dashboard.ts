import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Registry } from './config.js';
import { publicServer } from './types.js';
import { safeDisplay, shellQuote } from './utils.js';
import type { HealthResult } from './health.js';

function page(nonce: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sharx • SSH workspace</title><style nonce="${nonce}">
:root{color-scheme:dark;font-family:ui-sans-serif,system-ui,sans-serif;background:#10151d;color:#edf4fc}
*{box-sizing:border-box}body{max-width:1100px;margin:0 auto;padding:36px 24px}header{display:flex;align-items:center;justify-content:space-between}
h1{letter-spacing:-.05em;font-size:36px;margin:0}.brand{color:#56dfbd}.sub,small{color:#a0b2c6}a{color:#56dfbd;text-decoration:none}
button,input{font:inherit;color:inherit;border:1px solid #344051;border-radius:8px;background:#1a2330;padding:10px 14px}
button{cursor:pointer}button:hover,a:hover{filter:brightness(1.2)}input{width:100%;margin:28px 0 20px}
#servers{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:16px}.card{border:1px solid #2c3949;background:#17202b;border-radius:12px;padding:20px}
.card h2{margin:0 0 8px;font-size:20px}.address{overflow-wrap:anywhere;font-family:ui-monospace,monospace;font-size:13px;color:#b2c5da}
.tags{font-size:12px;margin:14px 0;color:#56dfbd}.actions{display:flex;align-items:center;justify-content:space-between;margin-top:18px}
#history{padding:0;list-style:none}#history li{border-bottom:1px solid #283444;padding:12px 0;display:flex;justify-content:space-between;gap:16px}
.status{font-size:12px;color:#56dfbd}.bad{color:#ff8d95}footer{margin-top:32px;font-size:12px;color:#8c9db3}.empty{color:#8c9db3}
</style></head><body><header><div><h1><span class="brand">Sharx</span></h1><p class="sub">Your SSH workspace. Local. Private. Ready.</p></div><span class="status">READ-ONLY · LOOPBACK</span></header>
<input id="query" placeholder="Find a server, host, or tag…" aria-label="Filter servers"><main id="servers"></main>
<h2>Recent connections</h2><ul id="history"></ul><footer>Connect links require <code>sharx protocol install</code>. The dashboard cannot run commands, access passwords, or change your registry.</footer>
<script nonce="${nonce}">
const token=location.hash.slice(1), root=document.querySelector('#servers'), history=document.querySelector('#history');
let data;
function node(tag,text,className){const el=document.createElement(tag);if(text!==undefined)el.textContent=text;if(className)el.className=className;return el}
function render(){
 root.replaceChildren(); const q=document.querySelector('#query').value.toLowerCase();
 for(const s of data.servers.filter(s=>[s.name,s.host,...s.tags].join(' ').toLowerCase().includes(q))){
  const card=node('section',undefined,'card');card.append(node('h2',s.name),node('div',s.username+'@'+s.host+':'+s.port,'address'),node('div',s.tags.join(' · ')||s.authType,'tags'));
  if(s.description)card.append(node('small',s.description));
  if(s.health)card.append(node('p',s.health.ok?'Last check: connected ('+s.health.latencyMs+' ms)':'Last check: failed',s.health.ok?'status':'bad'));
  else if(s.lastConnection)card.append(node('p',s.lastConnection.success?'Last connection: OK':'Last connection: failed',s.lastConnection.success?'status':'bad'));
  const actions=node('div',undefined,'actions'),link=node('a','Connect ↗');link.href='sharx://connect/'+encodeURIComponent(s.name);
  const copy=node('button','Copy command');copy.onclick=async()=>{await navigator.clipboard.writeText(s.command);copy.textContent='Copied';};
  actions.append(link,copy);card.append(actions);root.append(card);
 }if(!root.children.length)root.append(node('p','No matching servers. Add one with sharx add.','empty'));
 history.replaceChildren();for(const h of data.history.slice(-15).reverse()){
  const row=node('li');row.append(node('span',h.name+' · '+h.operation),node('small',new Date(h.startedAt).toLocaleString()+' · '+(h.success?'OK':'Failed'),h.success?'status':'bad'));history.append(row);
 }
}
document.querySelector('#query').addEventListener('input',render);
fetch('/api/overview',{headers:{Authorization:'Bearer '+token}}).then(r=>{if(!r.ok)throw Error('Invalid dashboard token. Open the URL printed by Sharx.');return r.json()}).then(d=>{data=d;render()}).catch(e=>root.append(node('p',e.message,'bad')));
</script></body></html>`;
}
export async function startDashboard(registry: Registry, port = 0, health: HealthResult[] = []): Promise<{ server: http.Server; url: string; close: () => Promise<void> }> {
  const token = randomBytes(32).toString('hex'), nonce = randomBytes(16).toString('base64');
  let authority = '';
  const server = http.createServer((request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Security-Policy', `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`);
    if (request.headers.host !== authority || request.method !== 'GET' ||
      (request.headers.origin && request.headers.origin !== `http://${authority}`)) {
      response.writeHead(403); response.end('Forbidden'); return;
    }
    if (request.url === '/') { response.setHeader('Content-Type', 'text/html; charset=utf-8'); response.end(page(nonce)); return; }
    if (request.url !== '/api/overview') { response.writeHead(404); response.end('Not found'); return; }
    const supplied = Buffer.from(request.headers.authorization?.replace(/^Bearer /, '') ?? '');
    const expected = Buffer.from(token);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) { response.writeHead(401); response.end('Unauthorized'); return; }
    void registry.read().then(data => {
      response.setHeader('Content-Type', 'application/json');
      const quote = process.platform === 'win32' ? (v: string) => `'${v.replace(/'/g, "''")}'` : shellQuote;
      response.end(JSON.stringify({ servers: Object.entries(data.servers).map(([name, server]) => ({
        name, ...publicServer(server), command: `sharx --home ${quote(registry.home)} connect ${quote(name)}`,
        health: health.find(h => h.name === name), lastConnection: [...data.history].reverse().find(h => h.name === name),
      })), history: data.history.map(({ name, operation, ...rest }) => ({ name: safeDisplay(name), operation: safeDisplay(operation), ...rest })) }));
    }, () => { response.writeHead(500); response.end('Registry unavailable'); });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  authority = `127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  return { server, url: `http://${authority}/#${token}`,
    close: () => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }) };
}
