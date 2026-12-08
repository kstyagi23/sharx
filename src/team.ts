import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { Registry } from './config.js';
import { serverSchema, nameSchema, validateGraph, type ServerConfig } from './types.js';
import { atomicWrite, run } from './utils.js';
import { SharxError } from './errors.js';

export const teamSchema = z.object({ $schema: z.string().optional(), version: z.literal(1), servers: z.record(nameSchema, serverSchema) }).strict();
export type TeamData = z.infer<typeof teamSchema>;
export function exportTeam(servers: Record<string, ServerConfig>): TeamData {
  const result: Record<string, ServerConfig> = {};
  for (const [name, server] of Object.entries(servers)) {
    const { hooks, startup, ...safe } = server;
    result[name] = { ...safe, hooks: {} };
    if (safe.secret?.provider === 'local') delete result[name].secret;
    if (safe.passphraseSecret?.provider === 'local') delete result[name].passphraseSecret;
  }
  return { version: 1, servers: result };
}
export function parseTeam(value: unknown): TeamData {
  const data = teamSchema.parse(value);
  for (const [name, server] of Object.entries(data.servers)) {
    if (server.startup || Object.values(server.hooks).some(Boolean)) throw new SharxError(`Team profile '${name}' contains executable hooks/startup commands. Import refused.`, 'UNTRUSTED_CONFIG', 8);
    if (server.secret?.provider === 'local' || server.passphraseSecret?.provider === 'local') throw new SharxError(`Team profile '${name}' references machine-local credentials.`, 'UNTRUSTED_CONFIG', 8);
  }
  validateGraph(data.servers);
  return data;
}
export async function teamExport(registry: Registry, file: string): Promise<void> {
  await atomicWrite(file, JSON.stringify(exportTeam((await registry.read()).servers), null, 2) + '\n');
}
export async function teamImport(registry: Registry, file: string, replace = false): Promise<string[]> {
  const stat = await fs.stat(file);
  if (stat.size > 1024 * 1024) throw new SharxError('Team file exceeds 1 MiB.', 'CONFIG', 8);
  const data = parseTeam(JSON.parse(await fs.readFile(file, 'utf8')));
  const imported: string[] = [];
  await registry.transaction(local => {
    for (const [name, server] of Object.entries(data.servers)) {
      if (Object.hasOwn(local.servers, name) && !replace) throw new SharxError(`Profile '${name}' already exists. Use --replace explicitly.`, 'CONFLICT', 2);
      // Preserve local credential bindings when applying a safe team update.
      const old = local.servers[name];
      local.servers[name] = { ...server,
        secret: server.secret ?? (server.authType === 'password' && old?.authType === 'password' ? old.secret : undefined),
        passphraseSecret: server.passphraseSecret ?? (server.authType === 'key' && old?.keyPath === server.keyPath ? old.passphraseSecret : undefined) };
      imported.push(name);
    }
  });
  return imported;
}
const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
export async function teamInit(registry: Registry, directory: string, remote?: string): Promise<void> {
  if ((await fs.readdir(directory).catch(() => [])).length) throw new SharxError('Team init requires a new or empty directory. Existing files will not be overwritten.', 'CONFLICT', 2);
  if (remote && (remote.startsWith('-') || /[\r\n]/.test(remote))) throw new SharxError('Invalid git remote.', 'USAGE', 2);
  await fs.mkdir(directory, { recursive: true });
  await run('git', ['init', '--initial-branch=main', directory], { env: gitEnv });
  if (remote) {
    if (remote.startsWith('-') || /[\r\n]/.test(remote)) throw new SharxError('Invalid git remote.', 'USAGE', 2);
    await run('git', ['remote', 'add', 'origin', remote], { cwd: directory, env: gitEnv });
  }
  await teamExport(registry, path.join(directory, 'sharx.json'));
}
export async function teamSync(registry: Registry, directory: string, options: { pull?: boolean; push?: boolean; replace?: boolean }): Promise<string[]> {
  if (!options.pull && !options.push) throw new SharxError('Choose --pull and/or --push. Sharx never pushes implicitly.', 'USAGE', 2);
  const top = (await run('git', ['rev-parse', '--show-toplevel'], { cwd: directory, env: gitEnv })).trim();
  if (path.resolve(top).toLowerCase() !== path.resolve(directory).toLowerCase()) throw new SharxError('Pass the root of the team repository, not a subdirectory.', 'USAGE', 2);
  const file = path.join(directory, 'sharx.json');
  let imported: string[] = [];
  if (options.pull) {
    await run('git', ['pull', '--ff-only'], { cwd: directory, env: gitEnv });
    imported = await teamImport(registry, file, options.replace);
  }
  if (options.push) {
    const staged = (await run('git', ['diff', '--cached', '--name-only'], { cwd: directory, env: gitEnv })).trim().split(/\r?\n/).filter(Boolean);
    if (staged.some(name => name !== 'sharx.json')) throw new SharxError('Other files are staged. Commit them separately before team sync --push.', 'GIT_INDEX_DIRTY', 8);
    await teamExport(registry, file);
    await run('git', ['add', '--', 'sharx.json'], { cwd: directory, env: gitEnv });
    const diff = (await run('git', ['diff', '--cached', '--name-only'], { cwd: directory, env: gitEnv })).trim();
    if (diff) await run('git', ['commit', '-m', 'Update Sharx team registry'], { cwd: directory, env: gitEnv });
    let upstream = false;
    try { await run('git', ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { cwd: directory, env: gitEnv }); upstream = true; } catch {}
    await run('git', upstream ? ['push'] : ['push', '--set-upstream', 'origin', 'HEAD'], { cwd: directory, env: gitEnv });
  }
  return imported;
}
