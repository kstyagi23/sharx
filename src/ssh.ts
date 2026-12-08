import ssh2, { type Client as SSHClient, type ConnectConfig, type ClientChannel } from 'ssh2';
import { promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import type { Duplex, Readable, Writable } from 'node:stream';
import { confirm, input, password } from '@inquirer/prompts';
import { Registry } from './config.js';
import { Secrets } from './secrets.js';
import { expandPath } from './utils.js';
import { SharxError, messageOf } from './errors.js';
import { validateGraph, type ServerConfig, type Credentials, type KnownHost } from './types.js';
const { Client, utils } = ssh2;

export type ConnectionOptions = {
  acceptNew?: boolean; interactive?: boolean; credentials?: Credentials;
  profile?: ServerConfig; signal?: AbortSignal;
};
export function endpoint(server: Pick<ServerConfig, 'host' | 'port'>): string {
  return `[${server.host.toLowerCase()}]:${server.port}`;
}
export function hostKey(raw: Buffer): KnownHost {
  if (raw.length < 4) throw new SharxError('Invalid SSH host key.', 'HOST_KEY', 6);
  const length = raw.readUInt32BE(0);
  if (length > 128 || length + 4 > raw.length) throw new SharxError('Invalid SSH host key.', 'HOST_KEY', 6);
  const type = raw.subarray(4, 4 + length).toString('utf8');
  if (!/^(?:ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-nistp(?:256|384|521))$/.test(type)) throw new SharxError('Unsupported SSH host key type.', 'HOST_KEY', 6);
  return { fingerprint: `SHA256:${createHash('sha256').update(raw).digest('base64').replace(/=+$/, '')}`,
    type, key: raw.toString('base64') };
}
export class SSHConnection {
  constructor(readonly client: SSHClient, readonly clients: SSHClient[], readonly profile: ServerConfig) {}
  close(): void { for (const client of [...this.clients].reverse()) client.destroy(); }
}

async function connectOne(registry: Registry, server: ServerConfig, options: ConnectionOptions, sock?: Duplex): Promise<SSHClient> {
  if (options.signal?.aborted) throw new SharxError('Connection cancelled.', 'CANCELLED', 130);
  const interactive = options.interactive !== false;
  const credentials = await new Secrets(registry).credentials(server, options.credentials, interactive);
  let privateKey: Buffer | undefined;
  if (server.authType === 'key') {
    try { privateKey = await fs.readFile(expandPath(server.keyPath!)); }
    catch { throw new SharxError(`Cannot read SSH key file: ${server.keyPath}`, 'AUTH', 3); }
    let parsed = utils.parseKey(privateKey, credentials.passphrase);
    if (parsed instanceof Error && /encrypted|passphrase/i.test(parsed.message) && !credentials.passphrase && interactive && process.stdin.isTTY) {
      credentials.passphrase = await password({ message: `Passphrase for ${server.keyPath}`, mask: true });
      if (options.credentials && !server.passphraseSecret) options.credentials.passphrase = credentials.passphrase;
      parsed = utils.parseKey(privateKey, credentials.passphrase);
    }
    if (parsed instanceof Error) throw new SharxError('Cannot decrypt/parse private key. Check the key format and passphrase.', 'AUTH', 3);
  }
  const known = await registry.knownHost(endpoint(server));
  let verificationError: Error | undefined;
  let pauseDeadline = () => {}, resumeDeadline = () => {};
  let handshakeFailed = false;
  const config: ConnectConfig = {
    host: server.host, port: server.port, username: server.username, sock,
    readyTimeout: 0, keepaliveInterval: 10_000, keepaliveCountMax: 3,
    tryKeyboard: true,
    password: server.authType === 'password' ? credentials.password : undefined,
    privateKey, passphrase: credentials.passphrase,
    agent: server.authType === 'agent' ? (process.env.SSH_AUTH_SOCK ?? (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined)) : undefined,
    hostVerifier: (key: Buffer, done: (accepted: boolean) => void) => {
      // A person must have time to inspect a fingerprint/unlock the keychain.
      if (interactive && process.stdin.isTTY) pauseDeadline();
      void (async () => {
        const received = hostKey(key);
        if (known) {
          if (known.fingerprint !== received.fingerprint) throw new SharxError(
            `HOST KEY CHANGED for ${endpoint(server)}. Expected ${known.fingerprint}; received ${received.fingerprint}. Verify with the administrator before using sharx known-hosts forget.`,
            'HOST_KEY_CHANGED', 6);
          return true;
        }
        let accepted = options.acceptNew ?? false;
        if (!accepted && interactive && process.stdin.isTTY) accepted = await confirm({
          message: `Trust new host ${endpoint(server)} (${received.type})\n  ${received.fingerprint}?`, default: false,
        });
        if (!accepted) throw new SharxError(`Unknown host key for ${endpoint(server)}: ${received.fingerprint}. Verify it, then use --accept-new or confirm in a terminal.`, 'HOST_KEY_UNKNOWN', 6);
        await registry.trustHost(endpoint(server), received);
        return true;
      })().then(accepted => { resumeDeadline(); if (!handshakeFailed) done(accepted); },
        error => { verificationError = error; resumeDeadline(); if (!handshakeFailed) done(false); }).catch(() => {});
    },
  };
  if (server.authType === 'agent' && !config.agent) throw new SharxError('SSH_AUTH_SOCK is not set. Start an SSH agent or register a key file.', 'AUTH', 3);
  return new Promise((resolve, reject) => {
    const client = new Client();
    let ready = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const abort = () => { client.destroy(); fail(new SharxError('Connection cancelled.', 'CANCELLED', 130)); };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      handshakeFailed = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      client.destroy();
      reject(verificationError ?? error);
    };
    pauseDeadline = () => { if (timer) clearTimeout(timer); };
    resumeDeadline = () => {
      if (timer) clearTimeout(timer);
      if (!settled) timer = setTimeout(() => fail(new SharxError(`SSH ${endpoint(server)} timed out.`, 'TIMEOUT', 5)), server.timeout * 1000);
    };
    // Retained after ready to prevent unhandled EventEmitter errors.
    client.on('error', error => fail(new SharxError(`SSH ${endpoint(server)}: ${messageOf(error)}`, 'CONNECTION', 5)));
    client.on('close', () => { if (!ready) fail(new SharxError(`SSH ${endpoint(server)} closed before authentication.`, 'CONNECTION', 5)); });
    client.on('keyboard-interactive', (_name, _instructions, _language, prompts, finish) => {
      if (interactive && process.stdin.isTTY) pauseDeadline();
      void (async () => {
        const answers: string[] = [];
        for (const prompt of prompts) {
          if (credentials.password && /password/i.test(prompt.prompt)) answers.push(credentials.password);
          else {
            if (!interactive || !process.stdin.isTTY) throw new SharxError('This server needs interactive authentication.', 'AUTH', 3);
            answers.push(await (prompt.echo ? input({ message: prompt.prompt }) : password({ message: prompt.prompt, mask: true })));
          }
        }
        resumeDeadline();
        if (!handshakeFailed) finish(answers);
      })().catch(error => fail(error));
    });
    client.once('ready', () => {
      ready = true; settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      resolve(client);
    });
    options.signal?.addEventListener('abort', abort, { once: true });
    resumeDeadline();
    try { client.connect(config); } catch (error) { fail(error as Error); }
  });
}

export async function openConnection(registry: Registry, name: string, options: ConnectionOptions = {}): Promise<SSHConnection> {
  const servers = (await registry.read()).servers;
  if (options.profile) servers[name] = options.profile;
  if (!Object.hasOwn(servers, name)) throw new SharxError(`Server '${name}' is not registered.`, 'NOT_FOUND', 4);
  validateGraph(servers);
  const chain: ServerConfig[] = [];
  let cursor: string | undefined = name;
  while (cursor) { chain.unshift(servers[cursor]); cursor = servers[cursor].jump; }
  const clients: SSHClient[] = [];
  try {
    for (let i = 0; i < chain.length; i++) {
      const server = chain[i];
      let sock: Duplex | undefined;
      if (clients.length) sock = await new Promise<ClientChannel>((resolve, reject) => {
        let settled = false;
        const abort = () => finish(new SharxError('Jump connection cancelled.', 'CANCELLED', 130));
        const timer = setTimeout(() => finish(new SharxError('Jump-host forwarding timed out.', 'TIMEOUT', 5)), server.timeout * 1000);
        const finish = (error?: Error | null, channel?: ClientChannel) => {
          if (settled) { channel?.destroy(); return; }
          settled = true; clearTimeout(timer); options.signal?.removeEventListener('abort', abort);
          if (error) reject(error); else resolve(channel!);
        };
        options.signal?.addEventListener('abort', abort, { once: true });
        if (options.signal?.aborted) { abort(); return; }
        clients.at(-1)!.forwardOut('127.0.0.1', 0, server.host, server.port, finish);
      });
      clients.push(await connectOne(registry, server, { ...options, credentials: i === chain.length - 1 ? options.credentials : undefined }, sock));
    }
    return new SSHConnection(clients.at(-1)!, clients, servers[name]);
  } catch (error) {
    clients.forEach(client => client.destroy());
    throw error;
  }
}

export async function testConnection(registry: Registry, name: string, options: ConnectionOptions = {}): Promise<{ latencyMs: number; fingerprint?: string }> {
  const start = performance.now();
  const connection = await openConnection(registry, name, options);
  try { return { latencyMs: Math.round(performance.now() - start), fingerprint: (await registry.knownHost(endpoint(connection.profile)))?.fingerprint }; }
  finally { connection.close(); }
}

export type ExecOptions = { stdin?: Readable; stdout?: Writable; stderr?: Writable; timeout?: number; maxBytes?: number; signal?: AbortSignal };
export type ExecResult = { stdout: string; stderr: string; exitCode: number; signal?: string };
export async function execCommand(connection: SSHConnection, command: string, options: ExecOptions = {}): Promise<ExecResult> {
  if (!command.trim() || command.includes('\x00')) throw new SharxError('A remote command is required.', 'USAGE', 2);
  return new Promise((resolve, reject) => {
    let channel: ClientChannel | undefined;
    let settled = false;
    let exitCode: number | undefined;
    let signal: string | undefined;
    let timer: NodeJS.Timeout | undefined;
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    let length = 0;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      connection.client.off('error', fail);
      connection.client.off('close', transportClosed);
      if (channel) {
        options.stdin?.unpipe(channel);
        if (options.stdin === process.stdin) process.stdin.pause();
        if (options.stdout) channel.unpipe(options.stdout);
        if (options.stderr) channel.stderr.unpipe(options.stderr);
      }
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true; cleanup(); channel?.destroy(); reject(error);
    };
    const abort = () => fail(new SharxError('Remote command cancelled.', 'CANCELLED', 130));
    const transportClosed = () => { if (!settled) fail(new SharxError('SSH transport closed before command completion.', 'CONNECTION', 5)); };
    connection.client.on('error', fail).on('close', transportClosed);
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) return abort();
    if (options.timeout) timer = setTimeout(() => fail(new SharxError('Remote command timed out.', 'TIMEOUT', 5)), options.timeout * 1000);
    connection.client.exec(command, (error, stream) => {
      if (error) return fail(error);
      if (settled) return stream.destroy();
      channel = stream;
      const collect = (target: Buffer[]) => (chunk: Buffer) => {
        length += chunk.length;
        if (length > (options.maxBytes ?? 16 * 1024 * 1024)) fail(new SharxError('Captured output exceeded the limit. Use streaming mode.', 'OUTPUT_LIMIT'));
        else target.push(Buffer.from(chunk));
      };
      if (options.stdout) stream.pipe(options.stdout, { end: false }); else stream.on('data', collect(stdout));
      if (options.stderr) stream.stderr.pipe(options.stderr, { end: false }); else stream.stderr.on('data', collect(stderr));
      stream.on('error', fail);
      stream.on('exit', (code: number | null, receivedSignal?: string) => { exitCode = code ?? 128; signal = receivedSignal; });
      stream.on('close', () => {
        if (settled) return;
        if (exitCode === undefined) return fail(new SharxError('Remote command closed without an exit status.', 'CONNECTION', 5));
        settled = true; cleanup();
        resolve({ stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), exitCode, signal });
      });
      if (options.stdin) options.stdin.pipe(stream); else stream.end();
    });
  });
}

export type TerminalIO = { stdin: NodeJS.ReadStream; stdout: NodeJS.WriteStream; stderr: Writable };
export async function createInteractiveSession(connection: SSHConnection, startup?: string, signal?: AbortSignal,
  terminal: TerminalIO = process): Promise<number> {
  const { stdin, stdout, stderr } = terminal;
  if (!stdin.isTTY || !stdout.isTTY) throw new SharxError('Interactive connect requires a terminal. Use sharx exec for pipes and scripts.', 'USAGE', 2);
  return new Promise((resolve, reject) => {
    const wasRaw = stdin.isRaw;
    let channel: ClientChannel | undefined;
    let settled = false, code = 0;
    const resize = () => channel?.setWindow(stdout.rows || 24, stdout.columns || 80, 0, 0);
    const cleanup = () => {
      stdout.off('resize', resize);
      process.off('SIGTERM', terminate);
      signal?.removeEventListener('abort', abort);
      connection.client.off('error', fail);
      if (channel) { stdin.unpipe(channel); channel.unpipe(stdout); channel.stderr.unpipe(stderr); }
      stdin.setRawMode(Boolean(wasRaw));
      stdin.pause();
    };
    const fail = (error: Error) => { if (!settled) { settled = true; cleanup(); reject(error); } };
    const terminate = () => { code = 143; channel?.close(); };
    const abort = () => { if (!settled) { settled = true; cleanup(); channel?.close(); resolve(130); } };
    connection.client.on('error', fail);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) return abort();
    connection.client.shell({ term: process.env.TERM || 'xterm-256color', rows: stdout.rows || 24, cols: stdout.columns || 80 }, (error, stream) => {
      if (error) return fail(error);
      if (settled) return stream.destroy();
      channel = stream;
      stdin.setRawMode(true);
      stdin.pipe(stream);
      stream.pipe(stdout, { end: false });
      stream.stderr.pipe(stderr, { end: false });
      stdout.on('resize', resize);
      process.on('SIGTERM', terminate);
      stream.on('error', fail);
      stream.on('exit', (status: number | null) => { code = status ?? 128; });
      stream.on('close', () => { if (!settled) { settled = true; cleanup(); resolve(code); } });
      if (startup) stream.write(`${startup}\n`);
    });
  });
}
