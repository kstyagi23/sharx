import net, { type Server, type Socket } from 'node:net';
import type { ClientChannel, TcpConnectionDetails } from 'ssh2';
import { SSHConnection } from './ssh.js';
import { SharxError } from './errors.js';

export type Forward = { bind: string; port: number; host: string; targetPort: number };
export type DynamicForward = { bind: string; port: number };
function pieces(value: string): string[] {
  const parts: string[] = [];
  let current = '', bracket = false;
  for (const char of value) {
    if (char === '[') { if (bracket) throw new SharxError('Invalid IPv6 address.', 'USAGE', 2); bracket = true; }
    else if (char === ']') { if (!bracket) throw new SharxError('Invalid IPv6 address.', 'USAGE', 2); bracket = false; }
    else if (char === ':' && !bracket) { parts.push(current); current = ''; }
    else current += char;
  }
  if (bracket) throw new SharxError('Unclosed IPv6 address.', 'USAGE', 2);
  parts.push(current);
  return parts;
}
function port(value: string, listen = false): number {
  if (!/^\d+$/.test(value) || Number(value) < (listen ? 0 : 1) || Number(value) > 65535) throw new SharxError('Invalid forwarding port.', 'USAGE', 2);
  return Number(value);
}
function address(value: string): string {
  if (!value || /[\s\x00-\x1f]/.test(value)) throw new SharxError('Invalid forwarding address.', 'USAGE', 2);
  return value === '*' ? '0.0.0.0' : value;
}
export function parseForward(value: string): Forward {
  const fields = pieces(value);
  if (fields.length === 3) fields.unshift('127.0.0.1');
  if (fields.length !== 4) throw new SharxError('Use [bind:]port:host:port (bracket IPv6 addresses).', 'USAGE', 2);
  return { bind: address(fields[0]), port: port(fields[1], true), host: address(fields[2]), targetPort: port(fields[3]) };
}
export function parseDynamic(value: string): DynamicForward {
  const fields = pieces(value);
  if (fields.length === 1) fields.unshift('127.0.0.1');
  if (fields.length !== 2) throw new SharxError('Use [bind:]port for SOCKS forwarding.', 'USAGE', 2);
  return { bind: address(fields[0]), port: port(fields[1], true) };
}
export function requireSafeBind(bind: string, allowRemote = false): void {
  if (!allowRemote && !['127.0.0.1', '::1', 'localhost'].includes(bind)) throw new SharxError('Non-loopback forwarding exposes the tunnel to other devices. Use --allow-remote to acknowledge this.', 'USAGE', 2);
}
export type TunnelInfo = { type: 'local' | 'remote' | 'dynamic'; bind: string; port: number; destination?: string };
export class TunnelManager {
  readonly info: TunnelInfo[] = [];
  private servers: Server[] = [];
  private sockets = new Set<Socket | ClientChannel>();
  private remote: Array<{ bind: string; port: number; host: string; targetPort: number }> = [];
  private closed = false;
  constructor(readonly connection: SSHConnection) {
    connection.client.on('tcp connection', this.incoming);
  }
  private track<T extends Socket | ClientChannel>(socket: T): T {
    this.sockets.add(socket);
    socket.once('close', () => this.sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    return socket;
  }
  private bridge(socket: Socket, channel: ClientChannel): void {
    this.track(channel);
    socket.pipe(channel).pipe(socket);
    socket.once('close', () => channel.destroy());
    channel.once('close', () => socket.destroy());
  }
  private incoming = (details: TcpConnectionDetails, accept: () => ClientChannel, reject: () => void): void => {
    const forward = this.remote.find(f => f.port === details.destPort && f.bind === details.destIP);
    if (!forward || this.closed) return reject();
    const socket = this.track(net.connect({ host: forward.host, port: forward.targetPort }));
    let accepted = false;
    socket.setTimeout(10_000, () => socket.destroy());
    socket.once('connect', () => {
      if (this.closed) return socket.destroy();
      accepted = true; socket.setTimeout(0);
      this.bridge(socket, accept());
    });
    socket.once('error', () => { if (!accepted) reject(); });
  };
  private async listen(bind: string, port: number, handler: (socket: Socket) => void): Promise<number> {
    const server = net.createServer(socket => {
      this.track(socket);
      if (this.closed) return socket.destroy();
      handler(socket);
    });
    this.servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, bind, () => { server.off('error', reject); server.on('error', error => this.connection.client.emit('error', error)); resolve(); });
    });
    return (server.address() as net.AddressInfo).port;
  }
  async local(forward: Forward): Promise<void> {
    const actual = await this.listen(forward.bind, forward.port, socket => {
      socket.pause();
      this.connection.client.forwardOut(socket.remoteAddress || '127.0.0.1', socket.remotePort || 0, forward.host, forward.targetPort, (error, channel) => {
        if (error || this.closed || socket.destroyed) { socket.destroy(); channel?.destroy(); return; }
        this.bridge(socket, channel); socket.resume();
      });
    });
    this.info.push({ type: 'local', bind: forward.bind, port: actual, destination: `${forward.host}:${forward.targetPort}` });
  }
  async remoteForward(forward: Forward): Promise<void> {
    const actual = await new Promise<number>((resolve, reject) => this.connection.client.forwardIn(forward.bind, forward.port, (error, value) => error ? reject(error) : resolve(value)));
    this.remote.push({ ...forward, port: actual });
    this.info.push({ type: 'remote', bind: forward.bind, port: actual, destination: `${forward.host}:${forward.targetPort}` });
  }
  async dynamic(forward: DynamicForward): Promise<void> {
    const actual = await this.listen(forward.bind, forward.port, socket => {
      let buffer = Buffer.alloc(0), state = 'greeting';
      socket.setTimeout(10_000, () => socket.destroy());
      const receive = (data: Buffer) => {
        buffer = Buffer.concat([buffer, data]);
        if (buffer.length > 65536) return socket.destroy();
        if (state === 'greeting') {
          if (buffer.length < 2) return;
          if (buffer[0] !== 5 || buffer[1] < 1) return socket.destroy();
          if (buffer.length < 2 + buffer[1]) return;
          if (!buffer.subarray(2, 2 + buffer[1]).includes(0)) { socket.end(Buffer.from([5, 255])); return; }
          buffer = buffer.subarray(2 + buffer[1]);
          socket.write(Buffer.from([5, 0])); state = 'request';
        }
        if (state !== 'request' || buffer.length < 4) return;
        if (buffer[0] !== 5 || buffer[1] !== 1 || buffer[2] !== 0) { socket.end(Buffer.from([5, 7, 0, 1, 0, 0, 0, 0, 0, 0])); return; }
        let host: string, offset: number;
        if (buffer[3] === 1) {
          if (buffer.length < 10) return;
          host = [...buffer.subarray(4, 8)].join('.'); offset = 8;
        } else if (buffer[3] === 3) {
          if (buffer.length < 5 || buffer.length < 7 + buffer[4]) return;
          host = buffer.subarray(5, 5 + buffer[4]).toString('utf8'); offset = 5 + buffer[4];
          if (!host || /[\s\x00-\x1f]/.test(host)) return socket.destroy();
        } else if (buffer[3] === 4) {
          if (buffer.length < 22) return;
          host = Array.from({ length: 8 }, (_, i) => buffer.readUInt16BE(4 + i * 2).toString(16)).join(':'); offset = 20;
        } else { socket.end(Buffer.from([5, 8, 0, 1, 0, 0, 0, 0, 0, 0])); return; }
        const targetPort = buffer.readUInt16BE(offset);
        if (!targetPort) return socket.destroy();
        const extra = buffer.subarray(offset + 2);
        state = 'connecting'; socket.pause(); socket.off('data', receive);
        this.connection.client.forwardOut('127.0.0.1', 0, host, targetPort, (error, channel) => {
          if (error || this.closed || socket.destroyed) { channel?.destroy(); socket.end(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0])); return; }
          socket.setTimeout(0);
          socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          if (extra.length) channel.write(extra);
          this.bridge(socket, channel); socket.resume();
        });
      };
      socket.on('data', receive);
    });
    this.info.push({ type: 'dynamic', bind: forward.bind, port: actual });
  }
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.connection.client.off('tcp connection', this.incoming);
    this.sockets.forEach(socket => socket.destroy());
    await Promise.all(this.servers.map(server => new Promise<void>(resolve => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
    })));
    await Promise.all(this.remote.map(f => new Promise<void>(resolve => {
      if (!this.connection.client) return resolve();
      try { this.connection.client.unforwardIn(f.bind, f.port, () => resolve()); } catch { resolve(); }
    })));
  }
  async wait(signal?: AbortSignal): Promise<number> {
    return new Promise((resolve, reject) => {
      let finished = false;
      const cleanup = () => {
        process.off('SIGINT', stop); process.off('SIGTERM', terminate);
        this.connection.client.off('error', failed).off('close', closed);
        signal?.removeEventListener('abort', stop);
      };
      const finish = (code: number, error?: Error) => {
        if (finished) return;
        finished = true;
        cleanup();
        void this.close().then(() => error ? reject(error) : resolve(code), reject);
      };
      const stop = () => finish(130);
      const terminate = () => finish(143);
      const closed = () => finish(0);
      const failed = (error: Error) => finish(5, error);
      process.once('SIGINT', stop); process.once('SIGTERM', terminate);
      this.connection.client.once('error', failed).once('close', closed);
      signal?.addEventListener('abort', stop, { once: true });
      if (signal?.aborted) stop();
    });
  }
}
