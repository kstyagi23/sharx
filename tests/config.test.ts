import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Registry } from '../src/config.js';
import { encrypt, decrypt } from '../src/crypto.js';
import { nameSchema, serverSchema, validateGraph, publicServer } from '../src/types.js';
import { temporary, registryAt, profile, MASTER, PASSWORD } from './helpers.js';

test('AES-GCM authenticates ciphertext and uses a fresh nonce', () => {
  const key = randomBytes(32), value = { password: PASSWORD };
  const first = encrypt(value, key), second = encrypt(value, key);
  assert.notEqual(first, second);
  assert.deepEqual(decrypt(first, key), value);
  assert.throws(() => decrypt(first, randomBytes(32)), /Cannot unlock/);
  const bad = JSON.parse(first); bad.tag = randomBytes(16).toString('base64');
  assert.throws(() => decrypt(JSON.stringify(bad), key), /tampered/);
});
test('registry encrypts metadata and credentials; only alias completion cache is public', async t => {
  const home = await temporary(); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const registry = registryAt(home), secret = await registry.storeSecret(PASSWORD);
  await registry.put('production', profile(22, { host: 'private.example', secret }));
  const raw = await fs.readFile(registry.file, 'utf8');
  assert.ok(!raw.includes(PASSWORD)); assert.ok(!raw.includes('private.example')); assert.ok(!raw.includes('production'));
  assert.equal(await registry.localSecret(secret.provider === 'local' ? secret.id : ''), PASSWORD);
  assert.deepEqual(await registry.names(), ['production']);
  assert.ok(!(await fs.readFile(path.join(home, 'key.json'), 'utf8')).includes(MASTER));
  assert.deepEqual((await registryAt(home).get('production')).host, 'private.example');
  if (process.platform !== 'win32') assert.equal((await fs.stat(registry.file)).mode & 0o777, 0o600);
});
test('incorrect master password never overwrites existing data', async t => {
  const home = await temporary(); t.after(() => fs.rm(home, { recursive: true, force: true }));
  await registryAt(home).put('server', profile(22));
  const before = await fs.readFile(path.join(home, 'servers.json'));
  const wrong = new Registry({ home, backend: 'password', masterPassword: 'wrong-password-that-is-long-enough' });
  await assert.rejects(wrong.put('another', profile(22)), /Cannot unlock/);
  assert.deepEqual(await fs.readFile(path.join(home, 'servers.json')), before);
});
test('missing key metadata never regenerates an encryption key', async t => {
  const home = await temporary(); t.after(() => fs.rm(home, { recursive: true, force: true }));
  await registryAt(home).put('server', profile(22));
  await fs.unlink(path.join(home, 'key.json'));
  await assert.rejects(registryAt(home).migrate(), /metadata is missing/);
  assert.equal(await fs.readFile(path.join(home, 'key.json')).catch(() => null), null);
});
test('legacy plaintext registry migrates without leaving plaintext backups', async t => {
  const home = await temporary(); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const registry = registryAt(home);
  await fs.writeFile(registry.file, JSON.stringify({ legacy: { host: '127.0.0.1', port: '22', username: 'user', authType: 'password', password: PASSWORD } }));
  const server = await registry.get('legacy'); // Automatic secure migration.
  assert.equal(server.port, 22); assert.equal(server.secret?.provider, 'local');
  assert.ok(!(await fs.readFile(registry.file, 'utf8')).includes(PASSWORD));
  assert.equal((await registry.status()).encrypted, true);
  assert.deepEqual((await fs.readdir(home)).sort(), ['key.json', 'names.json', 'servers.json']);
});
test('invalid legacy data fails before any write', async t => {
  const home = await temporary(); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const registry = registryAt(home), raw = '{"broken":{"host":"x","port":"22.5","username":"user","authType":"password"}}';
  await fs.writeFile(registry.file, raw);
  await assert.rejects(registry.read());
  assert.equal(await fs.readFile(registry.file, 'utf8'), raw);
});
test('concurrent transactions serialize and retain every profile', async t => {
  const home = await temporary(); t.after(() => fs.rm(home, { recursive: true, force: true }));
  await Promise.all(Array.from({ length: 12 }, (_, i) => registryAt(home).put(`node-${i}`, profile(22))));
  assert.equal(Object.keys((await registryAt(home).read()).servers).length, 12);
  assert.equal(await fs.readFile(path.join(home, 'registry.lock')).catch(() => null), null);
});
test('rename updates jump references; conflicting writes and referenced removals are safe', async t => {
  const home = await temporary(); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const registry = registryAt(home);
  await registry.put('jump', profile(22)); await registry.put('target', profile(22, { jump: 'jump' }));
  await registry.put('gateway', await registry.get('jump'), { oldName: 'jump' });
  assert.equal((await registry.get('target')).jump, 'gateway');
  await assert.rejects(registry.put('target', profile(2222)), /already exists/);
  await assert.rejects(registry.remove('gateway'), /not registered/);
  assert.equal((await registry.get('target')).port, 22);
  assert.equal((await registry.get('gateway')).port, 22);
});
test('host-key races never replace an existing trusted fingerprint', async t => {
  const home = await temporary(); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const registry = registryAt(home), key = { fingerprint: 'first', type: 'ssh-ed25519', key: 'AAAA' };
  await registry.trustHost('[server]:22', key);
  await assert.rejects(registry.trustHost('[server]:22', { ...key, fingerprint: 'second' }), /Host key changed/);
  assert.equal((await registry.knownHost('[server]:22'))?.fingerprint, 'first');
});
test('native keychain adapter stores passwords outside the encrypted registry', async t => {
  const home = await temporary(); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const store = new Map<string, string>();
  const keychain = { get: async (account: string) => store.get(account) ?? null, set: async (account: string, value: string) => { store.set(account, value); }, delete: async (account: string) => { store.delete(account); } };
  const registry = new Registry({ home, keychain, backend: 'keychain' });
  const secret = await registry.storeSecret(PASSWORD);
  await registry.put('host', profile(22, { secret }));
  const data = await registry.read();
  assert.equal(Object.values(data.secrets)[0].storage, 'keychain');
  assert.ok(JSON.stringify(data).includes('keychain')); assert.ok(!JSON.stringify(data).includes(PASSWORD));
  await registry.remove('host');
  assert.equal(store.size, 1); // Master key is retained, password is removed.
});
test('validation rejects fractional ports, unsafe names and cyclic jump chains', () => {
  assert.equal(serverSchema.safeParse({ ...profile(22), port: 22.5 }).success, false);
  assert.equal(serverSchema.safeParse({ ...profile(22), username: 'Jane Smith' }).success, true);
  for (const name of ['--help', '__proto__', 'space name', '../escape']) assert.equal(nameSchema.safeParse(name).success, false);
  assert.throws(() => validateGraph({ a: profile(22, { jump: 'b' }), b: profile(22, { jump: 'a' }) }), /cycle/);
  const data = publicServer(profile(22, { startup: PASSWORD, hooks: { 'pre-connect': PASSWORD } }));
  assert.ok(!JSON.stringify(data).includes(PASSWORD));
});
test('non-interactive vault initialization never invokes a password prompt', async t => {
  const home = await temporary(); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const registry = new Registry({ home, backend: 'password', masterPassword: '', interactive: false,
    prompt: async () => { assert.fail('Unexpected password prompt.'); } });
  await assert.rejects(registry.migrate(), /non-interactive\/JSON/);
});
test('replacing a credential removes only obsolete referenced secrets, not pending unrelated ones', async t => {
  const home = await temporary(); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const registry = registryAt(home), old = await registry.storeSecret('old-password'), pending = await registry.storeSecret('pending-password');
  await registry.put('node', profile(22, { secret: old }));
  const updated = await registry.storeSecret('new-password'); await registry.put('node', profile(22, { secret: updated }), { oldName: 'node' });
  const data = await registry.read();
  assert.equal(old.provider === 'local' && Object.hasOwn(data.secrets, old.id), false);
  assert.equal(pending.provider === 'local' && Object.hasOwn(data.secrets, pending.id), true);
});
