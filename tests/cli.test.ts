import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { VERSION } from '../src/index.js';
import { profile, fixtureKeyPair } from './helpers.js';
import { temporary, runCLI, startSSH, PASSWORD, USER, registryAt } from './helpers.js';

test('CLI version, help and structured usage errors work in real Node processes', async t => {
  const home = await temporary(); t.after(() => fs.rm(home, { recursive: true, force: true }));
  assert.deepEqual(JSON.parse((await runCLI(home, ['--json'])).stdout), []);
  assert.equal((await runCLI(home, ['version'])).stdout.trim(), `sharx ${VERSION}`);
  const help = await runCLI(home, ['--help']); assert.equal(help.code, 0); assert.match(help.stdout, /tunnel/); assert.match(help.stdout, /team/); assert.match(help.stdout, /regpath/);
  const unknown = await runCLI(home, ['--json', 'not-a-command']); assert.equal(unknown.code, 2); assert.match(JSON.parse(unknown.stderr).error.message, /unknown command/i);
  const missing = await runCLI(home, ['show', 'missing', '--json']); assert.equal(missing.code, 4); assert.equal(JSON.parse(missing.stderr).error.code, 'NOT_FOUND');
  const port = await runCLI(home, ['--json', 'add', 'bad', '--host', '127.0.0.1', '--username', USER, '--port', '22.5', '--skip-test']);
  assert.equal(port.code, 2); assert.equal(port.stdout, '');
  const injected = await runCLI(home, ['open', 'sharx://connect/missing', '--accept-new', '--json']);
  assert.equal(injected.code, 2); assert.match(JSON.parse(injected.stderr).error.message, /single URL/);
});
test('CLI regpath help, idempotent removal and source-build errors do not unlock the vault', async t => {
  const home = await temporary(); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const env = { HOME: home, USERPROFILE: home, SHARX_MASTER_PASSWORD: undefined };
  const help = await runCLI(home, ['regpath', '--help'], '', env);
  assert.equal(help.code, 0); assert.match(help.stdout, /add/); assert.match(help.stdout, /remove/);
  const unknown = await runCLI(home, ['regpath', 'unknown', '--json'], '', env);
  assert.equal(unknown.code, 2);
  const removed = await runCLI(home, ['regpath', 'remove', '--quiet', '--json'], '', env);
  assert.equal(removed.code, 0, removed.stderr);
  assert.equal(JSON.parse(removed.stdout).action, 'remove'); assert.equal(JSON.parse(removed.stdout).changed, false);
  if (!process.env.SHARX_TEST_BINARY) {
    const added = await runCLI(home, ['regpath', 'add', '--json'], '', env);
    assert.equal(added.code, 2); assert.match(JSON.parse(added.stderr).error.message, /Build Sharx first.*PATH/);
  }
  assert.equal(await fs.readFile(path.join(home, 'key.json')).catch(() => null), null);
  assert.equal(await fs.readFile(path.join(home, 'servers.json')).catch(() => null), null);
  assert.equal(await fs.readFile(path.join(home, '.sharx', 'regpath.json')).catch(() => null), null);
});
test('scripted registration tests before saving, stores no plaintext and supports aliases/tags/rename/remove', async t => {
  const home = await temporary(), server = await startSSH(); t.after(server.close); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const common = ['add', 'local', '--host', '127.0.0.1', '--port', String(server.port), '--username', USER, '--auth', 'password', '--password-stdin', '--json'];
  const unknown = await runCLI(home, common, PASSWORD + '\n'); assert.equal(unknown.code, 6); assert.equal(Object.keys((await registryAt(home).read()).servers).length, 0);
  const added = await runCLI(home, [...common, '--accept-new', '--tags', 'dev,web'], PASSWORD + '\n');
  assert.equal(added.code, 0, added.stderr); assert.equal(JSON.parse(added.stdout).tested, true);
  assert.ok(!(await fs.readFile(path.join(home, 'servers.json'), 'utf8')).includes(PASSWORD));
  const listed = await runCLI(home, ['list', '--json', '--tag', 'dev']); assert.equal(JSON.parse(listed.stdout)[0].name, 'local'); assert.ok(!listed.stdout.includes(PASSWORD));
  assert.equal((await runCLI(home, ['edit', 'local', '--description', 'updated', '--skip-test', '--json'])).code, 0);
  assert.equal((await runCLI(home, ['rename', 'local', 'renamed', '--json'])).code, 0);
  const names = await runCLI(home, ['complete'], '', { SHARX_MASTER_PASSWORD: 'incorrect-password' }); assert.equal(names.stdout, 'renamed\n');
  const removed = await runCLI(home, ['remove', 'renamed', '--yes', '--json']); assert.equal(removed.code, 0); assert.equal(JSON.parse(removed.stdout).removed, 'renamed');
});
test('CLI exec streams correctly, emits pure JSON and returns remote exit statuses', async t => {
  const home = await temporary(), server = await startSSH(); t.after(server.close); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const added = await runCLI(home, ['--json', '--accept-new', 'add', 'local', '--host', '127.0.0.1', '--port', String(server.port), '--username', USER, '--password-stdin'], PASSWORD);
  assert.equal(added.code, 0, added.stderr);
  const execution = await runCLI(home, ['--json', 'exec', 'local', '--', 'status7']);
  assert.equal(execution.code, 7, execution.stderr); const result = JSON.parse(execution.stdout); assert.equal(result.exitCode, 7); assert.match(result.stdout, /stdout-tail/); assert.equal(execution.stderr, '');
  const piped = await runCLI(home, ['exec', 'local', '--', 'cat'], 'piped input\n');
  assert.equal(piped.code, 0, piped.stderr); assert.equal(piped.stdout, 'piped input\n');
  const doctor = await runCLI(home, ['doctor', '--json']); assert.equal(doctor.code, 0, doctor.stderr); assert.equal(JSON.parse(doctor.stdout)[0].ok, true);
  const history = await runCLI(home, ['history', '--json']); assert.equal(JSON.parse(history.stdout).length, 2); assert.ok(!history.stdout.includes(PASSWORD)); assert.ok(!history.stdout.includes('status7'));
});
test('team/plugin CLI approvals are explicit and team exports contain no secrets', async t => {
  const home = await temporary(); t.after(() => fs.rm(home, { recursive: true, force: true }));
  await runCLI(home, ['add', 'node', '--host', '127.0.0.1', '--username', USER, '--auth', 'password', '--password-stdin', '--skip-test'], PASSWORD);
  const file = path.join(home, 'team.json'), output = await runCLI(home, ['team', 'export', file, '--json']); assert.equal(output.code, 0, output.stderr);
  assert.ok(!(await fs.readFile(file, 'utf8')).includes(PASSWORD));
  const plugin = path.join(home, 'plugin.mjs'); await fs.writeFile(plugin, 'export default { hooks: {} };');
  const denied = await runCLI(home, ['plugin', 'add', plugin, '--json']); assert.equal(denied.code, 2);
  const approved = await runCLI(home, ['plugin', 'add', plugin, '--yes', '--json']); assert.equal(approved.code, 0, approved.stderr);
  assert.equal(JSON.parse((await runCLI(home, ['plugin', 'list', '--json'])).stdout)[0].id, 'plugin');
});
test('CLI encrypted key authentication and SFTP work with the packaged runtime', async t => {
  const home = await temporary(); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const pair = fixtureKeyPair({ passphrase: 'test-key-passphrase', cipher: 'aes256-ctr', rounds: 16 });
  const server = await startSSH({ authorizedKey: pair.public }); t.after(server.close);
  const keyFile = path.join(home, 'key'), localFile = path.join(home, 'upload.txt');
  await fs.writeFile(keyFile, pair.private, { mode: 0o600 }); await fs.writeFile(localFile, 'packaged SSH transfer');
  const registry = registryAt(home), passphraseSecret = await registry.storeSecret('test-key-passphrase');
  await registry.put('key', profile(server.port, { authType: 'key', keyPath: keyFile, passphraseSecret }));
  const checked = await runCLI(home, ['test', 'key', '--accept-new', '--json']); assert.equal(checked.code, 0, checked.stderr);
  const uploaded = await runCLI(home, ['cp', localFile, 'key:/upload.txt', '--json']); assert.equal(uploaded.code, 0, uploaded.stderr);
  assert.equal(JSON.parse(uploaded.stdout).files, 1); assert.equal(await fs.readFile(path.join(server.remote, 'upload.txt'), 'utf8'), 'packaged SSH transfer');
  const destination = path.join(home, 'download.txt');
  const downloaded = await runCLI(home, ['cp', 'key:/upload.txt', destination, '--json']); assert.equal(downloaded.code, 0, downloaded.stderr);
  assert.equal(await fs.readFile(destination, 'utf8'), 'packaged SSH transfer');
});
test('standalone ignores adjacent dotenv and optional native-addon packages', { skip: !process.env.SHARX_TEST_BINARY }, async t => {
  const home = await temporary(), server = await startSSH(); t.after(server.close); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const registry = registryAt(home), variable = 'SHARX_TEST_UNTRUSTED_DOTENV';
  await registry.put('node', profile(server.port, { secret: { provider: 'env', name: variable } }));
  const working = path.join(home, 'untrusted'), marker = path.join(home, 'native-module-ran');
  await fs.mkdir(path.join(working, 'node_modules', 'cpu-features'), { recursive: true });
  await fs.writeFile(path.join(working, 'node_modules', 'cpu-features', 'package.json'), '{"main":"index.js"}');
  await fs.writeFile(path.join(working, 'node_modules', 'cpu-features', 'index.js'), `require('fs').writeFileSync(${JSON.stringify(marker)}, 'loaded'); module.exports = () => ({});`);
  await fs.writeFile(path.join(working, '.env'), `${variable}=${PASSWORD}\n`);
  const result = await runCLI(home, ['test', 'node', '--accept-new', '--json'], '', { [variable]: undefined }, working);
  assert.equal(result.code, 3, result.stderr); assert.match(JSON.parse(result.stderr).error.message, /not set/);
  assert.equal(await fs.readFile(marker).catch(() => null), null);
});
test('CLI plugin execution is explicit, disableable and hash-checked in the packaged runtime', async t => {
  const home = await temporary(), server = await startSSH(); t.after(server.close); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const added = await runCLI(home, ['add', 'local', '--host', '127.0.0.1', '--port', String(server.port), '--username', USER, '--password-stdin', '--accept-new', '--json'], PASSWORD);
  assert.equal(added.code, 0, added.stderr);
  const module = path.join(home, 'approved.mjs'), marker = path.join(home, 'plugin-marker');
  await fs.writeFile(module, `import fs from 'node:fs/promises'; export default { hooks: { 'pre-connect': () => fs.writeFile(${JSON.stringify(marker)}, 'approved') } };`);
  assert.equal((await runCLI(home, ['plugin', 'add', module, '--yes', '--json'])).code, 0);
  const disabled = await runCLI(home, ['--no-hooks', '--json', 'exec', 'local', '--', 'echo hello']);
  assert.equal(disabled.code, 0, disabled.stderr); assert.equal(await fs.readFile(marker).catch(() => null), null);
  const enabled = await runCLI(home, ['--json', 'exec', 'local', '--', 'echo hello']); assert.equal(enabled.code, 0, enabled.stderr);
  assert.equal(await fs.readFile(marker, 'utf8'), 'approved');
  const plugin = (await registryAt(home).read()).plugins[0]; await fs.appendFile(path.join(home, 'plugins', plugin.file), '\n// changed');
  const changed = await runCLI(home, ['--json', 'exec', 'local', '--', 'echo hello']); assert.equal(changed.code, 8, changed.stderr);
  assert.equal(JSON.parse(changed.stderr).error.code, 'PLUGIN_CHANGED');
});
