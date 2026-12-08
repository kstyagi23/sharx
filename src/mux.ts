import path from 'node:path';
import os from 'node:os';
import { promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import { Registry } from './config.js';
import { exportSSHConfig } from './ssh-config.js';
import { atomicWrite, inherit, run } from './utils.js';
import { SharxError } from './errors.js';
import type { ServerConfig } from './types.js';
import { endpoint, testConnection, type ConnectionOptions } from './ssh.js';
import { Hooks } from './hooks.js';
import { Output } from './output.js';
import { messageOf } from './errors.js';

export function requireMuxSupport(): void {
  if (process.platform === 'win32') throw new SharxError('OpenSSH ControlMaster is not supported by Windows OpenSSH. Normal Sharx connections and tunnels still work; use mux on Linux/macOS.', 'UNSUPPORTED', 7);
}
async function prepare(registry: Registry, name: string): Promise<{ config: string; socket: string }> {
  requireMuxSupport();
  const data = await registry.read();
  await registry.get(name);
  let cursor: string | undefined = name;
  const chain = [];
  while (cursor) {
    const server: ServerConfig = data.servers[cursor];
    if (server.authType === 'password') throw new SharxError('Native mux uses key/agent authentication only. Load encrypted keys into ssh-agent first.', 'AUTH', 3);
    chain.push(server);
    cursor = server.jump;
  }
  const hash = createHash('sha256').update(registry.home + JSON.stringify(chain) +
    JSON.stringify(chain.map(server => data.knownHosts[endpoint(server)]?.fingerprint))).digest('hex').slice(0, 24);
  let control = path.join(registry.home, 'control');
  if (Buffer.byteLength(path.join(control, hash)) > 95) control = path.join(os.tmpdir(), `sharx-${createHash('sha256').update(os.homedir() + registry.home).digest('hex').slice(0, 16)}`);
  await fs.mkdir(control, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(control);
  if (stat.isSymbolicLink() || !stat.isDirectory() || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) throw new SharxError('Unsafe mux control directory.', 'CONFIG', 8);
  await fs.chmod(control, 0o700);
  const knownHosts = path.join(registry.home, 'openssh_known_hosts');
  const entries = Object.entries(data.knownHosts).map(([address, key]) => {
    const match = /^\[(.*)\]:(\d+)$/.exec(address);
    if (!match) throw new SharxError('Invalid known-host entry.', 'CONFIG', 8);
    const host = match[2] === '22' ? match[1] : address;
    return `${host} ${key.type} ${key.key}`;
  });
  await atomicWrite(knownHosts, entries.join('\n') + '\n');
  const config = path.join(registry.home, 'openssh_config');
  await atomicWrite(config, exportSSHConfig(data.servers, knownHosts) +
    '\nHost *\n  BatchMode yes\n  ForwardAgent no\n  UpdateHostKeys no\n  GlobalKnownHostsFile none\n');
  return { config, socket: path.join(control, hash) };
}
export async function mux(registry: Registry, name: string, action: 'start' | 'status' | 'stop'): Promise<{ running: boolean; socket: string }> {
  const { config, socket } = await prepare(registry, name);
  const base = ['-F', config, '-S', socket];
  if (action === 'start') {
    try { await run('ssh', [...base, '-O', 'check', '--', name]); return { running: true, socket }; }
    catch (error) { if ((error as Error).message.includes('Cannot run')) throw error; }
    await run('ssh', [...base, '-M', '-N', '-f', '-o', 'ControlPersist=600', '--', name]);
    return { running: true, socket };
  }
  if (action === 'stop') { await run('ssh', [...base, '-O', 'exit', '--', name]); return { running: false, socket }; }
  try { await run('ssh', [...base, '-O', 'check', '--', name]); return { running: true, socket }; }
  catch (error) {
    if ((error as SharxError).code === 'DEPENDENCY' && !(error as Error).message.includes('Cannot run')) return { running: false, socket };
    throw error;
  }
}
export async function muxConnect(registry: Registry, name: string, startup?: string): Promise<number> {
  const { config, socket } = await prepare(registry, name);
  if (!process.stdin.isTTY) throw new SharxError('Mux connect requires a terminal.', 'USAGE', 2);
  return inherit('ssh', ['-F', config, '-S', socket, '-o', 'ControlMaster=auto', '-o', 'ControlPersist=600',
    ...(startup ? ['-tt'] : []), '--', name, ...(startup ? [startup] : [])]);
}

export async function persistentConnect(registry: Registry, output: Output, name: string,
  options: ConnectionOptions & { noHooks?: boolean }, startup?: string): Promise<number> {
  const profile = await registry.get(name);
  const hooks = new Hooks(registry, options.noHooks), started = performance.now(), startedAt = new Date().toISOString();
  let connected = false, code: number | undefined;
  try {
    // Fail early on unsupported platforms/authentication before prompting.
    await prepare(registry, name);
    await hooks.emit('pre-connect', name, profile, 'connect');
    const data = await registry.read();
    let cursor: string | undefined = name, needsTrust = false;
    while (cursor) {
      const server: ServerConfig = data.servers[cursor];
      needsTrust ||= !data.knownHosts[endpoint(server)];
      cursor = server.jump;
    }
    if (needsTrust) await testConnection(registry, name, options);
    await mux(registry, name, 'start');
    connected = true;
    await hooks.emit('post-connect', name, profile, 'connect');
    code = await muxConnect(registry, name, startup ?? profile.startup);
    return code;
  } catch (error) {
    try { await hooks.emit('on-error', name, profile, 'connect', messageOf(error)); } catch {}
    throw error;
  } finally {
    if (connected) {
      try { await hooks.emit('post-disconnect', name, profile, 'connect'); }
      catch { output.info('A post-disconnect hook failed.'); }
    }
    await registry.record({ name, operation: 'connect-mux', startedAt, durationMs: Math.round(performance.now() - started),
      success: code === 0, exitCode: code }).catch(() => output.info('Could not save connection history.'));
  }
}
