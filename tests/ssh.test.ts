import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { PassThrough, Readable } from 'node:stream';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import ssh2 from 'ssh2';
import { openConnection, testConnection, execCommand, createInteractiveSession, type TerminalIO } from '../src/ssh.js';
import { TunnelManager } from '../src/tunnels.js';
import { copy } from '../src/transfer.js';
import { mux } from '../src/mux.js';
import { SharxError } from '../src/errors.js';
import { temporary, registryAt, register, startSSH, echoServer, PASSWORD, profile, parsedKey, fixtureKeyPair } from './helpers.js';

test('real SSH password authentication, strict host trust and keyboard-interactive authentication', async t => {
  const home = await temporary(), server = await startSSH(); t.after(server.close); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const registry = registryAt(home); await register(registry, 'local', server.port);
  await assert.rejects(testConnection(registry, 'local', { interactive: false }), e => (e as SharxError).code === 'HOST_KEY_UNKNOWN');
  const result = await testConnection(registry, 'local', { interactive: false, acceptNew: true });
  assert.match(result.fingerprint!, /^SHA256:/);
  await testConnection(registry, 'local', { interactive: false });
  await assert.rejects(testConnection(registry, 'local', { interactive: false, credentials: { password: 'wrong' } }), /authentication|Authentication/);
  const keyboard = await startSSH({ keyboard: true }); t.after(keyboard.close);
  await register(registry, 'keyboard', keyboard.port);
  await testConnection(registry, 'keyboard', { interactive: false, acceptNew: true });
});
test('changed host keys are rejected even with --accept-new', async t => {
  const home = await temporary(); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const first = await startSSH(), registry = registryAt(home);
  await register(registry, 'local', first.port); await testConnection(registry, 'local', { acceptNew: true, interactive: false });
  await first.close();
  const replacement = await startSSH({ port: first.port }); t.after(replacement.close);
  await assert.rejects(testConnection(registry, 'local', { acceptNew: true, interactive: false }), error => (error as SharxError).code === 'HOST_KEY_CHANGED');
});
test('encrypted OpenSSH private keys authenticate and incorrect passphrases fail safely', async t => {
  const home = await temporary(); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const pair = fixtureKeyPair({ passphrase: 'encrypted-key-passphrase', cipher: 'aes256-ctr', rounds: 16 });
  const server = await startSSH({ authorizedKey: pair.public }); t.after(server.close);
  const file = path.join(home, 'id_ed25519'); await fs.writeFile(file, pair.private, { mode: 0o600 });
  const registry = registryAt(home), passphraseSecret = await registry.storeSecret('encrypted-key-passphrase');
  await registry.put('key', profile(server.port, { authType: 'key', keyPath: file, passphraseSecret }));
  await testConnection(registry, 'key', { acceptNew: true, interactive: false });
  await assert.rejects(testConnection(registry, 'key', { interactive: false, credentials: { passphrase: 'bad' } }), /decrypt\/parse/);
});
test('SSH agent protocol authenticates without copying key material into profiles', async t => {
  const home = await temporary(); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const pair = fixtureKeyPair(), key = parsedKey(pair.private);
  const server = await startSSH({ authorizedKey: pair.public }); t.after(server.close);
  const sockets = new Set<net.Socket>();
  const agent = net.createServer(socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {});
    const protocol = new ssh2.AgentProtocol(false); protocol.on('error', () => socket.destroy());
    protocol.on('identities', req => protocol.getIdentitiesReply(req, [key]));
    protocol.on('sign', (req, _key, data, options) => protocol.signReply(req, key.sign(data, options.hash)));
    socket.pipe(protocol).pipe(socket);
  });
  const address = process.platform === 'win32' ? `\\\\.\\pipe\\sharx-test-${randomUUID()}` : path.join(home, 'agent.sock');
  await new Promise<void>(resolve => agent.listen(address, resolve));
  t.after(async () => { sockets.forEach(s => s.destroy()); await new Promise<void>(resolve => agent.close(() => resolve())); });
  const old = process.env.SSH_AUTH_SOCK; process.env.SSH_AUTH_SOCK = address;
  try {
    const registry = registryAt(home); await registry.put('agent', profile(server.port, { authType: 'agent' }));
    await testConnection(registry, 'agent', { acceptNew: true, interactive: false });
  } finally { if (old === undefined) delete process.env.SSH_AUTH_SOCK; else process.env.SSH_AUTH_SOCK = old; }
});
test('remote exec preserves stdout, stderr, trailing output, stdin and exit status', async t => {
  const home = await temporary(), server = await startSSH(); t.after(server.close); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const registry = registryAt(home); await register(registry, 'local', server.port);
  const connection = await openConnection(registry, 'local', { acceptNew: true, interactive: false }); t.after(() => connection.close());
  const first = await execCommand(connection, 'status7');
  assert.equal(first.exitCode, 7); assert.equal(first.stdout, 'stdout-before-exit\nstdout-tail\n'); assert.equal(first.stderr, 'remote-error\n');
  const stdin = await execCommand(connection, 'cat', { stdin: Readable.from(['piped ', 'input\n']) }); assert.equal(stdin.stdout, 'piped input\n');
  await assert.rejects(execCommand(connection, 'large', { maxBytes: 100 }), /exceeded/);
  await assert.rejects(execCommand(connection, 'slow', { timeout: 1 }), /timed out/);
  const controller = new AbortController();
  const pending = execCommand(connection, 'slow', { signal: controller.signal }); controller.abort();
  await assert.rejects(pending, /cancelled/);
});
test('interactive terminal forwards resize, preserves tail output and restores raw mode/listeners', async t => {
  const home = await temporary(), server = await startSSH(); t.after(server.close); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const registry = registryAt(home); await register(registry, 'local', server.port);
  const connection = await openConnection(registry, 'local', { acceptNew: true, interactive: false }); t.after(() => connection.close());
  const raw: boolean[] = [];
  const stdin = Object.assign(new PassThrough(), { isTTY: true, isRaw: true, setRawMode(value: boolean) { raw.push(value); this.isRaw = value; return this; } });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, rows: 24, columns: 80 }), stderr = new PassThrough();
  let output = '', sent = false;
  stdout.on('data', data => {
    output += data.toString();
    if (!sent && output.includes('Welcome')) { sent = true; setImmediate(() => { stdout.rows = 40; stdout.columns = 120; stdout.emit('resize'); stdin.write('exit\r'); }); }
  });
  const code = await createInteractiveSession(connection, undefined, undefined, { stdin, stdout, stderr } as unknown as TerminalIO);
  assert.equal(code, 0); assert.ok(output.includes('Goodbye')); assert.deepEqual(raw, [true, true]);
  assert.equal(stdout.listenerCount('resize'), 0); assert.equal(stdin.listenerCount('data'), 0);
  assert.deepEqual(server.windows.at(-1), { rows: 40, cols: 120 });
});
test('jump hosts build an authenticated multi-hop SSH connection', async t => {
  const home = await temporary(), bastion = await startSSH(), target = await startSSH(); t.after(bastion.close); t.after(target.close); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const registry = registryAt(home); await register(registry, 'bastion', bastion.port); await register(registry, 'target', target.port, { jump: 'bastion' });
  const connection = await openConnection(registry, 'target', { acceptNew: true, interactive: false }); t.after(() => connection.close());
  assert.equal(connection.clients.length, 2); assert.equal((await execCommand(connection, 'echo hello')).stdout, 'hello\n');
});
async function readBytes(socket: net.Socket, length: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('Socket read timed out.')); }, 5000);
    const cleanup = () => { clearTimeout(timer); socket.off('readable', read); socket.off('error', fail); socket.off('end', ended); };
    const read = () => { const data: Buffer | null = socket.read(length); if (data) { cleanup(); resolve(data); } };
    const fail = (error: Error) => { cleanup(); reject(error); };
    const ended = () => { cleanup(); reject(new Error('Socket ended early.')); };
    socket.on('readable', read).once('error', fail).once('end', ended); read();
  });
}
async function exchange(port: number, message: string): Promise<string> {
  const socket = net.connect(port, '127.0.0.1');
  try { await once(socket, 'connect'); socket.write(message); return (await readBytes(socket, Buffer.byteLength(message))).toString(); }
  finally { socket.destroy(); }
}
test('local, remote and fragmented SOCKS5 forwards carry real TCP traffic', async t => {
  const home = await temporary(), server = await startSSH(), echo = await echoServer(); t.after(server.close); t.after(echo.close); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const registry = registryAt(home); await register(registry, 'local', server.port);
  const connection = await openConnection(registry, 'local', { acceptNew: true, interactive: false }); t.after(() => connection.close());
  const manager = new TunnelManager(connection); t.after(() => manager.close());
  await manager.local({ bind: '127.0.0.1', port: 0, host: '127.0.0.1', targetPort: echo.port });
  await manager.remoteForward({ bind: '127.0.0.1', port: 0, host: '127.0.0.1', targetPort: echo.port });
  await manager.dynamic({ bind: '127.0.0.1', port: 0 });
  assert.equal(await exchange(manager.info[0].port, 'local'), 'local'); assert.equal(await exchange(manager.info[1].port, 'remote'), 'remote');
  const socket = net.connect(manager.info[2].port, '127.0.0.1');
  try {
    await once(socket, 'connect');
    socket.write(Buffer.from([5])); socket.write(Buffer.from([1, 0]));
    assert.deepEqual(await readBytes(socket, 2), Buffer.from([5, 0]));
    const request = Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, 0, 0]); request.writeUInt16BE(echo.port, 8);
    socket.write(request.subarray(0, 3)); socket.write(request.subarray(3));
    assert.equal((await readBytes(socket, 10))[1], 0);
    socket.write('socks'); assert.equal((await readBytes(socket, 5)).toString(), 'socks');
  } finally { socket.destroy(); }
  const controller = new AbortController(), waiting = manager.wait(controller.signal); controller.abort(); assert.equal(await waiting, 130);
});
test('recursive SFTP upload/download is atomic, handles empty files and preserves originals on conflicts', async t => {
  const home = await temporary(), server = await startSSH(); t.after(server.close); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const registry = registryAt(home); await register(registry, 'local', server.port);
  const connection = await openConnection(registry, 'local', { acceptNew: true, interactive: false }); t.after(() => connection.close());
  const source = path.join(home, 'source'); await fs.mkdir(path.join(source, 'nested'), { recursive: true });
  await fs.writeFile(path.join(source, 'nested', 'file.txt'), 'hello SSH'); await fs.writeFile(path.join(source, 'empty'), '');
  const upload = await copy(connection, { path: source }, { server: 'local', path: '/uploaded' }, { recursive: true });
  assert.equal(upload.files, 2); assert.equal(upload.bytes, 9);
  assert.equal(await fs.readFile(path.join(server.remote, 'uploaded', 'nested', 'file.txt'), 'utf8'), 'hello SSH');
  const destination = path.join(home, 'download');
  assert.equal((await copy(connection, { server: 'local', path: '/uploaded' }, { path: destination }, { recursive: true, preserve: true })).files, 2);
  assert.equal(await fs.readFile(path.join(destination, 'nested', 'file.txt'), 'utf8'), 'hello SSH');
  await assert.rejects(copy(connection, { path: path.join(source, 'empty') }, { server: 'local', path: '/uploaded/nested/file.txt' }), /Destination exists/);
  assert.equal(await fs.readFile(path.join(server.remote, 'uploaded', 'nested', 'file.txt'), 'utf8'), 'hello SSH');
  await copy(connection, { path: path.join(source, 'empty') }, { server: 'local', path: '/uploaded/nested/file.txt' }, { force: true });
  assert.equal((await fs.stat(path.join(server.remote, 'uploaded', 'nested', 'file.txt'))).size, 0);
});
test('native OpenSSH mux starts, reports status and stops', { skip: process.platform === 'win32' }, async t => {
  const home = await temporary(); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const pair = fixtureKeyPair(), server = await startSSH({ authorizedKey: pair.public }); t.after(server.close);
  const file = path.join(home, 'key'); await fs.writeFile(file, pair.private, { mode: 0o600 });
  const registry = registryAt(home); await registry.put('key', profile(server.port, { authType: 'key', keyPath: file }));
  await testConnection(registry, 'key', { interactive: false, acceptNew: true });
  assert.equal((await mux(registry, 'key', 'start')).running, true);
  t.after(async () => { await mux(registry, 'key', 'stop').catch(() => {}); });
  assert.equal((await mux(registry, 'key', 'status')).running, true);
  assert.equal((await mux(registry, 'key', 'stop')).running, false);
  assert.equal((await mux(registry, 'key', 'status')).running, false);
});
test('failed atomic SFTP replacement preserves the original and removes its temporary file', async t => {
  const home = await temporary(), server = await startSSH({ refuseRename: true }); t.after(server.close); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const registry = registryAt(home); await register(registry, 'local', server.port);
  const connection = await openConnection(registry, 'local', { acceptNew: true, interactive: false }); t.after(() => connection.close());
  const source = path.join(home, 'replacement.txt'); await fs.writeFile(source, 'new');
  await fs.writeFile(path.join(server.remote, 'original.txt'), 'original');
  await assert.rejects(copy(connection, { path: source }, { server: 'local', path: '/original.txt' }, { force: true }));
  assert.equal(await fs.readFile(path.join(server.remote, 'original.txt'), 'utf8'), 'original');
  assert.deepEqual(await fs.readdir(server.remote), ['original.txt']);
});
