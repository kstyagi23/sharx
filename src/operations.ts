import { Registry } from './config.js';
import { Hooks } from './hooks.js';
import { Output } from './output.js';
import { openConnection, type SSHConnection, type ConnectionOptions } from './ssh.js';
import { messageOf } from './errors.js';

export async function withConnection<T>(registry: Registry, output: Output, name: string, operation: string,
  options: ConnectionOptions & { noHooks?: boolean }, action: (connection: SSHConnection, signal: AbortSignal) => Promise<T>): Promise<T> {
  const profile = await registry.get(name), hooks = new Hooks(registry, options.noHooks);
  const startedAt = new Date().toISOString(), started = performance.now();
  let connection: SSHConnection | undefined, success = false, exitCode: number | undefined;
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
  try {
    await hooks.emit('pre-connect', name, profile, operation);
    connection = await openConnection(registry, name, { ...options, signal: options.signal ?? controller.signal });
    await hooks.emit('post-connect', name, profile, operation);
    const value = await action(connection, options.signal ?? controller.signal);
    exitCode = typeof value === 'number' ? value : (value as { exitCode?: number } | undefined)?.exitCode;
    success = exitCode === undefined || exitCode === 0;
    if (!success) {
      try { await hooks.emit('on-error', name, profile, operation, `Remote operation exited with status ${exitCode}.`); }
      catch { output.info('An on-error hook failed. The remote exit status is preserved.'); }
    }
    return value;
  } catch (error) {
    try { await hooks.emit('on-error', name, profile, operation, messageOf(error)); }
    catch { output.info('An on-error hook failed. The original connection error is preserved.'); }
    throw error;
  } finally {
    process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt);
    connection?.close();
    if (connection) {
      try { await hooks.emit('post-disconnect', name, profile, operation); }
      catch { output.info('A post-disconnect hook failed.'); }
    }
    try { await registry.record({ name, operation, startedAt, durationMs: Math.round(performance.now() - started), success, exitCode }); }
    catch { output.info('Could not save connection history.'); }
  }
}
