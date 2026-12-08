import { confirm, input, password, search, select } from '@inquirer/prompts';
import { Registry } from './config.js';
import { Secrets, parseSecretRef } from './secrets.js';
import { serverSchema, nameSchema, type ServerConfig, type Credentials } from './types.js';
import { fuzzyScore } from './completion.js';
import { expandPath, stdinText } from './utils.js';
import { Output } from './output.js';
import { SharxError } from './errors.js';
import { testConnection, type ConnectionOptions } from './ssh.js';

export type ProfileOptions = {
  host?: string; port?: number; username?: string; auth?: string; key?: string; secret?: string; passphraseSecret?: string;
  tags?: string; jump?: string; description?: string; startup?: string; timeout?: number;
  passwordStdin?: boolean; passphraseStdin?: boolean; savePassword?: boolean; skipTest?: boolean; replace?: boolean;
};
export function requireTerminal(message = 'This command needs a terminal. Supply the required flags for scripted use.'): void {
  if (!process.stdin.isTTY) throw new SharxError(message, 'USAGE', 2);
}
export async function approve(message: string, yes = false, interactive = true): Promise<void> {
  if (yes) return;
  if (!interactive) throw new SharxError('Confirmation is required. Use --yes explicitly in JSON/non-interactive mode.', 'USAGE', 2);
  requireTerminal('Confirmation is required. Use --yes to explicitly approve in scripts.');
  if (!await confirm({ message, default: false })) throw new SharxError('Cancelled.', 'CANCELLED', 130);
}
export async function pickServer(registry: Registry): Promise<string> {
  requireTerminal('Supply a registry name outside an interactive terminal.');
  const data = await registry.read();
  if (!Object.keys(data.servers).length) throw new SharxError('No servers yet. Run sharx add.', 'NOT_FOUND', 4);
  const recent = [...data.history].reverse().map(h => h.name);
  return search<string>({ message: 'Connect to a server (type to search)', pageSize: 12, source: query => {
    return Object.entries(data.servers).map(([name, server]) => ({
      name, server, score: fuzzyScore(query ?? '', [name, server.host, ...server.tags].join(' ')),
    })).filter(v => v.score >= 0).sort((a, b) => b.score - a.score ||
      (recent.includes(a.name) ? recent.indexOf(a.name) : 10000) - (recent.includes(b.name) ? recent.indexOf(b.name) : 10000) ||
      a.name.localeCompare(b.name)).map(({ name, server }) => ({
        value: name, name: `${name}  ·  ${server.username}@${server.host}`, description: [...server.tags, server.description].filter(Boolean).join(' · '),
      }));
  } });
}
function normalizeKey(value: string): string {
  return value.startsWith('~/') || value.startsWith('~\\') ? value : expandPath(value);
}
export async function saveProfile(registry: Registry, output: Output, name: string | undefined, options: ProfileOptions,
  connectionOptions: ConnectionOptions, oldName?: string): Promise<string> {
  const old = oldName ? await registry.get(oldName) : undefined;
  const interactiveEdit = Boolean(old && !Object.entries(options).some(([key, value]) =>
    ['home', 'json', 'quiet', 'yes', 'acceptNew', 'hooks'].includes(key) ? false :
      key === 'savePassword' ? value === false : value !== undefined && value !== false));
  const ask = !output.json && process.stdin.isTTY;
  const field = async (label: string, supplied: string | undefined, fallback?: string): Promise<string> => {
    if (supplied !== undefined) return supplied;
    if (fallback !== undefined && !interactiveEdit) return fallback;
    if (!ask) {
      if (fallback !== undefined) return fallback;
      throw new SharxError(`${label} is required. Supply --host and --username, and a registry name.`, 'USAGE', 2);
    }
    return input({ message: label, default: fallback, validate: v => v.trim().length > 0 || `${label} is required.` });
  };
  name = nameSchema.parse((await field('Registry name', name, oldName)).trim());
  const existing = (await registry.read()).servers;
  if (Object.hasOwn(existing, name) && name !== oldName && !options.replace) throw new SharxError(`'${name}' already exists. Use edit or --replace.`, 'CONFLICT', 2);
  const host = (await field('Host (IP or domain)', options.host, old?.host)).trim();
  const username = (await field('Username', options.username, old?.username)).trim();
  let port = options.port ?? old?.port ?? 22;
  if (ask && (interactiveEdit || !old && options.port === undefined)) {
    port = Number(await input({ message: 'Port', default: String(port),
      validate: v => /^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 65535 || 'Use an integer from 1 to 65535.' }));
  }
  let auth = options.auth ?? (options.key ? 'key' : options.secret || options.passwordStdin ? 'password' : old?.authType);
  if ((!auth || interactiveEdit) && ask) auth = await select({ message: 'Authentication', default: old?.authType ?? 'password', choices: [
    { value: 'password', name: 'Password (encrypted/keychain)' }, { value: 'key', name: 'Private key file' }, { value: 'agent', name: 'SSH agent' },
  ] });
  auth ??= 'agent';
  if (options.key && auth !== 'key' || options.secret && auth !== 'password' || options.passphraseSecret && auth !== 'key') throw new SharxError('Authentication flags conflict. Use --key/--passphrase-secret with key auth, and --secret with password auth.', 'USAGE', 2);
  let keyPath = auth === 'key' ? options.key ?? (old?.authType === 'key' ? old.keyPath : undefined) : undefined;
  if (auth === 'key' && (interactiveEdit || !keyPath)) keyPath = await field('Private key path', options.key, keyPath ?? '~/.ssh/id_ed25519');
  let secret = auth === 'password' ? options.secret ? parseSecretRef(options.secret) : old?.authType === 'password' ? old.secret : undefined : undefined;
  let passphraseSecret = auth === 'key' ? options.passphraseSecret ? parseSecretRef(options.passphraseSecret) : old?.authType === 'key' && old.keyPath === keyPath ? old.passphraseSecret : undefined : undefined;
  const credentials: Credentials = {};
  if (options.passwordStdin && options.passphraseStdin) throw new SharxError('Only one credential can be read from stdin at a time.', 'USAGE', 2);
  if (options.passwordStdin) {
    if (auth !== 'password' || options.secret) throw new SharxError('--password-stdin needs password auth and no --secret.', 'USAGE', 2);
    credentials.password = await stdinText(); secret = undefined;
    if (!credentials.password) throw new SharxError('Empty password from stdin.', 'USAGE', 2);
  }
  if (options.passphraseStdin) {
    if (auth !== 'key' || options.passphraseSecret) throw new SharxError('--passphrase-stdin needs key auth and no --passphrase-secret.', 'USAGE', 2);
    credentials.passphrase = await stdinText(); passphraseSecret = undefined;
  }
  if (ask && auth === 'password' && !options.secret && !options.passwordStdin && (interactiveEdit || !secret)) {
    credentials.password = await password({ message: secret ? 'New password (empty to keep current)' : 'SSH password', mask: true,
      validate: v => Boolean(secret) || v.length > 0 || 'Password is required.' });
    if (!credentials.password) delete credentials.password; else secret = undefined;
  }
  if (ask && auth === 'key' && !options.passphraseSecret && !options.passphraseStdin && !passphraseSecret && (interactiveEdit || !old)) {
    const value = await password({ message: 'Key passphrase (empty for none)', mask: true });
    if (value) credentials.passphrase = value;
  }
  let tags = options.tags !== undefined ? options.tags.split(',').map(v => v.trim()).filter(Boolean) : old?.tags ?? [];
  if (ask && (interactiveEdit || !old && options.tags === undefined)) tags = (await input({ message: 'Tags (comma-separated, optional)', default: tags.join(',') })).split(',').map(v => v.trim()).filter(Boolean);
  const server = serverSchema.parse({
    host, username, port, authType: auth, keyPath: keyPath ? normalizeKey(keyPath) : undefined, secret, passphraseSecret,
    tags: [...new Set(tags)], jump: options.jump === 'none' ? undefined : options.jump ?? old?.jump,
    description: options.description ?? old?.description ?? '', startup: options.startup === 'none' ? undefined : options.startup ?? old?.startup,
    hooks: old?.hooks ?? {}, timeout: options.timeout ?? old?.timeout ?? 15,
  });
  if (!options.skipTest) {
    output.info(`Testing ${username}@${host}:${port}…`);
    await testConnection(registry, name, { ...connectionOptions, interactive: ask, profile: server, credentials });
  }
  if (credentials.password && options.savePassword !== false) server.secret = await registry.storeSecret(credentials.password);
  if (credentials.passphrase && options.savePassword !== false) server.passphraseSecret = await registry.storeSecret(credentials.passphrase);
  await registry.put(name, server, { oldName, replace: options.replace });
  output.success(`Saved '${name}'. Connect with: sharx connect ${name}`, { name, saved: true, tested: !options.skipTest });
  return name;
}
