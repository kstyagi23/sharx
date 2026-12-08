import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { password as promptPassword } from '@inquirer/prompts';
import { z } from 'zod';
import { encrypt, decrypt, deriveKey } from './crypto.js';
import { OSKeychain, type Keychain } from './keychain.js';
import { atomicWrite, readOptional } from './utils.js';
import { SharxError, messageOf } from './errors.js';
import { emptyRegistry, registrySchema, serverSchema, nameSchema, validateGraph,
  type RegistryData, type ServerConfig, type SecretRef, type KnownHost, type HistoryEntry } from './types.js';

export type { ServerConfig } from './types.js';
const keyMetadataSchema = z.discriminatedUnion('backend', [
  z.object({ version: z.literal(1), backend: z.literal('keychain'), account: z.string().regex(/^[a-f0-9]{24}\.master$/) }).strict(),
  z.object({ version: z.literal(1), backend: z.literal('password'), salt: z.string() }).strict(),
]);
type KeyMetadata = z.infer<typeof keyMetadataSchema>;
export type RegistryOptions = {
  home?: string; keychain?: Keychain; backend?: 'auto' | 'keychain' | 'password';
  masterPassword?: string; prompt?: (creating: boolean) => Promise<string>;
  interactive?: boolean;
};
const queues = new Map<string, Promise<unknown>>();

export class Registry {
  readonly home: string;
  readonly file: string;
  readonly keychain: Keychain;
  private keyCache?: Buffer;
  private metadata?: KeyMetadata;
  private readonly options: RegistryOptions;
  constructor(options: RegistryOptions = {}) {
    this.options = options;
    this.home = path.resolve(options.home ?? process.env.SHARX_HOME ?? path.join(os.homedir(), '.sharx'));
    this.file = path.join(this.home, 'servers.json');
    this.keychain = options.keychain ?? new OSKeychain();
  }
  private account(suffix: string): string {
    if (this.metadata?.backend === 'keychain') return this.metadata.account.replace(/\.master$/, `.${suffix}`);
    return `${createHash('sha256').update(this.home).digest('hex').slice(0, 24)}.${suffix}`;
  }
  private async masterPassword(creating: boolean): Promise<string> {
    const supplied = this.options.masterPassword ?? process.env.SHARX_MASTER_PASSWORD;
    if (supplied) return supplied;
    if (this.options.interactive === false) throw new SharxError('The vault needs SHARX_MASTER_PASSWORD or an unlocked OS keychain in non-interactive/JSON mode.', 'VAULT_LOCKED', 3);
    if (this.options.prompt) return this.options.prompt(creating);
    if (!process.stdin.isTTY) throw new SharxError('No OS keychain is available. Set SHARX_MASTER_PASSWORD for non-interactive use, or initialize Sharx in a terminal.', 'VAULT_LOCKED', 3);
    const value = await promptPassword({ message: creating ? 'Create a Sharx master password (12+ characters)' : 'Sharx master password', mask: true,
      validate: v => !creating || v.length >= 12 || 'Use at least 12 characters.' });
    if (creating) {
      const repeat = await promptPassword({ message: 'Confirm master password', mask: true });
      if (repeat !== value) throw new SharxError('Master passwords did not match.', 'VAULT_LOCKED', 3);
    }
    return value;
  }
  private async key(create = false): Promise<Buffer> {
    if (this.keyCache) return this.keyCache;
    const raw = await readOptional(path.join(this.home, 'key.json'));
    if (raw) {
      this.metadata = keyMetadataSchema.parse(JSON.parse(raw));
      if (this.metadata.backend === 'keychain') {
        const value = await this.keychain.get(this.metadata.account);
        if (!value) throw new SharxError('The registry master key is missing from the OS keychain. Restore it; Sharx will not generate a replacement.', 'VAULT_LOCKED', 3);
        this.keyCache = Buffer.from(value, 'base64');
        if (this.keyCache.length !== 32) throw new SharxError('Invalid registry master key.', 'VAULT_LOCKED', 3);
      } else {
        const salt = Buffer.from(this.metadata.salt, 'base64');
        if (salt.length !== 16) throw new SharxError('Invalid vault salt.', 'CONFIG', 8);
        this.keyCache = await deriveKey(await this.masterPassword(false), salt);
      }
      return this.keyCache;
    }
    if (!create) throw new SharxError('Registry master-key metadata is missing. Restore key.json from your backup.', 'VAULT_LOCKED', 3);
    const backend = this.options.backend ?? process.env.SHARX_KEYSTORE ?? 'auto';
    if (!['auto', 'keychain', 'password'].includes(backend)) throw new SharxError('SHARX_KEYSTORE must be auto, keychain or password.', 'CONFIG', 8);
    if (backend !== 'password' && !(backend === 'auto' && (this.options.masterPassword || process.env.SHARX_MASTER_PASSWORD))) {
      const key = randomBytes(32);
      const account = this.account('master');
      try {
        // Do not overwrite an orphaned key left by an interrupted initialization.
        const prior = await this.keychain.get(account);
        const value = prior ?? key.toString('base64');
        if (!prior) await this.keychain.set(account, value);
        if (await this.keychain.get(account) !== value) throw new Error('Keychain verification failed.');
        const decoded = Buffer.from(value, 'base64');
        if (decoded.length !== 32) throw new Error('Invalid keychain key.');
        this.metadata = { version: 1, backend: 'keychain', account };
        await atomicWrite(path.join(this.home, 'key.json'), JSON.stringify(this.metadata, null, 2));
        this.keyCache = decoded;
        return decoded;
      } catch {
        if (backend === 'keychain') throw new SharxError('OS keychain unavailable. Unlock it, or explicitly select SHARX_KEYSTORE=password for a new vault.', 'KEYCHAIN', 3);
      }
    }
    const value = await this.masterPassword(true);
    if (value.length < 12) throw new SharxError('The master password must have at least 12 characters.', 'VAULT_LOCKED', 3);
    const salt = randomBytes(16);
    const key = await deriveKey(value, salt);
    this.metadata = { version: 1, backend: 'password', salt: salt.toString('base64') };
    await atomicWrite(path.join(this.home, 'key.json'), JSON.stringify(this.metadata, null, 2));
    this.keyCache = key;
    return key;
  }
  async status(): Promise<{ home: string; initialized: boolean; backend: string; encrypted: boolean }> {
    const meta = await readOptional(path.join(this.home, 'key.json'));
    const raw = await readOptional(this.file);
    return { home: this.home, initialized: Boolean(meta), backend: meta ? keyMetadataSchema.parse(JSON.parse(meta)).backend : 'uninitialized',
      encrypted: raw ? JSON.parse(raw).format === 'sharx-encrypted-v2' : false };
  }
  private legacy(raw: string): RegistryData {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SharxError('Invalid legacy registry.', 'CONFIG', 8);
    const data = emptyRegistry();
    for (const [name, entry] of Object.entries(value)) {
      nameSchema.parse(name);
      const old = z.object({ host: z.string(), port: z.union([z.string(), z.number()]).default('22'),
        username: z.string(), authType: z.enum(['password', 'key']), password: z.string().optional(), keyPath: z.string().optional() }).strict().parse(entry);
      let secret: SecretRef | undefined;
      if (old.password) {
        const id = randomUUID(); data.secrets[id] = { storage: 'vault', value: old.password };
        secret = { provider: 'local', id };
      }
      data.servers[name] = serverSchema.parse({ host: old.host, port: Number(old.port), username: old.username,
        authType: old.authType, keyPath: old.authType === 'key' ? old.keyPath : undefined,
        secret: old.authType === 'password' ? secret : undefined });
    }
    return data;
  }
  private async readUnlocked(): Promise<RegistryData> {
    const raw = await readOptional(this.file);
    if (!raw) return emptyRegistry();
    if (JSON.parse(raw).format !== 'sharx-encrypted-v2') return this.legacy(raw);
    try {
      const data = registrySchema.parse(decrypt(raw, await this.key()));
      validateGraph(data.servers);
      return data;
    }
    catch (error) { if (error instanceof SharxError) throw error; throw new SharxError('Invalid registry schema. No data was overwritten.', 'CONFIG', 8); }
  }
  async read(): Promise<RegistryData> {
    const raw = await readOptional(this.file);
    if (raw && JSON.parse(raw).format !== 'sharx-encrypted-v2') return this.transaction(() => {});
    return this.readUnlocked();
  }
  private async locked<T>(work: () => Promise<T>): Promise<T> {
    const prior = queues.get(this.home) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const queued = prior.catch(() => {}).then(() => gate);
    queues.set(this.home, queued);
    await prior.catch(() => {});
    const lock = path.join(this.home, 'registry.lock');
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      await fs.mkdir(this.home, { recursive: true, mode: 0o700 });
      try { handle = await fs.open(lock, 'wx', 0o600); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        let stale = false;
        try {
          const existing = JSON.parse(await fs.readFile(lock, 'utf8'));
          if (!Number.isInteger(existing.pid) || existing.pid < 1) throw new Error('Invalid lock.');
          try { process.kill(existing.pid, 0); } catch (e) { stale = (e as NodeJS.ErrnoException).code === 'ESRCH'; }
        } catch { /* An unknown lock is never discarded. */ }
        if (!stale) throw new SharxError('Another Sharx process is updating the registry. Retry when it finishes.', 'REGISTRY_BUSY', 8);
        await fs.unlink(lock);
        handle = await fs.open(lock, 'wx', 0o600);
      }
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      return await work();
    } finally {
      if (handle) { await handle.close(); await fs.unlink(lock).catch(() => {}); }
      release();
      if (queues.get(this.home) === queued) queues.delete(this.home);
    }
  }
  async transaction(update: (data: RegistryData) => void | Promise<void>): Promise<RegistryData> {
    return this.locked(async () => {
      const data = await this.readUnlocked();
      await update(data);
      const checked = registrySchema.parse(data);
      try { validateGraph(checked.servers); }
      catch (error) { throw new SharxError(messageOf(error), 'CONFIG', 8); }
      await atomicWrite(this.file, encrypt(checked, await this.key(true)));
      // Only aliases, not hosts or credentials, are exposed for instant shell completion.
      await atomicWrite(path.join(this.home, 'names.json'), JSON.stringify(Object.keys(checked.servers).sort())).catch(() => {});
      return checked;
    });
  }
  async migrate(): Promise<void> { await this.transaction(() => {}); }
  async get(name: string): Promise<ServerConfig> {
    const data = await this.read();
    if (!Object.hasOwn(data.servers, name)) throw new SharxError(`Server '${name}' is not registered. Run sharx list.`, 'NOT_FOUND', 4);
    return data.servers[name];
  }
  async put(name: string, server: ServerConfig, options: { replace?: boolean; oldName?: string } = {}): Promise<void> {
    nameSchema.parse(name);
    const removed: string[] = [];
    await this.transaction(data => {
      if (Object.hasOwn(data.servers, name) && name !== options.oldName && !options.replace) throw new SharxError(`Server '${name}' already exists. Use edit, or --replace.`, 'CONFLICT', 2);
      const prior = [data.servers[name], options.oldName ? data.servers[options.oldName] : undefined];
      data.servers[name] = serverSchema.parse(server);
      if (options.oldName && options.oldName !== name) {
        if (!Object.hasOwn(data.servers, options.oldName)) throw new SharxError('Original server no longer exists.', 'CONFLICT', 2);
        delete data.servers[options.oldName];
        for (const srv of Object.values(data.servers)) if (srv.jump === options.oldName) srv.jump = name;
      }
      removed.push(...this.prune(data, prior.flatMap(s => [s?.secret, s?.passphraseSecret])));
    });
    for (const id of removed) await this.keychain.delete(this.account(id)).catch(() => {});
  }
  private prune(data: RegistryData, candidates: Array<SecretRef | undefined>): string[] {
    const used = new Set(Object.values(data.servers).flatMap(s => [s.secret, s.passphraseSecret]).filter(s => s?.provider === 'local').map(s => (s as { id: string }).id));
    const removed: string[] = [];
    for (const ref of candidates) {
      if (ref?.provider !== 'local' || used.has(ref.id) || !Object.hasOwn(data.secrets, ref.id)) continue;
      if (data.secrets[ref.id].storage === 'keychain') removed.push(ref.id);
      delete data.secrets[ref.id];
    }
    return removed;
  }
  async remove(name: string): Promise<void> {
    await this.get(name);
    const removed: string[] = [];
    await this.transaction(data => {
      const prior = data.servers[name];
      delete data.servers[name];
      removed.push(...this.prune(data, [prior?.secret, prior?.passphraseSecret]));
    });
    for (const id of removed) await this.keychain.delete(this.account(id)).catch(() => {});
  }
  async storeSecret(value: string): Promise<SecretRef> {
    if (!value) throw new SharxError('An empty credential cannot be saved.', 'USAGE', 2);
    const id = randomUUID();
    await this.transaction(async data => {
      await this.key(true);
      if (this.metadata?.backend === 'keychain') {
        try {
          await this.keychain.set(this.account(id), value);
          data.secrets[id] = { storage: 'keychain' };
          return;
        } catch { /* An encrypted vault entry is the safe fallback for a locked/full keychain. */ }
      }
      data.secrets[id] = { storage: 'vault', value };
    });
    return { provider: 'local', id };
  }
  async localSecret(id: string): Promise<string> {
    const entry = (await this.read()).secrets[id];
    if (!entry) throw new SharxError('Local credential is missing. Set it again with sharx secret set.', 'AUTH', 3);
    const value = entry.storage === 'keychain' ? await this.keychain.get(this.account(id)) : entry.value;
    if (value === null) throw new SharxError('Credential is missing from the OS keychain.', 'AUTH', 3);
    return value;
  }
  async knownHost(endpoint: string): Promise<KnownHost | undefined> { return (await this.read()).knownHosts[endpoint]; }
  async trustHost(endpoint: string, key: KnownHost): Promise<void> {
    await this.transaction(data => {
      const old = data.knownHosts[endpoint];
      if (old && old.fingerprint !== key.fingerprint) throw new SharxError(`Host key changed for ${endpoint}. Refusing connection.`, 'HOST_KEY_CHANGED', 6);
      data.knownHosts[endpoint] = key;
    });
  }
  async record(entry: HistoryEntry): Promise<void> {
    await this.transaction(data => { data.history = [...data.history, entry].slice(-1000); });
  }
  async names(): Promise<string[]> {
    const raw = await readOptional(path.join(this.home, 'names.json'));
    return raw ? z.array(nameSchema).parse(JSON.parse(raw)) : [];
  }
}
