import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { SFTPWrapper, Stats, FileEntryWithStats } from 'ssh2';
import { SSHConnection } from './ssh.js';
import { expandPath } from './utils.js';
import { SharxError, isMissing } from './errors.js';
import { nameSchema } from './types.js';

export type CopyPath = { server?: string; path: string };
export function parseCopyPath(value: string): CopyPath {
  if (/^[A-Za-z]:[/\\]/.test(value)) return { path: expandPath(value) };
  const colon = value.indexOf(':'), slash = value.search(/[/\\]/);
  if (slash >= 0 && (colon < 0 || slash < colon)) return { path: expandPath(value) };
  const match = /^([^:]+):(.+)$/.exec(value);
  if (match) return { server: nameSchema.parse(match[1]), path: match[2] };
  return { path: expandPath(value) };
}
export type CopyOptions = { recursive?: boolean; force?: boolean; preserve?: boolean; progress?: (bytes: number, total: number) => void };
export type CopyResult = { files: number; bytes: number };
async function sftpFor(connection: SSHConnection, signal?: AbortSignal): Promise<SFTPWrapper> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const abort = () => finish(new SharxError('Transfer cancelled.', 'CANCELLED', 130));
    const closed = () => finish(new SharxError('SSH closed while opening SFTP.', 'TRANSFER', 5));
    const timer = setTimeout(() => finish(new SharxError('Opening SFTP timed out.', 'TIMEOUT', 5)), connection.profile.timeout * 1000);
    const finish = (error?: Error | null, sftp?: SFTPWrapper) => {
      if (settled) { sftp?.end(); return; }
      settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
      connection.client.off('close', closed);
      if (error) reject(error); else resolve(sftp!);
    };
    signal?.addEventListener('abort', abort, { once: true }); connection.client.once('close', closed);
    if (signal?.aborted) { abort(); return; }
    connection.client.sftp(finish);
  });
}
async function remoteStat(sftp: SFTPWrapper, value: string): Promise<Stats | undefined> {
  return new Promise((resolve, reject) => sftp.lstat(value, (error, stat) => {
    if (!error) resolve(stat);
    else if ((error as Error & { code: number }).code === 2) resolve(undefined);
    else reject(error);
  }));
}
async function localStat(value: string): Promise<Awaited<ReturnType<typeof fs.lstat>> | undefined> {
  try { return await fs.lstat(value); } catch (error) { if (isMissing(error)) return undefined; throw error; }
}
async function remotePath(sftp: SFTPWrapper, value: string): Promise<string> {
  if (value !== '~' && !value.startsWith('~/')) return path.posix.normalize(value);
  const home = await new Promise<string>((resolve, reject) => sftp.realpath('.', (error, real) => error ? reject(error) : resolve(real)));
  return value === '~' ? home : path.posix.join(home, value.slice(2));
}
export function validateFileName(value: string, platform: NodeJS.Platform = process.platform): void {
  if (!value || value === '.' || value === '..' || /[/\\\x00]/.test(value)) throw new SharxError('Unsafe filename from SFTP server.', 'TRANSFER', 5);
  if (platform === 'win32' && (
    /[<>:"|?*\x00-\x1f]/.test(value) || /[. ]$/.test(value) ||
    /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\.|$)/i.test(value)
  )) throw new SharxError('Filename cannot be safely represented on Windows (device name, alternate stream, or invalid character).', 'TRANSFER', 5);
}
async function mkdirRemote(sftp: SFTPWrapper, value: string): Promise<void> {
  const current = await remoteStat(sftp, value);
  if (current) {
    if (!current.isDirectory() || current.isSymbolicLink()) throw new SharxError(`Destination is not a directory: ${value}`, 'TRANSFER', 5);
    return;
  }
  const parent = path.posix.dirname(value);
  if (parent !== value && parent !== '.') await mkdirRemote(sftp, parent);
  await new Promise<void>((resolve, reject) => sftp.mkdir(value, { mode: 0o700 }, error => error ? reject(error) : resolve()));
}

export async function copy(connection: SSHConnection, source: CopyPath, destination: CopyPath, options: CopyOptions = {}, signal?: AbortSignal): Promise<CopyResult> {
  if (Boolean(source.server) === Boolean(destination.server)) throw new SharxError('Exactly one copy path must be remote: name:/path. Use two copies for remote-to-remote transfers.', 'USAGE', 2);
  const sftp = await sftpFor(connection, signal);
  const abort = () => connection.close();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) { signal.removeEventListener('abort', abort); sftp.end(); throw new SharxError('Transfer cancelled.', 'CANCELLED', 130); }
  const result: CopyResult = { files: 0, bytes: 0 };
  const upload = !source.server;
  try {
    const sourcePath = upload ? source.path : await remotePath(sftp, source.path);
    let destPath = upload ? await remotePath(sftp, destination.path) : destination.path;
    const sourceStat = upload ? await localStat(sourcePath) : await remoteStat(sftp, sourcePath);
    if (!sourceStat) throw new SharxError(`Source does not exist: ${source.path}`, 'NOT_FOUND', 4);
    const destStat = upload ? await remoteStat(sftp, destPath) : await localStat(destPath);
    if (destStat?.isSymbolicLink()) throw new SharxError('Refusing to overwrite a symbolic link.', 'TRANSFER', 5);
    if (destStat?.isDirectory()) {
      const basename = upload ? path.basename(sourcePath) : path.posix.basename(sourcePath);
      if (basename) validateFileName(basename);
      destPath = upload ? path.posix.join(destPath, basename) : path.join(destPath, basename);
    }
    const visit = async (from: string, to: string, depth = 0): Promise<void> => {
      if (depth > 64) throw new SharxError('Directory nesting exceeds 64 levels.', 'TRANSFER', 5);
      const stat = upload ? await localStat(from) : await remoteStat(sftp, from);
      if (!stat) throw new SharxError(`Source disappeared: ${from}`, 'TRANSFER', 5);
      if (stat.isSymbolicLink()) throw new SharxError(`Symbolic links are not followed: ${from}`, 'TRANSFER', 5);
      if (stat.isDirectory()) {
        if (!options.recursive) throw new SharxError('Source is a directory. Use --recursive.', 'USAGE', 2);
        if (upload) await mkdirRemote(sftp, to);
        else {
          const existing = await localStat(to);
          if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) throw new SharxError(`Unsafe destination directory: ${to}`, 'TRANSFER', 5);
          await fs.mkdir(to, { recursive: true, mode: 0o700 });
        }
        const names = upload ? await fs.readdir(from) :
          (await new Promise<FileEntryWithStats[]>((resolve, reject) => sftp.readdir(from, (error, entries) => error ? reject(error) : resolve(entries))))
            .map(entry => entry.filename).filter(name => name !== '.' && name !== '..');
        for (const name of names) {
          validateFileName(name);
          await visit(upload ? path.join(from, name) : path.posix.join(from, name), upload ? path.posix.join(to, name) : path.join(to, name), depth + 1);
        }
        return;
      }
      if (!stat.isFile()) throw new SharxError(`Not a regular file: ${from}`, 'TRANSFER', 5);
      const existing = upload ? await remoteStat(sftp, to) : await localStat(to);
      if (existing && (!options.force || !existing.isFile() || existing.isSymbolicLink())) throw new SharxError(`Destination exists: ${to}. Use --force for regular files.`, 'CONFLICT', 2);
      const temp = `${to}.sharx-${randomUUID()}.tmp`;
      try {
        if (upload) {
          await mkdirRemote(sftp, path.posix.dirname(to));
          await new Promise<void>((resolve, reject) => sftp.fastPut(from, temp, { mode: 0o600, step: (bytes, _chunk, total) => options.progress?.(bytes, total) }, error => error ? reject(error) : resolve()));
          if (options.preserve) await new Promise<void>((resolve, reject) => sftp.setstat(temp, { mode: Number(stat.mode) & 0o777, mtime: Math.floor(Number(stat.mtime instanceof Date ? stat.mtime.getTime() / 1000 : stat.mtime)) }, error => error ? reject(error) : resolve()));
          await new Promise<void>((resolve, reject) => {
            // Never unlink the original to emulate replacement: failure must preserve it.
            const finish = (error?: Error | null) => error ? reject(error) : resolve();
            const fallback = () => sftp.rename(temp, to, finish);
            if (!existing) { fallback(); return; }
            try {
              sftp.ext_openssh_rename(temp, to, error => {
                if (error && (error as Error & { code?: number }).code === 8) fallback(); else finish(error);
              });
            } catch (error) {
              if (/not support|unsupported/i.test((error as Error).message)) fallback(); else reject(error);
            }
          });
        } else {
          await fs.mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
          await new Promise<void>((resolve, reject) => sftp.fastGet(from, temp, { step: (bytes, _chunk, total) => options.progress?.(bytes, total) }, error => error ? reject(error) : resolve()));
          await fs.chmod(temp, options.preserve ? Number(stat.mode) & 0o777 : 0o600);
          if (options.preserve) await fs.utimes(temp, Number(stat.atime), Number(stat.mtime));
          await fs.rename(temp, to);
        }
        result.files++; result.bytes += Number(stat.size);
      } finally {
        if (upload) await new Promise<void>(resolve => { try { sftp.unlink(temp, () => resolve()); } catch { resolve(); } });
        else await fs.unlink(temp).catch(() => {});
      }
    };
    await visit(sourcePath, destPath);
    return result;
  } catch (error) {
    if (signal?.aborted) throw new SharxError('Transfer cancelled.', 'CANCELLED', 130);
    throw error;
  } finally { signal?.removeEventListener('abort', abort); sftp.end(); }
}
