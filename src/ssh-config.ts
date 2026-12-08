import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { serverSchema, nameSchema, type ServerConfig } from './types.js';
import { expandPath } from './utils.js';
import { SharxError } from './errors.js';

type Block = { patterns: string[]; values: Record<string, string[]> };
export type ImportResult = { servers: Record<string, ServerConfig>; warnings: string[] };
export function tokenize(line: string): string[] {
  const result: string[] = [];
  let current = '', quote = '', active = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '\\' && i + 1 < line.length && /[\s"'#\\]/.test(line[i + 1])) {
      current += line[++i]; active = true;
    } else if (quote) {
      if (char === quote) quote = ''; else current += char;
    } else if (char === '"' || char === "'") { quote = char; active = true; }
    else if (char === '#') break;
    else if (/\s/.test(char)) { if (active) result.push(current); current = ''; active = false; }
    else { current += char; active = true; }
  }
  if (quote) throw new SharxError('Unclosed quote in SSH config.', 'CONFIG', 8);
  if (active) result.push(current);
  if (result[0]?.includes('=')) {
    const index = result[0].indexOf('=');
    result.splice(0, 1, result[0].slice(0, index), result[0].slice(index + 1));
  } else if (result[1] === '=') result.splice(1, 1);
  return result;
}
function patternRegex(pattern: string): RegExp {
  return new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
}
function matches(patterns: string[], name: string): boolean {
  if (patterns.filter(p => p.startsWith('!')).some(p => patternRegex(p.slice(1)).test(name))) return false;
  return patterns.filter(p => !p.startsWith('!')).some(p => patternRegex(p).test(name));
}
async function expandGlob(value: string): Promise<string[]> {
  const absolute = expandPath(value);
  const parsed = path.parse(absolute);
  let roots = [parsed.root];
  for (const piece of absolute.slice(parsed.root.length).split(/[/\\]/).filter(Boolean)) {
    if (/[*?]/.test(piece)) {
      const next: string[] = [];
      for (const root of roots) {
        for (const name of await fs.readdir(root).catch(() => [])) if (patternRegex(piece).test(name)) next.push(path.join(root, name));
      }
      roots = next;
    } else roots = roots.map(root => path.join(root, piece));
  }
  return roots.sort();
}
async function configLines(file: string, base: string, stack: string[] = []): Promise<string[]> {
  const real = await fs.realpath(file);
  if (stack.includes(real) || stack.length >= 16) throw new SharxError('Recursive or deeply nested Include in SSH config.', 'CONFIG', 8);
  const stat = await fs.stat(real);
  if (stat.size > 1024 * 1024) throw new SharxError('SSH config file exceeds 1 MiB.', 'CONFIG', 8);
  const result: string[] = [];
  for (const line of (await fs.readFile(real, 'utf8')).split(/\r?\n/)) {
    const tokens = tokenize(line);
    if (tokens[0]?.toLowerCase() === 'include') {
      for (const include of tokens.slice(1)) {
        const target = include.startsWith('~') || path.isAbsolute(include) ? include : path.join(base, include);
        for (const included of await expandGlob(target)) {
          if ((await fs.stat(included).catch(() => undefined))?.isFile()) result.push(...await configLines(included, base, [...stack, real]));
        }
      }
    } else result.push(line);
    if (result.length > 20000) throw new SharxError('Expanded SSH config is too large.', 'CONFIG', 8);
  }
  return result;
}
export function parseSSHConfig(text: string, existing: Record<string, ServerConfig> = {}): ImportResult {
  const warnings: string[] = [];
  const blocks: Block[] = [{ patterns: ['*'], values: {} }];
  let block = blocks[0], matchSection = false;
  for (const line of text.split(/\r?\n/)) {
    const [rawKey, ...values] = tokenize(line);
    if (!rawKey) continue;
    const key = rawKey.toLowerCase();
    if (key === 'host') { block = { patterns: values, values: {} }; blocks.push(block); matchSection = false; }
    else if (key === 'match') { matchSection = true; warnings.push('Match sections are not imported (conditional execution is not evaluated).'); }
    else if (!matchSection && values.length && !Object.hasOwn(block.values, key)) block.values[key] = values;
  }
  const aliases = [...new Set(blocks.flatMap(b => b.patterns).filter(p => !/[!*?]/.test(p)))];
  const servers: Record<string, ServerConfig> = {};
  for (const alias of aliases) {
    if (!nameSchema.safeParse(alias).success) { warnings.push(`Skipped unsupported registry name '${alias}'.`); continue; }
    const values: Record<string, string[]> = {};
    for (const entry of blocks) if (matches(entry.patterns, alias)) {
      for (const [key, value] of Object.entries(entry.values)) if (!Object.hasOwn(values, key)) values[key] = value;
    }
    const host = values.hostname?.[0] ?? alias;
    const username = values.user?.[0] ?? os.userInfo().username;
    const port = Number(values.port?.[0] ?? 22);
    const keyPath = values.identityfile?.[0];
    const expandedKey = keyPath?.replace(/%([dhrpn%])/g, (_all, key: string) => ({
      d: os.homedir(), h: host, r: username, p: String(port), n: alias, '%': '%',
    }[key]!));
    const parsed = serverSchema.safeParse({ host, port, username, authType: keyPath && keyPath !== 'none' ? 'key' : 'agent',
      keyPath: keyPath && keyPath !== 'none' ? expandedKey : undefined });
    if (!parsed.success) { warnings.push(`Skipped '${alias}': invalid host, port, user or key file.`); continue; }
    servers[alias] = parsed.data;
    if (values.proxycommand) warnings.push(`${alias}: ProxyCommand is ignored; use a registered ProxyJump instead.`);
    for (const option of ['localforward', 'remoteforward', 'dynamicforward', 'remotecommand', 'forwardagent']) {
      if (values[option]) warnings.push(`${alias}: ${option} is not automatically enabled; configure it explicitly in Sharx.`);
    }
    const jump = values.proxyjump?.[0];
    if (jump && jump !== 'none') {
      if (nameSchema.safeParse(jump).success) servers[alias].jump = jump;
      else warnings.push(`${alias}: complex ProxyJump '${jump}' is not imported; register its hops explicitly.`);
    }
  }
  for (const [name, server] of Object.entries(servers)) if (server.jump && !Object.hasOwn(servers, server.jump) && !Object.hasOwn(existing, server.jump)) {
    warnings.push(`${name}: jump host '${server.jump}' is not registered; profile skipped.`);
    delete servers[name];
  }
  return { servers, warnings: [...new Set(warnings)] };
}
export async function importSSHConfig(file: string, existing: Record<string, ServerConfig> = {}): Promise<ImportResult> {
  const absolute = expandPath(file);
  return parseSSHConfig((await configLines(absolute, path.dirname(absolute))).join('\n'), existing);
}
export function sshQuote(value: string): string {
  if (/[\r\n\x00]/.test(value)) throw new SharxError('Unsafe value in SSH export.', 'CONFIG', 8);
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}
export function exportSSHConfig(servers: Record<string, ServerConfig>, knownHostsFile?: string): string {
  const lines = ['# Generated by Sharx. Contains no passwords, hooks, or private key contents.', ''];
  for (const [name, server] of Object.entries(servers).sort(([a], [b]) => a.localeCompare(b))) {
    nameSchema.parse(name);
    lines.push(`Host ${name}`, `  HostName ${sshQuote(server.host)}`, `  User ${sshQuote(server.username)}`, `  Port ${server.port}`);
    if (server.keyPath) lines.push(`  IdentityFile ${sshQuote(expandPath(server.keyPath))}`, '  IdentitiesOnly yes');
    if (server.jump) lines.push(`  ProxyJump ${server.jump}`);
    lines.push('  StrictHostKeyChecking yes');
    if (knownHostsFile) lines.push(`  UserKnownHostsFile ${sshQuote(knownHostsFile)}`);
    lines.push('');
  }
  return lines.join('\n');
}
