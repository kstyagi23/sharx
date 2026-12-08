import { promises as fs, type Stats as FSStats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ssh2, { type SFTPWrapper, type Attributes, type Connection as ServerClient, type ParsedKey } from 'ssh2';
import { Registry } from '../src/config.js';
import { serverSchema, type ServerConfig } from '../src/types.js';

export const MASTER = 'test-master-password-with-32-characters';
export const PASSWORD = 'test-only-SSH-password-!42';
export const USER = 'sharx-test-user';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export function fixtureKeyPair(options?: { passphrase: string; cipher: string; rounds: number }): { private: string; public: string } {
  // ssh2's Ed25519 fixture generator strips rare leading zero public bytes in
  // its ASN.1 conversion (keygen.js). Validate fixtures before use and generate
  // a different key if that upstream bug occurs. Production Sharx never
  // generates, retries, or silently changes a user's key.
  for (let attempt = 0; attempt < 5; attempt++) {
    const pair = ssh2.utils.generateKeyPairSync('ed25519', options ?? {});
    const parsed = ssh2.utils.parseKey(pair.private, options?.passphrase);
    if (!(parsed instanceof Error)) return pair;
    if (!parsed.message.includes('Malformed OpenSSH private key')) throw parsed;
  }
  throw new Error('Could not generate a valid test-only Ed25519 fixture.');
}
export async function temporary(): Promise<string> {
  const base = process.env.OPENCODE_SESSION_ID && process.platform === 'win32' ? path.join(os.tmpdir(), 'opencode') : os.tmpdir();
  await fs.mkdir(base, { recursive: true });
  return fs.mkdtemp(path.join(base, 'sharx-test-'));
}
export function registryAt(home: string): Registry {
  return new Registry({ home, masterPassword: MASTER, backend: 'password' });
}
export function profile(port: number, options: Partial<ServerConfig> = {}): ServerConfig {
  return serverSchema.parse({ host: '127.0.0.1', port, username: USER, authType: 'password', timeout: 3, ...options });
}
export async function register(registry: Registry, name: string, port: number, options: Partial<ServerConfig> = {}): Promise<void> {
  const secret = await registry.storeSecret(PASSWORD);
  await registry.put(name, profile(port, { secret, ...options }));
}
function attrs(stat: FSStats): Attributes {
  return { mode: stat.mode, uid: stat.uid, gid: stat.gid, size: stat.size, atime: Math.floor(stat.atimeMs / 1000), mtime: Math.floor(stat.mtimeMs / 1000) };
}
function serveSFTP(sftp: SFTPWrapper, root: string, refuseRename = false): void {
  type Handle = { file?: FileHandle; dir?: string; sent?: boolean };
  const handles = new Map<string, Handle>();
  let next = 0;
  const local = (remote: string) => path.join(root, ...path.posix.resolve('/', remote).split('/').filter(Boolean));
  const response = (id: number, work: () => Promise<void>) => {
    void work().catch(error => sftp.status(id, error?.code === 'ENOENT' ? 2 : error?.code === 'EACCES' ? 3 : 4));
  };
  const newHandle = (item: Handle) => { const handle = Buffer.alloc(4); handle.writeUInt32BE(++next); handles.set(handle.toString('hex'), item); return handle; };
  const item = (handle: Buffer) => {
    const value = handles.get(handle.toString('hex'));
    if (!value) throw new Error('Missing handle.');
    return value;
  };
  sftp.on('OPEN', (id, filename, flags, mode) => response(id, async () => {
    const file = await fs.open(local(filename), ssh2.utils.sftp.flagsToString(flags) ?? 'r', mode.mode ?? 0o600);
    sftp.handle(id, newHandle({ file }));
  }));
  sftp.on('READ', (id, handle, offset, length) => response(id, async () => {
    const buffer = Buffer.alloc(Math.min(length, 32768));
    const { bytesRead } = await item(handle).file!.read(buffer, 0, buffer.length, offset);
    if (!bytesRead) sftp.status(id, 1); else sftp.data(id, buffer.subarray(0, bytesRead));
  }));
  sftp.on('WRITE', (id, handle, offset, data) => response(id, async () => {
    let written = 0;
    while (written < data.length) { const result = await item(handle).file!.write(data, written, data.length - written, offset + written); written += result.bytesWritten; }
    sftp.status(id, 0);
  }));
  sftp.on('CLOSE', (id, handle) => response(id, async () => {
    const current = item(handle); await current.file?.close(); handles.delete(handle.toString('hex')); sftp.status(id, 0);
  }));
  sftp.on('FSTAT', (id, handle) => response(id, async () => { sftp.attrs(id, attrs(await item(handle).file!.stat())); }));
  for (const event of ['STAT', 'LSTAT'] as const) sftp.on(event, (id: number, filename: string) => response(id, async () => { sftp.attrs(id, attrs(await fs.lstat(local(filename)))); }));
  sftp.on('REALPATH', (id, filename) => response(id, async () => {
    const resolved = path.posix.resolve('/', filename);
    sftp.name(id, [{ filename: resolved, longname: resolved, attrs: attrs(await fs.stat(local(filename))) }]);
  }));
  sftp.on('OPENDIR', (id, filename) => response(id, async () => {
    await fs.readdir(local(filename)); sftp.handle(id, newHandle({ dir: filename }));
  }));
  sftp.on('READDIR', (id, handle) => response(id, async () => {
    const current = item(handle);
    if (current.sent) { sftp.status(id, 1); return; }
    current.sent = true;
    const names = await fs.readdir(local(current.dir!));
    sftp.name(id, await Promise.all(names.map(async filename => ({ filename, longname: filename,
      attrs: attrs(await fs.lstat(local(path.posix.join(current.dir!, filename)))) }))));
  }));
  sftp.on('MKDIR', (id, filename, mode) => response(id, async () => { await fs.mkdir(local(filename), { mode: mode.mode ?? 0o700 }); sftp.status(id, 0); }));
  sftp.on('REMOVE', (id, filename) => response(id, async () => { await fs.unlink(local(filename)); sftp.status(id, 0); }));
  sftp.on('RENAME', (id, from, to) => response(id, async () => { if (refuseRename) { sftp.status(id, 3); return; } await fs.rename(local(from), local(to)); sftp.status(id, 0); }));
  sftp.on('SETSTAT', (id, filename, mode) => response(id, async () => {
    if (mode.mode !== undefined) await fs.chmod(local(filename), mode.mode);
    if (mode.mtime !== undefined) await fs.utimes(local(filename), mode.atime ?? mode.mtime, mode.mtime);
    sftp.status(id, 0);
  }));
  sftp.on('FSETSTAT', (id, handle, mode) => response(id, async () => {
    if (mode.mode !== undefined) await item(handle).file!.chmod(mode.mode);
    sftp.status(id, 0);
  }));
  sftp.on('close', () => { for (const current of handles.values()) void current.file?.close().catch(() => {}); handles.clear(); });
  sftp.on('error', () => {});
}
export type TestSSH = {
  port: number; remote: string; executed: string[]; windows: Array<{ rows: number; cols: number }>;
  close: () => Promise<void>;
};
export async function startSSH(options: { port?: number; privateKey?: string; authorizedKey?: string; rejectAuth?: boolean; keyboard?: boolean; refuseRename?: boolean } = {}): Promise<TestSSH> {
  const host = options.privateKey ?? fixtureKeyPair().private;
  const remote = await temporary(), clients = new Set<ServerClient>(), sockets = new Set<net.Socket>();
  const forwards = new Set<net.Server>(), executed: string[] = [], windows: Array<{ rows: number; cols: number }> = [];
  const parsed = options.authorizedKey ? ssh2.utils.parseKey(options.authorizedKey) : undefined;
  const authorized = parsed && !(parsed instanceof Error) ? parsed : undefined;
  const server = new ssh2.Server({ hostKeys: [host] }, client => {
    clients.add(client); client.on('close', () => clients.delete(client)); client.on('error', () => {});
    client.on('authentication', ctx => {
      if (options.rejectAuth || ctx.username !== USER) { ctx.reject(['password', 'publickey']); return; }
      if (ctx.method === 'password' && !options.keyboard && ctx.password === PASSWORD) ctx.accept();
      else if (ctx.method === 'publickey' && authorized && ctx.key.data.equals(authorized.getPublicSSH()) &&
        (!ctx.signature || authorized.verify(ctx.blob!, ctx.signature, ctx.hashAlgo))) ctx.accept();
      else if (ctx.method === 'keyboard-interactive' && options.keyboard) ctx.prompt([{ prompt: 'Password:', echo: false }],
        answers => answers[0] === PASSWORD ? ctx.accept() : ctx.reject());
      else ctx.reject(options.keyboard ? ['keyboard-interactive'] : ['password', 'publickey']);
    });
    client.on('ready', () => {
      client.on('session', accept => {
        const session = accept();
        session.on('pty', accept => accept());
        session.on('window-change', (accept, _reject, info) => { windows.push({ rows: info.rows, cols: info.cols }); accept?.(); });
        session.on('shell', accept => {
          const stream = accept(); stream.on('error', () => {}); stream.write('Welcome to test SSH\r\n');
          stream.on('data', (data: Buffer) => { if (data.toString().includes('exit')) { stream.exit(0); stream.end('Goodbye\r\n'); } else stream.write(data); });
        });
        session.on('exec', (accept, _reject, info) => {
          const stream = accept(); stream.on('error', () => {}); executed.push(info.command);
          if (info.command === 'cat') {
            stream.on('data', (data: Buffer) => stream.write(data));
            stream.on('end', () => { stream.exit(0); stream.end(); });
          } else if (info.command === 'slow') {
            // Intentionally held open until the test client closes it.
            stream.resume();
          } else if (info.command === 'status7') {
            stream.write('stdout-before-exit\n'); stream.stderr.write('remote-error\n');
            stream.exit(7); stream.end('stdout-tail\n');
          } else if (info.command === 'large') {
            stream.write(Buffer.alloc(100000, 'x')); stream.exit(0); stream.end();
          } else {
            stream.write(info.command === 'echo hello' ? 'hello\n' : `ran:${info.command}\n`); stream.exit(0); stream.end();
          }
        });
        session.on('sftp', accept => serveSFTP(accept(), remote, options.refuseRename));
      });
      client.on('tcpip', (accept, reject, info) => {
        if (!['127.0.0.1', 'localhost', '::1'].includes(info.destIP)) { reject(); return; }
        const socket = net.connect({ host: info.destIP, port: info.destPort }); sockets.add(socket);
        socket.on('close', () => sockets.delete(socket)); socket.on('error', () => { reject(); socket.destroy(); });
        socket.once('connect', () => {
          const channel = accept(); channel.on('error', () => socket.destroy()); socket.pipe(channel).pipe(socket);
          socket.once('close', () => channel.destroy()); channel.once('close', () => socket.destroy());
        });
      });
      client.on('request', (accept, reject, name, info) => {
        if (name === 'tcpip-forward') {
          const listener = net.createServer(socket => {
            sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => socket.destroy());
            client.forwardOut(info.bindAddr, (listener.address() as net.AddressInfo).port, socket.remoteAddress ?? '127.0.0.1', socket.remotePort ?? 0,
              (error, channel) => { if (error) { socket.destroy(); return; } channel.on('error', () => socket.destroy()); socket.pipe(channel).pipe(socket); socket.once('close', () => channel.destroy()); channel.once('close', () => socket.destroy()); });
          });
          listener.on('error', () => reject?.());
          listener.listen(info.bindPort, info.bindAddr, () => { forwards.add(listener); accept?.((listener.address() as net.AddressInfo).port); });
        } else if (name === 'cancel-tcpip-forward') {
          const listener = [...forwards].find(s => (s.address() as net.AddressInfo)?.port === info.bindPort);
          if (listener) { listener.close(); forwards.delete(listener); } accept?.();
        } else reject?.();
      });
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(options.port ?? 0, '127.0.0.1', resolve); });
  return { port: (server.address() as net.AddressInfo).port, remote, executed, windows, close: async () => {
    clients.forEach(client => client.end());
    sockets.forEach(socket => socket.destroy());
    for (const forward of forwards) forward.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(remote, { recursive: true, force: true });
  } };
}
export async function echoServer(): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer(socket => { sockets.add(socket); socket.on('error', () => socket.destroy()); socket.on('close', () => sockets.delete(socket)); socket.pipe(socket); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as net.AddressInfo).port, close: async () => { sockets.forEach(s => s.destroy()); await new Promise<void>(resolve => server.close(() => resolve())); } };
}
export async function runCLI(home: string, args: string[], input = '', extraEnv: NodeJS.ProcessEnv = {}, cwd = root): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const binary = process.env.SHARX_TEST_BINARY;
    const child = spawn(binary ?? process.execPath, [...(binary ? [] : ['--import', 'tsx', path.join(root, 'src', 'index.ts')]), '--home', home, ...args], {
      cwd, env: { ...process.env, SHARX_KEYSTORE: 'password', SHARX_MASTER_PASSWORD: MASTER, NO_COLOR: '1', ...extraEnv }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`CLI timed out: ${args.join(' ')}\n${stderr}`)); }, 30_000);
    child.stdout.on('data', data => { stdout += data; }); child.stderr.on('data', data => { stderr += data; });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    child.stdin.end(input);
  });
}
export function parsedKey(value: string, passphrase?: string): ParsedKey {
  const parsed = ssh2.utils.parseKey(value, passphrase);
  if (parsed instanceof Error) throw parsed;
  return parsed;
}
