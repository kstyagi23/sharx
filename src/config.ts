import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ServerConfig {
  host: string;
  port: string;
  username: string;
  authType: 'password' | 'key';
  password?: string;
  keyPath?: string;
}

type ConfigData = Record<string, ServerConfig>;

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const CONFIG_DIR = path.join(os.homedir(), '.sharx');
const CONFIG_FILE = path.join(CONFIG_DIR, 'servers.json');

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

async function ensureDir(): Promise<void> {
  await fs.mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function loadAll(): Promise<ConfigData> {
  try {
    const raw = await fs.readFile(CONFIG_FILE, 'utf-8');
    return JSON.parse(raw) as ConfigData;
  } catch (err: unknown) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'ENOENT') return {};
    throw err;
  }
}

export async function saveAll(data: ConfigData): Promise<void> {
  await ensureDir();
  await fs.writeFile(CONFIG_FILE, JSON.stringify(data, null, 2), {
    mode: 0o600,
  });
}

/** Get a single server by name, or `null` if not found. */
export async function get(name: string): Promise<ServerConfig | null> {
  const all = await loadAll();
  return all[name] ?? null;
}

/** Add or overwrite a server entry. */
export async function set(name: string, cfg: ServerConfig): Promise<void> {
  const all = await loadAll();
  all[name] = cfg;
  await saveAll(all);
}

/** Remove a server.  Returns `true` if it existed. */
export async function remove(name: string): Promise<boolean> {
  const all = await loadAll();
  if (!(name in all)) return false;
  delete all[name];
  await saveAll(all);
  return true;
}

/** Return all stored server names. */
export async function listNames(): Promise<string[]> {
  const all = await loadAll();
  return Object.keys(all).sort();
}

/** Return all entries as [name, config] tuples, sorted by name. */
export async function getAllEntries(): Promise<[string, ServerConfig][]> {
  const all = await loadAll();
  return Object.entries(all).sort(([a], [b]) => a.localeCompare(b));
}
