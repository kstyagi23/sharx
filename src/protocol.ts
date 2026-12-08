import path from 'node:path';
import os from 'node:os';
import { promises as fs } from 'node:fs';
import { run, atomicWrite, shellQuote, readOptional } from './utils.js';
import { Registry } from './config.js';
import { nameSchema } from './types.js';
import { SharxError } from './errors.js';

export function parseConnectURI(value: string): string {
  if (!/^sharx:\/\/connect\/[^/?#]+$/i.test(value)) throw new SharxError('Only sharx://connect/REGISTRY URLs are accepted.', 'USAGE', 2);
  let url: URL;
  try { url = new URL(value); } catch { throw new SharxError('Invalid Sharx connect URL.', 'USAGE', 2); }
  if (url.protocol !== 'sharx:' || url.hostname !== 'connect' || url.username || url.password || url.port || url.search || url.hash) throw new SharxError('Only sharx://connect/REGISTRY URLs are accepted.', 'USAGE', 2);
  try { return nameSchema.parse(decodeURIComponent(url.pathname.slice(1))); }
  catch { throw new SharxError('Invalid registry name in Sharx connect URL.', 'USAGE', 2); }
}
export function executableCommand(purpose = 'installing a protocol handler'): string[] {
  const compiled = Boolean(process.versions.bun) && !/^bun(?:\.exe)?$/i.test(path.basename(process.execPath));
  if (compiled) return [process.execPath];
  if (!process.argv[1] || /\.ts$/.test(process.argv[1])) throw new SharxError(`Build Sharx first (npm run build) before ${purpose}.`, 'USAGE', 2);
  return [process.execPath, path.resolve(process.argv[1])];
}
function winQuote(value: string): string {
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}
function appleQuote(value: string): string { return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`; }
export async function openBrowser(url: string): Promise<void> {
  if (process.platform === 'win32') await run('rundll32.exe', ['url.dll,FileProtocolHandler', url]);
  else await run(process.platform === 'darwin' ? 'open' : 'xdg-open', [url]);
}
export async function launchTerminal(registry: Registry, name: string): Promise<void> {
  nameSchema.parse(name);
  const command = [...executableCommand(), '--home', registry.home, 'connect', name];
  if (process.platform === 'win32') {
    const shell = `& ${command.map(v => `'${v.replace(/'/g, "''")}'`).join(' ')}`;
    const script = `$ErrorActionPreference='Stop';$r=[Console]::In.ReadToEnd()|ConvertFrom-Json;Start-Process -FilePath 'powershell.exe' -ArgumentList $r.arguments`;
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      input: JSON.stringify({ arguments: `-NoExit -Command ${winQuote(shell)}` }),
    });
  } else if (process.platform === 'darwin') {
    await run('osascript', ['-e', `tell application "Terminal" to do script ${appleQuote(command.map(shellQuote).join(' '))}`, '-e', 'tell application "Terminal" to activate']);
  } else await run('x-terminal-emulator', ['-e', ...command]);
}
export async function installProtocol(registry: Registry): Promise<void> {
  const command = [...executableCommand(), '--home', registry.home, 'open'];
  const marker = path.join(registry.home, 'protocol.json');
  if (await readOptional(marker)) throw new SharxError('A Sharx handler is already installed from this registry. Uninstall it first to change it.', 'CONFLICT', 2);
  if (process.platform === 'win32') {
    const key = 'HKCU\\Software\\Classes\\sharx';
    // Never take over another user's existing handler silently.
    let exists = false;
    try { await run('reg.exe', ['query', key]); exists = true; } catch {}
    if (exists) throw new SharxError('A sharx: protocol handler already exists. Remove it explicitly before installing this one.', 'CONFLICT', 2);
    await run('reg.exe', ['add', key, '/ve', '/d', 'URL:Sharx Protocol', '/f']);
    await run('reg.exe', ['add', key, '/v', 'URL Protocol', '/d', '', '/f']);
    const value = [...command, '%1'].map(winQuote).join(' ');
    await run('reg.exe', ['add', `${key}\\shell\\open\\command`, '/ve', '/d', value, '/f']);
    await atomicWrite(marker, JSON.stringify({ platform: 'win32', key }));
  } else if (process.platform === 'darwin') {
    const app = path.join(os.homedir(), 'Applications', 'Sharx.app');
    if (await fs.lstat(app).catch(() => undefined)) throw new SharxError('~/Applications/Sharx.app already exists; it will not be overwritten.', 'CONFLICT', 2);
    const script = path.join(registry.home, 'protocol.applescript');
    const prefix = command.map(shellQuote).join(' ') + ' ';
    await atomicWrite(script, `on open location incomingURL\n  do shell script ${appleQuote(prefix)} & quoted form of incomingURL\nend open location\n`);
    await fs.mkdir(path.dirname(app), { recursive: true });
    await run('osacompile', ['-o', app, script]);
    const plist = path.join(app, 'Contents', 'Info.plist');
    for (const cmd of ['Add :CFBundleURLTypes array', 'Add :CFBundleURLTypes:0 dict', 'Add :CFBundleURLTypes:0:CFBundleURLName string Sharx',
      'Add :CFBundleURLTypes:0:CFBundleURLSchemes array', 'Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string sharx']) {
      await run('/usr/libexec/PlistBuddy', ['-c', cmd, plist]);
    }
    await atomicWrite(path.join(app, '.sharx-owned'), registry.home);
    await run('/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister', ['-f', app]);
    await atomicWrite(marker, JSON.stringify({ platform: 'darwin', app }));
  } else {
    const directory = path.join(os.homedir(), '.local', 'share', 'applications');
    const file = path.join(directory, 'sharx.desktop');
    if (await readOptional(file)) throw new SharxError('sharx.desktop already exists; it will not be overwritten.', 'CONFLICT', 2);
    const quoted = command.map(v => `"${v.replace(/[%\\"`$]/g, c => c === '%' ? '%%' : '\\' + c)}"`).join(' ');
    const previous = (await run('xdg-mime', ['query', 'default', 'x-scheme-handler/sharx']).catch(() => '')).trim();
    await atomicWrite(file, `[Desktop Entry]\nType=Application\nName=Sharx\nExec=${quoted} %u\nTerminal=false\nMimeType=x-scheme-handler/sharx;\n# Sharx managed handler\n`);
    await run('xdg-mime', ['default', 'sharx.desktop', 'x-scheme-handler/sharx']);
    await atomicWrite(marker, JSON.stringify({ platform: 'linux', file, previous }));
  }
}
export async function uninstallProtocol(registry: Registry): Promise<void> {
  const marker = path.join(registry.home, 'protocol.json'), raw = await readOptional(marker);
  if (!raw) throw new SharxError('No handler is registered by this Sharx registry.', 'NOT_FOUND', 4);
  const data = JSON.parse(raw);
  if (data.platform === 'win32' && data.key === 'HKCU\\Software\\Classes\\sharx') await run('reg.exe', ['delete', data.key, '/f']);
  else if (data.platform === 'darwin' && data.app === path.join(os.homedir(), 'Applications', 'Sharx.app')) {
    if ((await readOptional(path.join(data.app, '.sharx-owned'))) !== registry.home) throw new SharxError('Application ownership marker changed; uninstall refused.', 'CONFIG', 8);
    await fs.rm(data.app, { recursive: true });
  } else if (data.platform === 'linux' && data.file === path.join(os.homedir(), '.local', 'share', 'applications', 'sharx.desktop')) {
    if (!(await readOptional(data.file))?.includes('# Sharx managed handler')) throw new SharxError('Desktop handler changed; uninstall refused.', 'CONFIG', 8);
    if (data.previous) await run('xdg-mime', ['default', data.previous, 'x-scheme-handler/sharx']);
    await fs.unlink(data.file);
  } else throw new SharxError('Invalid protocol registration metadata.', 'CONFIG', 8);
  await fs.unlink(marker);
}
