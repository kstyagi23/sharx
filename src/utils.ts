import type { SpawnOptions } from 'node:child_process';
import spawn from 'cross-spawn';
import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { SharxError, isMissing } from './errors.js';

export function expandPath(value: string): string {
  if (value === '~') return os.homedir();
  if (/^~[/\\]/.test(value)) return path.join(os.homedir(), value.slice(2));
  return path.resolve(value);
}

export async function atomicWrite(file: string, value: string | Buffer, mode = 0o600): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await fs.open(temp, 'wx', mode);
    try { await handle.writeFile(value); await handle.sync(); } finally { await handle.close(); }
    await fs.rename(temp, file);
    if (process.platform !== 'win32') await fs.chmod(file, mode);
  } finally { await fs.unlink(temp).catch(() => {}); }
}

export async function readOptional(file: string): Promise<string | undefined> {
  try { return await fs.readFile(file, 'utf8'); } catch (error) { if (isMissing(error)) return undefined; throw error; }
}

export type RunOptions = { input?: string; timeout?: number; cwd?: string; env?: NodeJS.ProcessEnv; maxBytes?: number };
export async function run(file: string, args: string[] = [], options: RunOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    // No shell interpolation, and no secrets in argv.
    const child = spawn(file, args, { cwd: options.cwd, env: options.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const output: Buffer[] = [];
    let length = 0;
    const timer = setTimeout(() => {
      child.kill();
      reject(new SharxError(`${path.basename(file)} timed out.`, 'TIMEOUT', 5));
    }, options.timeout ?? 30_000);
    const collect = (chunk: Buffer) => {
      length += chunk.length;
      if (length > (options.maxBytes ?? 16 * 1024 * 1024)) {
        child.kill(); reject(new SharxError(`${path.basename(file)} produced too much output.`, 'OUTPUT_LIMIT'));
      } else output.push(chunk);
    };
    child.stdout!.on('data', collect);
    // Never relay arbitrary provider stderr: some CLIs print credentials on errors.
    child.stderr!.resume();
    child.stdin!.on('error', () => {});
    child.on('error', () => {
      clearTimeout(timer);
      reject(new SharxError(`Cannot run '${file}'. Install it and make sure it is on PATH.`, 'DEPENDENCY', 7));
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) reject(new SharxError(`${path.basename(file)} failed (exit ${code ?? 'signal'}). Check its login and permissions.`, 'DEPENDENCY', 7));
      else resolve(Buffer.concat(output).toString('utf8'));
    });
    child.stdin!.end(options.input);
  });
}

export async function inherit(file: string, args: string[], options: SpawnOptions = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { ...options, stdio: 'inherit' });
    child.on('error', () => reject(new SharxError(`Cannot run '${file}'.`, 'DEPENDENCY', 7)));
    child.on('exit', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : 1)));
  });
}

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = index++;
      results[current] = await fn(items[current]);
    }
  }));
  return results;
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function safeDisplay(value: unknown): string {
  return String(value ?? '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x1f\x7f]/g, ' ');
}

export async function stdinText(): Promise<string> {
  let result = '';
  for await (const chunk of process.stdin) {
    result += chunk;
    if (result.length > 64 * 1024) throw new SharxError('Input is too large.', 'USAGE', 2);
  }
  return result.replace(/\r?\n$/, '');
}
