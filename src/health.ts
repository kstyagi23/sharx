import { Registry } from './config.js';
import { testConnection, type ConnectionOptions } from './ssh.js';
import { mapLimit } from './utils.js';
import { messageOf, SharxError } from './errors.js';

export type HealthResult = { name: string; ok: boolean; latencyMs: number; checkedAt: string; fingerprint?: string; error?: { code: string; message: string } };
export async function checkServers(registry: Registry, options: ConnectionOptions & { tag?: string; name?: string; concurrency?: number } = {}): Promise<HealthResult[]> {
  const entries = Object.entries((await registry.read()).servers).filter(([name, server]) =>
    (!options.name || name === options.name) && (!options.tag || server.tags.includes(options.tag)));
  if (options.name && !entries.length) await registry.get(options.name);
  return mapLimit(entries, options.concurrency ?? 5, async ([name]) => {
    const start = performance.now(), checkedAt = new Date().toISOString();
    try { return { name, ok: true, checkedAt, ...await testConnection(registry, name, { ...options, interactive: false }) }; }
    catch (error) { return { name, ok: false, checkedAt, latencyMs: Math.round(performance.now() - start), error: {
      code: (error as SharxError).code ?? 'CONNECTION', message: messageOf(error),
    } }; }
  });
}
