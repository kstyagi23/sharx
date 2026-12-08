import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Registry } from './config.js';
import { hookEvents, publicServer, type HookEvent, type ServerConfig } from './types.js';
import { run } from './utils.js';
import { SharxError } from './errors.js';

export type HookContext = { event: HookEvent; name: string; operation: string; server: Record<string, unknown>; error?: string };
export type SharxPlugin = { hooks?: Partial<Record<HookEvent, (context: HookContext) => void | Promise<void>>> };
export class Hooks {
  constructor(private readonly registry: Registry, private readonly disabled = false) {}
  async emit(event: HookEvent, name: string, server: ServerConfig, operation: string, error?: string): Promise<void> {
    if (this.disabled) return;
    const data = await this.registry.read();
    const context: HookContext = { event, name, operation, server: publicServer(server), error };
    for (const command of [data.hooks[event], server.hooks[event]]) {
      if (!command) continue;
      // Hooks are explicit, trusted local shell commands; never loaded from team files.
      const env = { ...process.env, SHARX_SERVER: name, SHARX_HOST: server.host, SHARX_USER: server.username,
        SHARX_EVENT: event, SHARX_OPERATION: operation };
      await run(process.platform === 'win32' ? 'cmd.exe' : '/bin/sh',
        process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command], { env, timeout: 30_000 });
    }
    for (const item of data.plugins) {
      const file = path.join(this.registry.home, 'plugins', item.file);
      if (path.dirname(file) !== path.join(this.registry.home, 'plugins')) throw new SharxError('Invalid plugin path.', 'PLUGIN', 8);
      const actual = createHash('sha256').update(await fs.readFile(file)).digest('hex');
      if (actual !== item.sha256) throw new SharxError(`Plugin '${item.id}' changed since approval. Remove and re-add it before execution.`, 'PLUGIN_CHANGED', 8);
      const module = await import(`${pathToFileURL(file).href}?sha256=${actual}`);
      const plugin: SharxPlugin = module.default ?? module;
      if (plugin.hooks && Object.keys(plugin.hooks).some(key => !(hookEvents as readonly string[]).includes(key))) throw new SharxError(`Plugin '${item.id}' has unknown hooks.`, 'PLUGIN', 8);
      const handler = plugin.hooks?.[event];
      if (handler !== undefined && typeof handler !== 'function') throw new SharxError(`Plugin '${item.id}' exports an invalid hook.`, 'PLUGIN', 8);
      if (handler) {
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([Promise.resolve(handler(context)), new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new SharxError(`Plugin '${item.id}' timed out.`, 'PLUGIN', 8)), 30_000);
          })]);
        } finally { if (timer) clearTimeout(timer); }
      }
    }
  }
}
