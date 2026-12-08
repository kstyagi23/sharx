import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import { completion, fuzzyScore } from '../src/completion.js';
import { parseForward, parseDynamic, requireSafeBind } from '../src/tunnels.js';
import { parseCopyPath, validateFileName } from '../src/transfer.js';
import { parseSSHConfig, importSSHConfig, exportSSHConfig, tokenize } from '../src/ssh-config.js';
import { parseAWS, parseGCP, scanCloud } from '../src/cloud.js';
import { Secrets, parseSecretRef, type Runner } from '../src/secrets.js';
import { exportTeam, parseTeam, teamImport, teamExport, teamInit, teamSync } from '../src/team.js';
import { Hooks } from '../src/hooks.js';
import { parseConnectURI } from '../src/protocol.js';
import { startDashboard } from '../src/dashboard.js';
import { run, mapLimit } from '../src/utils.js';
import { temporary, registryAt, profile, PASSWORD } from './helpers.js';

test('shell completions are secret-free and use the cached alias endpoint', () => {
  for (const shell of ['bash', 'zsh', 'fish', 'powershell']) {
    const script = completion(shell); assert.match(script, /sharx complete/); assert.match(script, /connect/); assert.match(script, /regpath/);
    assert.ok(script.includes('add remove') || script.includes("'add', 'remove'")); assert.ok(!script.includes(PASSWORD));
  }
  assert.throws(() => completion('cmd'), /Supported shells/);
  assert.ok(fuzzyScore('prd', 'production') > 0); assert.equal(fuzzyScore('zzz', 'production'), -1);
});
test('forward parsers handle IPv6, reject invalid ports and require explicit exposed binds', () => {
  assert.deepEqual(parseForward('8080:localhost:80'), { bind: '127.0.0.1', port: 8080, host: 'localhost', targetPort: 80 });
  assert.deepEqual(parseForward('[::1]:0:[::1]:22'), { bind: '::1', port: 0, host: '::1', targetPort: 22 });
  assert.deepEqual(parseDynamic('1080'), { bind: '127.0.0.1', port: 1080 });
  for (const value of ['80:host:0', '22.5:host:22', '[::1:22:host:22', '65536:host:22']) assert.throws(() => parseForward(value));
  assert.throws(() => requireSafeBind('0.0.0.0'), /exposes/); requireSafeBind('0.0.0.0', true);
  assert.equal(parseCopyPath('prod:/tmp/file').server, 'prod');
  assert.equal(parseCopyPath('C:\\Users\\file').server, undefined);
  assert.equal(parseCopyPath('./file:with-colon').server, undefined);
  assert.equal(parseCopyPath('/tmp/file:with-colon').server, undefined);
});
test('SFTP names reject traversal, Windows devices, alternate streams and normalization aliases', () => {
  for (const name of ['..', '.', '', 'a/b', 'a\\b', 'a\x00b']) assert.throws(() => validateFileName(name, 'linux'));
  for (const name of ['NUL', 'CON.txt', 'COM1', 'LPT9.log', 'COM\u00b9.txt', 'report.txt:secret', 'file.', 'file ', 'bad?name', 'CONOUT$']) {
    assert.throws(() => validateFileName(name, 'win32'));
  }
  validateFileName('report.txt', 'win32');
  validateFileName('file:with-colon', 'linux');
});
test('SSH config uses first-value semantics, inherited wildcards, negation and safe export', () => {
  const data = parseSSHConfig(`Host *
 User base-user
 Port 2222
Host bastion
 HostName 127.0.0.1
Host prod !excluded
 HostName prod.example
 User ignored-late-user
 IdentityFile "~/.ssh/id_ed25519"
 ProxyJump bastion
 ProxyCommand echo unsafe
Host excluded
 HostName other.example
Match exec "echo no"
 User not-imported`);
  assert.equal(data.servers.prod.username, 'base-user'); assert.equal(data.servers.prod.port, 2222);
  assert.equal(data.servers.prod.jump, 'bastion'); assert.equal(data.servers.prod.authType, 'key');
  assert.ok(!Object.hasOwn(data.servers, 'excluded') || data.servers.excluded.host === 'other.example');
  assert.ok(data.warnings.some(w => w.includes('ProxyCommand'))); assert.ok(data.warnings.some(w => w.includes('Match')));
  const text = exportSSHConfig({ prod: profile(22, { keyPath: undefined, hooks: { 'pre-connect': PASSWORD }, startup: PASSWORD }) });
  assert.ok(!text.includes(PASSWORD)); assert.match(text, /StrictHostKeyChecking yes/);
  assert.deepEqual(tokenize('HostName="server.example" # comment'), ['HostName', 'server.example']);
  assert.deepEqual(tokenize('IdentityFile "C:\\keys\\id"'), ['IdentityFile', 'C:\\keys\\id']);
});
test('SSH Include globs expand in order and cycles are rejected', async t => {
  const home = await temporary(); t.after(() => fs.rm(home, { recursive: true, force: true }));
  await fs.mkdir(path.join(home, 'conf'));
  await fs.writeFile(path.join(home, 'config'), 'Include conf/*.conf\n');
  await fs.writeFile(path.join(home, 'conf', 'a.conf'), 'Host one\n HostName 127.0.0.1\n User user\n');
  assert.ok((await importSSHConfig(path.join(home, 'config'))).servers.one);
  await fs.writeFile(path.join(home, 'conf', 'a.conf'), 'Include config\n');
  await assert.rejects(importSSHConfig(path.join(home, 'config')), /Recursive/);
});
test('secret providers resolve through official CLIs without putting secret values in argv', async t => {
  const home = await temporary(); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const calls: Array<{ file: string; args: string[] }> = [];
  const runner: Runner = async (file, args = []) => {
    calls.push({ file, args });
    return args.includes('item') ? JSON.stringify({ fields: [{ name: 'ssh', value: PASSWORD }] }) : PASSWORD + '\n';
  };
  const resolver = new Secrets(registryAt(home), runner);
  for (const reference of ['op://vault/item/password', 'bw:some-item', 'bw:some-item#ssh', 'vault:secret/project#password']) assert.equal(await resolver.resolve(parseSecretRef(reference)), PASSWORD);
  assert.ok(calls.every(call => !call.args.includes(PASSWORD)));
  assert.throws(() => parseSecretRef('unknown:password'));
  const variable = `SHARX_TEST_${randomUUID().replace(/-/g, '')}`;
  process.env[variable] = PASSWORD;
  try { assert.equal(await resolver.resolve(parseSecretRef(`env:${variable}`)), PASSWORD); }
  finally { delete process.env[variable]; }
  await assert.rejects(resolver.resolve(parseSecretRef(`env:${variable}`)), /not set/);
});
const aws = { Reservations: [{ Instances: [
  { InstanceId: 'i-1', State: { Name: 'running' }, PublicIpAddress: '198.51.100.1', PrivateIpAddress: '10.0.0.1', Tags: [{ Key: 'Name', Value: 'web node' }] },
  { InstanceId: 'i-2', State: { Name: 'running' } }, { InstanceId: 'i-3', State: { Name: 'stopped' }, PublicIpAddress: '198.51.100.3' },
] }] };
test('AWS/GCP discovery validates records, skips unavailable IPs and is read-only', async () => {
  const options = { username: 'ubuntu', region: 'us-east-1', profile: 'dev' };
  const result = parseAWS(aws, options);
  assert.equal(result.servers['aws-web-node'].host, '198.51.100.1'); assert.equal(result.warnings.length, 1);
  assert.equal(parseAWS(aws, { ...options, private: true }).servers['aws-web-node'].host, '10.0.0.1');
  const gcp = parseGCP([{ name: 'node', status: 'RUNNING', networkInterfaces: [{ accessConfigs: [{ natIP: '198.51.100.4' }] }] }], options);
  assert.equal(gcp.servers['gcp-node'].host, '198.51.100.4');
  const calls: string[][] = [];
  const runner: Runner = async (_file, args = []) => { calls.push(args); return JSON.stringify(aws); };
  await scanCloud('aws', options, runner);
  assert.deepEqual(calls[0].slice(0, 2), ['ec2', 'describe-instances']); assert.ok(calls[0].includes('--profile'));
  assert.throws(() => parseAWS({ unexpected: 'schema' }, options));
});
test('team exports omit local secrets and executable content; imports reject both', async t => {
  const home = await temporary(); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const registry = registryAt(home), ref = await registry.storeSecret(PASSWORD);
  const server = profile(22, { secret: ref, startup: 'tmux new -A', hooks: { 'pre-connect': 'echo local' } });
  await registry.put('prod', server);
  const data = exportTeam({ prod: server });
  assert.equal(data.servers.prod.secret, undefined); assert.equal(data.servers.prod.startup, undefined); assert.deepEqual(data.servers.prod.hooks, {});
  assert.throws(() => parseTeam({ version: 1, servers: { bad: server } }), /executable/);
  assert.throws(() => parseTeam({ version: 1, servers: { bad: profile(22, { secret: ref }) } }), /machine-local/);
  const file = path.join(home, 'sharx.json');
  await teamExport(registry, file);
  await assert.rejects(teamImport(registry, file), /already exists/);
  await teamImport(registry, file, true);
  assert.deepEqual((await registry.get('prod')).secret, ref); // Local binding retained.
  assert.deepEqual((await registry.get('prod')).hooks, {}); // Team does not reactivate local code.
});
test('team git sync pushes only sharx.json and rejects unrelated staged changes', async t => {
  const home = await temporary(); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const registry = registryAt(path.join(home, 'registry')); await registry.put('node', profile(22));
  const directory = path.join(home, 'team'), remote = path.join(home, 'remote.git');
  await run('git', ['init', '--bare', '--initial-branch=main', remote]);
  await teamInit(registry, directory, remote);
  await run('git', ['config', 'user.name', 'Sharx Tests'], { cwd: directory });
  await run('git', ['config', 'user.email', 'tests@example.invalid'], { cwd: directory });
  await teamSync(registry, directory, { push: true });
  assert.equal((await run('git', ['log', '-1', '--format=%s'], { cwd: directory })).trim(), 'Update Sharx team registry');
  await fs.writeFile(path.join(directory, 'unrelated.txt'), 'user work');
  await run('git', ['add', 'unrelated.txt'], { cwd: directory });
  await assert.rejects(teamSync(registry, directory, { push: true }), /Other files are staged/);
  assert.equal(await fs.readFile(path.join(directory, 'unrelated.txt'), 'utf8'), 'user work');
  await assert.rejects(teamInit(registry, directory), /new or empty/);
});
test('plugins run approved hooks, are disabled explicitly and fail closed after modification', async t => {
  const home = await temporary(); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const registry = registryAt(home), marker = path.join(home, 'plugin-output');
  await registry.put('node', profile(22));
  const source = `import fs from 'node:fs/promises'; export default { hooks: { 'pre-connect': async c => fs.writeFile(${JSON.stringify(marker)}, JSON.stringify(c)) } };`;
  const filename = 'example.mjs'; await fs.mkdir(path.join(home, 'plugins')); await fs.writeFile(path.join(home, 'plugins', filename), source);
  await registry.transaction(d => { d.plugins.push({ id: 'example', file: filename, sha256: createHash('sha256').update(source).digest('hex') }); });
  await new Hooks(registry, true).emit('pre-connect', 'node', await registry.get('node'), 'exec');
  assert.equal(await fs.readFile(marker).catch(() => null), null);
  await new Hooks(registry).emit('pre-connect', 'node', await registry.get('node'), 'exec');
  assert.equal(JSON.parse(await fs.readFile(marker, 'utf8')).name, 'node');
  await fs.appendFile(path.join(home, 'plugins', filename), '\n// modified\n');
  await assert.rejects(new Hooks(registry).emit('pre-connect', 'node', await registry.get('node'), 'exec'), /changed since approval/);
});
test('localhost dashboard requires a token and is read-only and secret-free', async t => {
  const home = await temporary(); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const registry = registryAt(home), secret = await registry.storeSecret(PASSWORD);
  await registry.put('node', profile(22, { secret }));
  const dashboard = await startDashboard(registry); t.after(dashboard.close);
  const url = new URL(dashboard.url), base = url.origin, token = url.hash.slice(1);
  const page = await fetch(base); assert.equal(page.status, 200); assert.match(page.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
  assert.equal((await fetch(base + '/api/overview')).status, 401);
  assert.equal((await fetch(base + '/api/overview', { headers: { Authorization: 'Bearer ' + token, Origin: 'https://attacker.example' } })).status, 403);
  assert.equal((await fetch(base + '/api/overview', { method: 'POST', headers: { Authorization: 'Bearer ' + token } })).status, 403);
  const response = await fetch(base + '/api/overview', { headers: { Authorization: 'Bearer ' + token } });
  const body = await response.text(); assert.equal(response.status, 200); assert.ok(!body.includes(PASSWORD)); assert.ok(!body.includes(secret.provider === 'local' ? secret.id : 'should-not-exist'));
  assert.equal(JSON.parse(body).servers[0].name, 'node');
  const forged = await new Promise<number | undefined>(resolve => {
    const request = http.get(base + '/api/overview', { headers: { Host: 'attacker.example', Authorization: 'Bearer ' + token } }, res => { res.resume(); resolve(res.statusCode); }); request.on('error', () => resolve(undefined));
  });
  assert.equal(forged, 403);
});
test('connect URLs cannot inject options, commands or extra URL parameters', () => {
  assert.equal(parseConnectURI('sharx://connect/production'), 'production');
  for (const value of ['sharx://connect/--help', 'sharx://connect/prod?exec=id', 'sharx://connect/a%2Fb', 'https://connect/prod', 'sharx://evil/prod', 'sharx://user@connect/prod']) assert.throws(() => parseConnectURI(value));
});
test('bounded concurrency keeps result order', async () => {
  const result = await mapLimit([1, 2, 3], 2, async n => n * 2); assert.deepEqual(result, [2, 4, 6]);
});
