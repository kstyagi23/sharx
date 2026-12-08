import path from 'node:path';
import os from 'node:os';
import { promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { executableCommand } from './protocol.js';
import { atomicWrite, readOptional, run, shellQuote } from './utils.js';
import { SharxError, isMissing } from './errors.js';

type Action = 'add' | 'remove';
export type RegPathOptions = {
  home?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  command?: string[];
  runner?: typeof run;
};
export type RegPathResult = {
  action: Action; changed: boolean; directory: string; files: string[]; restartRequired: boolean;
};
const nativePathSchema = z.object({ value: z.string().nullable(), kind: z.enum(['String', 'ExpandString']) });
type NativePath = z.infer<typeof nativePathSchema>;
const fileSchema = z.object({
  file: z.string(), kind: z.enum(['posix', 'fish']), block: z.string(),
  prefix: z.enum(['', '\n', '\r\n']), created: z.boolean(),
});
type ManagedFile = z.infer<typeof fileSchema>;
const stateSchema = z.object({
  version: z.literal(1), platform: z.string(), command: z.array(z.string()).min(1).max(2),
  files: z.array(fileSchema),
  windows: z.object({ before: nativePathSchema, registered: nativePathSchema, added: z.boolean() }).optional(),
}).strict();
type State = z.infer<typeof stateSchema>;
type Startup = { file: string; target: string; content?: string; mode: number; linked: boolean };
type Edit = { startup: Startup; content: string; deleteEmpty: boolean };

export function pathLauncher(command: string[], platform: NodeJS.Platform): string {
  if (!command.length || command.some(value => !path.isAbsolute(value) || /[\0\r\n]/.test(value))) {
    throw new SharxError('PATH registration requires a stable, absolute executable path.', 'USAGE', 2);
  }
  if (platform !== 'win32') return `#!/bin/sh\n# Sharx managed PATH launcher\nexec ${command.map(shellQuote).join(' ')} "$@"\n`;
  if (command.some(value => value.includes('"'))) throw new SharxError('Executable paths cannot contain double quotes on Windows.', 'USAGE', 2);
  const quoted = command.map(value => `"${value.replace(/%/g, '%%')}"`).join(' ');
  const header = '@echo off\r\nrem Sharx managed PATH launcher\r\nsetlocal DisableDelayedExpansion\r\nset "ERRORLEVEL="\r\n';
  // End the batch context before invoking the executable, so it may remove this
  // launcher without CMD trying to reopen it afterwards. The final command owns the exit status.
  const invocation = `(goto) 2>nul & ${quoted} %*\r\n`;
  if (command.every(value => /^[\x00-\x7f]*$/.test(value))) return header + invocation;
  // CMD reads batch files in the console code page. Switch only for Unicode paths,
  // cache the block as UTF-8, then restore the code page before launching. A bare
  // invocation uses already-decoded paths even after restoring the code page.
  return `${header}for /f "tokens=2 delims=:" %%c in ('chcp') do set "_sharx_cp=%%c"\r\nchcp 65001 >nul\r\n(\r\n  chcp %_sharx_cp% >nul\r\n  ${invocation})\r\n`;
}

function markers(directory: string): [string, string] {
  const id = createHash('sha256').update(directory).digest('hex').slice(0, 16);
  return [`# >>> sharx regpath ${id} >>>`, `# <<< sharx regpath ${id} <<<`];
}
function pathBlock(directory: string, kind: ManagedFile['kind'], newline: string): string {
  const [start, end] = markers(directory);
  const quoted = kind === 'fish' ? `'${directory.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'` : shellQuote(directory);
  const body = kind === 'fish'
    ? `if not contains -- ${quoted} $PATH\n    set -gx PATH $PATH ${quoted}\nend`
    : `case ":\${PATH-}:" in\n  *:${quoted}:*) ;;\n  *) export PATH="\${PATH:+$PATH:}"${quoted} ;;\nesac`;
  return `${start}\n${body}\n${end}\n`.replace(/\n/g, newline);
}
function hasBlock(content: string, change: ManagedFile, directory: string): boolean {
  const [start, end] = markers(directory);
  const starts = content.split(start).length - 1, ends = content.split(end).length - 1;
  if (!starts && !ends) return false;
  if (starts !== 1 || ends !== 1 || !content.includes(change.block)) {
    throw new SharxError(`The Sharx PATH block in '${change.file}' was modified; it will not be overwritten.`, 'CONFIG', 8);
  }
  return true;
}
function withoutBlock(content: string, change: ManagedFile): string {
  const insertion = change.prefix + change.block;
  const matched = content.includes(insertion) ? insertion : change.block;
  const index = content.indexOf(matched), before = content.slice(0, index), after = content.slice(index + matched.length);
  // If the original file had no final newline, keep a separator for any later user additions.
  const separator = before && after && !before.endsWith('\n') && !after.startsWith('\n')
    ? change.block.includes('\r\n') ? '\r\n' : '\n' : '';
  return before + separator + after;
}
async function readStartup(file: string): Promise<Startup> {
  const info = await fs.lstat(file).catch(error => { if (isMissing(error)) return undefined; throw error; });
  if (!info) return { file, target: file, mode: 0o600, linked: false };
  const linked = info.isSymbolicLink(), target = linked ? await fs.realpath(file) : file;
  const stat = linked ? await fs.stat(target) : info;
  if (!stat.isFile()) throw new SharxError(`Shell startup path '${file}' is not a regular file.`, 'CONFIG', 8);
  const bytes = await fs.readFile(target), content = bytes.toString('utf8');
  if (!bytes.equals(Buffer.from(content))) throw new SharxError(`Shell startup file '${file}' is not UTF-8; it will not be changed.`, 'CONFIG', 8);
  return { file, target, content, mode: stat.mode & 0o777, linked };
}
async function applyEdit(edit: Edit): Promise<void> {
  const current = await readStartup(edit.startup.file);
  if (current.target !== edit.startup.target || current.content !== edit.startup.content) {
    throw new SharxError(`'${edit.startup.file}' changed during PATH registration. Retry the command.`, 'CONFLICT', 2);
  }
  if (edit.deleteEmpty && !edit.content && !current.linked) await fs.unlink(current.target);
  else await atomicWrite(current.target, edit.content, current.mode);
}
async function shellFiles(home: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Promise<Array<{ file: string; kind: ManagedFile['kind'] }>> {
  const shell = path.posix.basename(env.SHELL ?? (platform === 'darwin' ? '/bin/zsh' : '/bin/bash'));
  let files: string[];
  switch (shell) {
    case 'bash': {
      let profile = path.join(home, '.profile');
      for (const name of ['.bash_profile', '.bash_login']) {
        const file = path.join(home, name);
        if (await fs.lstat(file).catch(error => { if (isMissing(error)) return undefined; throw error; })) { profile = file; break; }
      }
      files = [profile, path.join(home, '.bashrc')];
      break;
    }
    case 'zsh': {
      const directory = env.ZDOTDIR ? path.resolve(env.ZDOTDIR) : home;
      files = [path.join(directory, '.zprofile'), path.join(directory, '.zshrc')];
      break;
    }
    case 'fish': {
      const config = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(home, '.config');
      return [{ file: path.join(config, 'fish', 'conf.d', 'sharx.fish'), kind: 'fish' }];
    }
    case 'sh': case 'dash': case 'ksh': files = [path.join(home, '.profile')]; break;
    default: throw new SharxError(`Automatic PATH registration does not support '${shell}'. Supported shells: bash, zsh, fish, sh, dash, ksh.`, 'DEPENDENCY', 7);
  }
  return files.map(file => ({ file, kind: 'posix' }));
}

// Read the raw HKCU value, not the process PATH (which also includes machine entries).
// Preserve REG_SZ/REG_EXPAND_SZ and notify Explorer without using setx's length-limited rewrite.
const windowsScript = `
$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$r=[Console]::In.ReadToEnd()|ConvertFrom-Json
function Read-Path($key) {
  if ($null -eq $key -or -not ($key.GetValueNames() -contains 'Path')) { return @{value=$null;kind='ExpandString'} }
  return @{value=$key.GetValue('Path',$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames);kind=$key.GetValueKind('Path').ToString()}
}
$key=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',($r.operation -eq 'write'))
try {
  $before=Read-Path $key
  if ($r.operation -eq 'read') { $before|ConvertTo-Json -Compress }
  elseif ($before.value -cne $r.expected.value -or $before.kind -cne $r.expected.kind) { @{conflict=$true}|ConvertTo-Json -Compress }
  else {
    if ($null -eq $key) { $key=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment') }
    if ($null -eq $r.next.value) { $key.DeleteValue('Path',$false) }
    else { $key.SetValue('Path',[string]$r.next.value,[Enum]::Parse([Microsoft.Win32.RegistryValueKind],[string]$r.next.kind)) }
    try {
      Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class SharxPathBroadcast { [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessageTimeout(IntPtr window, uint message, UIntPtr wParam, string lParam, uint flags, uint timeout, out UIntPtr result); }'
      $result=[UIntPtr]::Zero
      [void][SharxPathBroadcast]::SendMessageTimeout([IntPtr]0xffff,0x1a,[UIntPtr]::Zero,'Environment',2,5000,[ref]$result)
    } catch { } # A successful registry write still stands if desktop notification is unavailable.
    @{conflict=$false}|ConvertTo-Json -Compress
  }
} finally { if ($null -ne $key) { $key.Dispose() } }
`;
async function nativePath(runner: typeof run, env: NodeJS.ProcessEnv, operation: 'read' | 'write', expected?: NativePath, next?: NativePath): Promise<NativePath | undefined> {
  const powershell = path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const output = await runner(powershell, ['-NoProfile', '-NonInteractive', '-Command', windowsScript], {
    input: JSON.stringify({ operation, expected, next }), env,
  });
  let data: unknown;
  try { data = JSON.parse(output); } catch { throw new SharxError('Could not read the Windows user PATH.', 'CONFIG', 8); }
  if (operation === 'read') {
    const parsed = nativePathSchema.safeParse(data);
    if (!parsed.success) throw new SharxError('The Windows user PATH is not a string registry value; it will not be changed.', 'CONFIG', 8);
    return parsed.data;
  }
  const result = z.object({ conflict: z.boolean() }).safeParse(data);
  if (!result.success) throw new SharxError('Could not confirm the Windows PATH update.', 'CONFIG', 8);
  if (result.data.conflict) throw new SharxError('The Windows user PATH changed during registration. Retry the command.', 'CONFLICT', 2);
}
function pathKey(value: string, env: NodeJS.ProcessEnv): string {
  const expanded = value.trim().replace(/^"(.*)"$/, '$1').replace(/%([^%]+)%/g, (match, name: string) => {
    const key = Object.keys(env).find(key => key.toLowerCase() === name.toLowerCase());
    return key === undefined ? match : env[key] ?? match;
  });
  return path.win32.normalize(expanded).replace(/[\\/]+$/, '').toLowerCase();
}
function containsPath(value: string | null, directory: string, env: NodeJS.ProcessEnv): boolean {
  return (value?.split(';') ?? []).some(entry => pathKey(entry, env) === pathKey(directory, env));
}
function appendPath(before: NativePath, directory: string): NativePath {
  const value = before.value ? `${before.value};${directory}` : directory;
  if (value.length >= 32767) throw new SharxError('Adding Sharx would exceed the Windows environment variable length limit.', 'USAGE', 2);
  return { value, kind: before.kind };
}
function removePath(current: NativePath, state: NonNullable<State['windows']>, directory: string, env: NodeJS.ProcessEnv): NativePath {
  if (current.value === state.registered.value && current.kind === state.registered.kind) return state.before;
  const entries = (current.value?.split(';') ?? []).filter(entry => pathKey(entry, env) !== pathKey(directory, env));
  return { value: !entries.length && state.before.value === null ? null : entries.join(';'), kind: current.kind };
}
async function loadState(marker: string, platform: NodeJS.Platform, directory: string): Promise<State | undefined> {
  const raw = await readOptional(marker);
  if (raw === undefined) return undefined;
  let state: State;
  try { state = stateSchema.parse(JSON.parse(raw)); }
  catch { throw new SharxError('Invalid Sharx PATH registration metadata; no changes were made.', 'CONFIG', 8); }
  if (state.platform !== platform || (platform === 'win32') !== Boolean(state.windows)) {
    throw new SharxError('Sharx PATH registration belongs to a different platform.', 'CONFIG', 8);
  }
  for (const change of state.files) {
    const newline = change.block.includes('\r\n') ? '\r\n' : '\n';
    if (!path.isAbsolute(change.file) || change.block !== pathBlock(directory, change.kind, newline)) {
      throw new SharxError('Invalid managed shell PATH block; no changes were made.', 'CONFIG', 8);
    }
  }
  if (state.windows?.added) {
    const expected = appendPath(state.windows.before, directory);
    if (expected.value !== state.windows.registered.value || expected.kind !== state.windows.registered.kind) {
      throw new SharxError('Invalid Windows PATH ownership metadata; no changes were made.', 'CONFIG', 8);
    }
  }
  return state;
}

export async function registerPath(action: Action, options: RegPathOptions = {}): Promise<RegPathResult> {
  const home = path.resolve(options.home ?? os.homedir()), platform = options.platform ?? process.platform;
  const env = options.env ?? process.env, runner = options.runner ?? run;
  const root = path.join(home, '.sharx'), directory = path.join(root, 'bin');
  const marker = path.join(root, 'regpath.json'), launcher = path.join(directory, platform === 'win32' ? 'sharx.cmd' : 'sharx');
  const result = (changed: boolean, files: ManagedFile[] = []): RegPathResult => ({
    action, changed, directory, files: files.map(file => file.file), restartRequired: changed,
  });
  if (/[\0\r\n]/.test(directory) || directory.includes(path.delimiter) || (platform === 'win32' && directory.includes('%'))) {
    throw new SharxError('Your home directory contains characters that cannot be safely registered in PATH.', 'USAGE', 2);
  }
  // Registration is per OS user, independent of the SSH vault and --home/SHARX_HOME.
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const lockFile = path.join(root, 'regpath.lock');
  const lock = await fs.open(lockFile, 'wx', 0o600).catch(async error => {
    if (error.code !== 'EEXIST') throw error;
    let stale = false;
    try {
      const existing = JSON.parse(await fs.readFile(lockFile, 'utf8'));
      if (!Number.isInteger(existing.pid) || existing.pid < 1) throw new Error('Invalid lock.');
      try { process.kill(existing.pid, 0); } catch (error) { stale = (error as NodeJS.ErrnoException).code === 'ESRCH'; }
    } catch { /* Unknown or live locks are never discarded. */ }
    if (!stale) throw new SharxError('Another PATH registration is running. Retry when it finishes; unknown ~/.sharx/regpath.lock files are not removed automatically.', 'CONFLICT', 2);
    await fs.unlink(lockFile);
    return fs.open(lockFile, 'wx', 0o600);
  });
  try {
    await lock.writeFile(JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    let state = await loadState(marker, platform, directory);
    if (action === 'remove' && !state) return result(false);
    const command = action === 'add' ? options.command ?? executableCommand('registering Sharx on PATH') : state!.command;
    const script = pathLauncher(command, platform);
    if (state && JSON.stringify(state.command) !== JSON.stringify(command)) {
      throw new SharxError('Sharx is registered from another executable. Run sharx regpath remove before registering this build.', 'CONFLICT', 2);
    }
    const info = await fs.lstat(launcher).catch(error => { if (isMissing(error)) return undefined; throw error; });
    if (info && (!state || !info.isFile() || (await fs.readFile(launcher, 'utf8')) !== script)) {
      throw new SharxError(`'${launcher}' already exists or was modified; it will not be overwritten or removed.`, 'CONFLICT', 2);
    }
    const edits: Edit[] = [];
    let expected: NativePath | undefined, next: NativePath | undefined;
    if (action === 'add') {
      state ??= { version: 1, platform, command, files: [] };
      if (platform === 'win32') {
        expected = (await nativePath(runner, env, 'read'))!;
        if (!containsPath(expected.value, directory, env)) {
          next = appendPath(expected, directory);
          state.windows = { before: expected, registered: next, added: true };
        } else state.windows ??= { before: expected, registered: expected, added: false };
      } else {
        const targets: Array<{ file: string; kind: ManagedFile['kind'] }> = [...state.files];
        for (const target of await shellFiles(home, env, platform)) {
          if (!targets.some(file => file.file === target.file)) targets.push(target);
        }
        const files: ManagedFile[] = [];
        for (const target of targets) {
          const startup = await readStartup(target.file), content = startup.content ?? '';
          const previous = state.files.find(file => file.file === target.file);
          const newline = content.includes('\r\n') ? '\r\n' : '\n';
          const change: ManagedFile = previous ?? { ...target, block: pathBlock(directory, target.kind, newline), prefix: '', created: startup.content === undefined };
          if (!hasBlock(content, change, directory)) {
            change.prefix = content && !content.endsWith('\n') ? newline : '';
            edits.push({ startup, content: content + change.prefix + change.block, deleteEmpty: false });
          }
          files.push(change);
        }
        state.files = files;
      }
      const changed = !info || Boolean(next) || Boolean(edits.length);
      // Journal ownership before changing anything, so a failed/interrupted add can be retried or removed.
      if (changed) await atomicWrite(marker, JSON.stringify(state, null, 2) + '\n');
      if (!info) {
        await fs.mkdir(directory, { recursive: true, mode: 0o700 });
        await fs.writeFile(launcher, script, { flag: 'wx', mode: 0o700 });
      }
      for (const edit of edits) await applyEdit(edit);
      if (next) await nativePath(runner, env, 'write', expected, next);
      return result(changed, state.files);
    }
    for (const change of state!.files) {
      const startup = await readStartup(change.file), content = startup.content ?? '';
      if (hasBlock(content, change, directory)) {
        edits.push({ startup, content: withoutBlock(content, change), deleteEmpty: change.created });
      }
    }
    if (state!.windows?.added) {
      expected = (await nativePath(runner, env, 'read'))!;
      if (containsPath(expected.value, directory, env)) next = removePath(expected, state!.windows, directory, env);
    }
    for (const edit of edits) await applyEdit(edit);
    if (next) await nativePath(runner, env, 'write', expected, next);
    if (info) await fs.unlink(launcher);
    await fs.unlink(marker);
    return result(true, state!.files);
  } finally {
    await lock.close();
    await fs.unlink(lockFile).catch(() => {});
  }
}
