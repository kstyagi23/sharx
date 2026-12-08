#!/usr/bin/env node
import { Command, CommanderError, InvalidArgumentError } from 'commander';
import { password, input } from '@inquirer/prompts';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { Registry } from './config.js';
import { Output } from './output.js';
import { SharxError, messageOf } from './errors.js';
import { nameSchema, publicServer, hookEvents, type HookEvent } from './types.js';
import { approve, pickServer, requireTerminal, saveProfile } from './profiles.js';
import { withConnection } from './operations.js';
import { endpoint, execCommand, createInteractiveSession, testConnection, type ConnectionOptions } from './ssh.js';
import { TunnelManager, parseForward, parseDynamic, requireSafeBind } from './tunnels.js';
import { copy, parseCopyPath } from './transfer.js';
import { mux, persistentConnect, requireMuxSupport } from './mux.js';
import { completion } from './completion.js';
import { importSSHConfig, exportSSHConfig } from './ssh-config.js';
import { scanCloud } from './cloud.js';
import { teamExport, teamImport, teamInit, teamSync } from './team.js';
import { parseSecretRef } from './secrets.js';
import { atomicWrite, expandPath, safeDisplay, shellQuote, stdinText } from './utils.js';
import { checkServers } from './health.js';
import { startDashboard } from './dashboard.js';
import { openBrowser, parseConnectURI, launchTerminal, installProtocol, uninstallProtocol } from './protocol.js';
import { registerPath } from './regpath.js';

export const VERSION = '2.0.0';
type GlobalOptions = { home?: string; json?: boolean; quiet?: boolean; yes?: boolean; acceptNew?: boolean; hooks?: boolean };
function globals(command: Command): GlobalOptions {
  const lineage: Command[] = [];
  for (let cursor: Command | null = command; cursor; cursor = cursor.parent) lineage.unshift(cursor);
  const result: Record<string, unknown> = {};
  for (const item of lineage) for (const key of ['home', 'json', 'quiet', 'yes', 'acceptNew', 'hooks']) {
    const value = item.getOptionValue(key);
    if (value !== undefined && (item.getOptionValueSource(key) !== 'default' || result[key] === undefined)) result[key] = value;
  }
  return result;
}
function integer(value: string, min: number, max: number): number {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(number) || number < min || number > max) throw new InvalidArgumentError(`Use an integer between ${min} and ${max}.`);
  return number;
}
const port = (value: string) => integer(value, 1, 65535);
const listenPort = (value: string) => integer(value, 0, 65535);
const timeout = (value: string) => integer(value, 1, 300);
const collect = (value: string, previous: string[]) => [...previous, value];
function profileFlags(command: Command): Command {
  return command.option('--host <host>', 'IP address or hostname').option('-p, --port <port>', 'SSH port', port)
    .option('-u, --username <user>', 'SSH username').option('--auth <type>', 'password, key or agent')
    .option('-i, --key <file>', 'Private key file').option('--secret <reference>', 'env:, op://, bw:, vault: credential reference')
    .option('--passphrase-secret <reference>', 'Reference to the key passphrase').option('--password-stdin', 'Read SSH password from stdin')
    .option('--passphrase-stdin', 'Read key passphrase from stdin').option('--no-save-password', 'Do not save credentials entered in this command')
    .option('--tags <tags>', 'Comma-separated tags').option('--jump <name>', 'Registered jump host (none to clear)')
    .option('--description <text>', 'Profile description').option('--startup <command>', 'Trusted command sent to the remote shell (none to clear)')
    .option('--timeout <seconds>', 'Connection timeout', timeout).option('--skip-test', 'Explicitly save without verifying a connection')
    .option('--replace', 'Explicitly replace a conflicting profile');
}

export function createCLI(): Command {
  const program = new Command().name('sharx').description('Secure, scriptable SSH workspace').version(VERSION)
    .enablePositionalOptions().allowExcessArguments().option('--home <directory>', 'Registry directory (default: SHARX_HOME or ~/.sharx)')
    .option('--json', 'Machine-readable output; no interactive prompts').option('-q, --quiet', 'Suppress informational output')
    .option('-y, --yes', 'Approve requested local changes (never bypass host-key checks)')
    .option('--accept-new', 'Trust previously unseen host keys; changed keys are always rejected')
    .option('--no-hooks', 'Disable all local hooks and plugins for this operation').exitOverride()
    .configureOutput({ writeErr: () => {} });
  const context = (command: Command) => {
    const options = globals(command);
    const registry = new Registry({ home: options.home, interactive: !options.json });
    const output = new Output(options.json, options.quiet);
    const connection: ConnectionOptions & { noHooks?: boolean } = {
      acceptNew: options.acceptNew, interactive: !options.json, noHooks: options.hooks === false,
    };
    return { registry, output, options, connection };
  };
  const connect = async (name: string | undefined, command: Command): Promise<void> => {
    const { registry, output, connection } = context(command);
    if (output.json) throw new SharxError('Interactive connect does not support --json. Use sharx --json exec instead.', 'USAGE', 2);
    name ??= await pickServer(registry);
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new SharxError('Interactive connect requires a terminal. Use sharx exec for scripts.', 'USAGE', 2);
    if (command.opts().mux) {
      process.exitCode = await persistentConnect(registry, output, name, connection, command.opts().startup);
      return;
    }
    process.exitCode = await withConnection(registry, output, name, 'connect', connection,
      (conn, signal) => createInteractiveSession(conn, command.opts().startup ?? conn.profile.startup, signal));
  };
  program.action(async () => {
    if (program.args.length) throw new SharxError(`Unknown command '${program.args[0]}'. Run sharx help.`, 'UNKNOWN_COMMAND', 2);
    if (program.opts().json) {
      const { registry, output } = context(program);
      output.data(Object.entries((await registry.read()).servers).map(([name, server]) => ({ name, ...publicServer(server) })));
      return;
    }
    if (!process.stdin.isTTY) { program.outputHelp(); return; }
    await connect(undefined, program);
  });
  profileFlags(program.command('add [name]').description('Register and verify a server'))
    .action(async (name, opts, command) => {
      const { registry, output, connection } = context(command);
      await saveProfile(registry, output, name, opts, connection);
    });
  profileFlags(program.command('edit <name>').description('Update a saved profile'))
    .action(async (name, opts, command) => {
      const { registry, output, connection } = context(command);
      await saveProfile(registry, output, name, opts, connection, name);
    });
  program.command('rename <name> <new-name>').description('Rename a profile and update jump-host references')
    .action(async (name, newName, _opts, command) => {
      const { registry, output } = context(command);
      await registry.put(newName, await registry.get(name), { oldName: name });
      output.success(`Renamed '${name}' to '${newName}'.`, { name: newName });
    });
  program.command('connect [name]').alias('c').description('Connect, or search interactively')
    .option('--mux', 'Reuse a native OpenSSH ControlMaster (Linux/macOS, key/agent only)')
    .option('--startup <command>', 'Run a trusted command in the interactive remote shell')
    .action(async (name, _opts, command) => connect(name, command));
  program.command('list').alias('ls').description('List saved profiles').option('--tag <tag>', 'Filter by tag')
    .action(async (opts, command) => {
      const { registry, output } = context(command);
      const entries = Object.entries((await registry.read()).servers).filter(([, s]) => !opts.tag || s.tags.includes(opts.tag));
      if (output.json) output.data(entries.map(([name, server]) => ({ name, ...publicServer(server) })));
      else if (!entries.length) output.success('No matching servers. Run sharx add.');
      else output.table(['NAME', 'ADDRESS', 'AUTH', 'JUMP', 'TAGS'], entries.map(([name, s]) => [name, `${s.username}@${s.host}:${s.port}`, s.authType, s.jump ?? '—', s.tags.join(', ')]));
    });
  program.command('show <name>').description('Show profile metadata (never secrets)')
    .action(async (name, _opts, command) => {
      const { registry, output } = context(command);
      const server = await registry.get(name), safe = { name, ...publicServer(server) };
      if (output.json) output.data(safe); else output.table(['FIELD', 'VALUE'], Object.entries(safe).map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : value]));
    });
  program.command('remove <name>').alias('rm').description('Remove a profile and unused local credentials')
    .action(async (name, _opts, command) => {
      const { registry, output, options } = context(command);
      await registry.get(name); await approve(`Remove '${name}'?`, options.yes, !output.json); await registry.remove(name);
      output.success(`Removed '${name}'.`, { removed: name });
    });
  const doctor = async (command: Command, only?: string) => {
    const { registry, output, connection } = context(command);
    await registry.read(); // Unlock before drawing a spinner.
    const results = await output.progress('Checking SSH connections', () => checkServers(registry, {
      ...connection, name: only, tag: command.opts().tag, concurrency: command.opts().concurrency,
    }));
    if (output.json) output.data(results);
    else if (!results.length) output.success('No matching servers.');
    else output.table(['NAME', 'STATUS', 'TIME', 'DETAIL'], results.map(r => [r.name, r.ok ? 'OK' : 'FAILED', `${r.latencyMs} ms`, 'error' in r ? r.error?.message : r.fingerprint]));
    if (results.some(result => !result.ok)) process.exitCode = 5;
  };
  program.command('doctor').description('Check servers concurrently (no MFA/password prompts)')
    .option('--tag <tag>', 'Filter by tag').option('--concurrency <count>', 'Parallel checks', v => integer(v, 1, 32), 5)
    .action(async (_opts, command) => doctor(command));
  program.command('test <name>').description('Verify one server, or all')
    .action(async (name, _opts, command) => {
      if (name === 'all') { await doctor(command); return; }
      const { registry, output, connection } = context(command);
      output.info(`Testing ${name}…`);
      const result = await testConnection(registry, name, connection);
      output.success(`Connected to '${name}' in ${result.latencyMs} ms.`, { name, ok: true, ...result });
    });
  program.command('exec <name> <command...>').description('Run a remote command; use -- before remote flags').passThroughOptions()
    .option('--timeout <seconds>', 'Execution deadline (default: no deadline)', timeout)
    .action(async (name: string, words: string[], opts, command) => {
      const { registry, output, connection } = context(command);
      const tokens = words[0] === '--' ? words.slice(1) : words;
      if (!tokens.length) throw new SharxError('A remote command is required after --.', 'USAGE', 2);
      const remote = tokens.length === 1 ? tokens[0] : tokens.map(shellQuote).join(' ');
      const result = await withConnection(registry, output, name, 'exec', connection, (conn, signal) => execCommand(conn, remote, {
        stdin: !process.stdin.isTTY ? process.stdin : undefined, stdout: output.json ? undefined : process.stdout,
        stderr: output.json ? undefined : process.stderr, timeout: opts.timeout, signal,
      }));
      if (output.json) output.data({ name, ...result });
      process.exitCode = result.exitCode;
    });
  program.command('cp <source> <destination>').description('Copy via SFTP; remote paths are name:/path')
    .option('-r, --recursive', 'Copy directories (symlinks are never followed)').option('-f, --force', 'Replace regular destination files atomically')
    .option('--preserve', 'Preserve file modes and modification times')
    .action(async (source, destination, opts, command) => {
      const { registry, output, connection } = context(command);
      const from = parseCopyPath(source), to = parseCopyPath(destination);
      if (Boolean(from.server) === Boolean(to.server)) throw new SharxError('Exactly one copy path must be remote: name:/path.', 'USAGE', 2);
      const result = await withConnection(registry, output, from.server ?? to.server!, 'cp', connection,
        (conn, signal) => output.progress('Copying files', () => copy(conn, from, to, opts, signal)));
      output.success(`Copied ${result.files} file(s), ${result.bytes} bytes.`, result);
    });
  program.command('tunnel <name>').description('Foreground TCP and SOCKS5 port forwarding')
    .option('-L, --local <forward>', '[bind:]port:remote-host:port', collect, [])
    .option('-R, --remote <forward>', '[bind:]port:local-host:port', collect, [])
    .option('-D, --dynamic <forward>', '[bind:]port SOCKS5 proxy', collect, [])
    .option('--allow-remote', 'Acknowledge exposure of a non-loopback listener')
    .action(async (name, opts, command) => {
      const { registry, output, connection } = context(command);
      const local = (opts.local as string[]).map(parseForward), remote = (opts.remote as string[]).map(parseForward), dynamic = (opts.dynamic as string[]).map(parseDynamic);
      if (!local.length && !remote.length && !dynamic.length) throw new SharxError('Add at least one -L, -R or -D forward.', 'USAGE', 2);
      [...local, ...remote, ...dynamic].forEach(f => requireSafeBind(f.bind, opts.allowRemote));
      process.exitCode = await withConnection(registry, output, name, 'tunnel', connection, async (conn, signal) => {
        const tunnels = new TunnelManager(conn);
        try {
          for (const forward of local) await tunnels.local(forward);
          for (const forward of remote) await tunnels.remoteForward(forward);
          for (const forward of dynamic) await tunnels.dynamic(forward);
          if (output.json) output.data({ name, ready: true, tunnels: tunnels.info });
          else { output.table(['TYPE', 'LISTENING', 'DESTINATION'], tunnels.info.map(f => [f.type, `${f.bind}:${f.port}`, f.destination ?? 'SOCKS5'])); output.info('Tunnels ready. Press Ctrl+C to stop.'); }
          return await tunnels.wait(signal);
        } finally { await tunnels.close(); }
      });
    });
  const muxCommand = program.command('mux').description('Manage native OpenSSH persistent sessions (Linux/macOS)');
  for (const action of ['start', 'status', 'stop'] as const) muxCommand.command(`${action} <name>`).action(async (name, _opts, command) => {
    const { registry, output, connection } = context(command);
    requireMuxSupport();
    if (action === 'start') await testConnection(registry, name, connection);
    const result = await mux(registry, name, action);
    output.success(`${name}: ${result.running ? 'running' : 'stopped'}.`, { name, ...result });
    if (action === 'status' && !result.running) process.exitCode = 1;
  });
  const tags = program.command('tags').description('Manage profile groups');
  tags.command('list').action(async (_opts, command) => {
    const { registry, output } = context(command);
    const counts = new Map<string, number>();
    for (const server of Object.values((await registry.read()).servers)) for (const tag of server.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    const entries = [...counts].sort(([a], [b]) => a.localeCompare(b));
    if (output.json) output.data(entries.map(([tag, count]) => ({ tag, count }))); else output.table(['TAG', 'SERVERS'], entries);
  });
  for (const action of ['add', 'remove'] as const) tags.command(`${action} <name> <tags>`).action(async (name, value: string, _opts, command) => {
    const { registry, output } = context(command);
    const added = value.split(',').map(v => nameSchema.parse(v.trim()));
    await registry.get(name);
    const data = await registry.transaction(data => {
      const current = data.servers[name].tags;
      data.servers[name].tags = action === 'add' ? [...new Set([...current, ...added])] : current.filter(t => !added.includes(t));
    });
    output.success(`Tags updated for '${name}'.`, { name, tags: data.servers[name].tags });
  });
  program.command('history').description('Recent connection metadata (commands/secrets are not recorded)')
    .option('--limit <count>', 'Number of entries', v => integer(v, 1, 1000), 20).option('--clear', 'Clear local history')
    .action(async (opts, command) => {
      const { registry, output, options } = context(command);
      if (opts.clear) { await approve('Clear all connection history?', options.yes, !output.json); await registry.transaction(d => { d.history = []; }); output.success('History cleared.'); return; }
      const entries = (await registry.read()).history.slice(-opts.limit).reverse();
      if (output.json) output.data(entries);
      else output.table(['SERVER', 'OPERATION', 'STARTED', 'STATUS', 'DURATION'], entries.map(h => [h.name, h.operation, h.startedAt, h.success ? 'OK' : 'FAILED', `${h.durationMs} ms`]));
    });
  const knownHosts = program.command('known-hosts').description('Inspect and explicitly reset trusted fingerprints');
  knownHosts.command('list').action(async (_opts, command) => {
    const { registry, output } = context(command);
    const entries = Object.entries((await registry.read()).knownHosts);
    if (output.json) output.data(entries.map(([host, key]) => ({ host, fingerprint: key.fingerprint, type: key.type })));
    else output.table(['HOST', 'TYPE', 'FINGERPRINT'], entries.map(([host, key]) => [host, key.type, key.fingerprint]));
  });
  knownHosts.command('forget <name>').action(async (name, _opts, command) => {
    const { registry, output, options } = context(command);
    const host = endpoint(await registry.get(name));
    await approve(`Forget the trusted key for ${host}? Verify the replacement with its administrator before reconnecting.`, options.yes, !output.json);
    await registry.transaction(d => { delete d.knownHosts[host]; }); output.success(`Forgot ${host}.`, { forgotten: host });
  });
  const secrets = program.command('secret').description('Bind credentials; secret values are never printed');
  secrets.command('set <name>').option('--passphrase', 'Bind a private-key passphrase').option('--stdin', 'Read value from stdin')
    .option('--ref <reference>', 'Use an external provider instead of storing a value')
    .action(async (name, opts, command) => {
      const { registry, output } = context(command);
      const profile = await registry.get(name);
      if (opts.passphrase ? profile.authType !== 'key' : profile.authType !== 'password') throw new SharxError('Credential type does not match profile authentication.', 'USAGE', 2);
      if (opts.stdin && opts.ref) throw new SharxError('Choose --stdin or --ref.', 'USAGE', 2);
      let reference;
      if (opts.ref) reference = parseSecretRef(opts.ref);
      else {
        if (!opts.stdin && output.json) throw new SharxError('Use --stdin or --ref to set a credential in JSON mode.', 'USAGE', 2);
        if (!opts.stdin) requireTerminal('Use --stdin or --ref to set credentials without a terminal.');
        const value = opts.stdin ? await stdinText() : await password({ message: opts.passphrase ? 'Key passphrase' : 'SSH password', mask: true });
        reference = await registry.storeSecret(value);
      }
      if (opts.passphrase) profile.passphraseSecret = reference; else profile.secret = reference;
      await registry.put(name, profile, { oldName: name });
      output.success(`Credential bound for '${name}'.`, { name, provider: reference.provider, passphrase: Boolean(opts.passphrase) });
    });
  secrets.command('clear <name>').option('--passphrase', 'Clear the key passphrase reference').action(async (name, opts, command) => {
    const { registry, output, options } = context(command);
    const profile = await registry.get(name);
    await approve(`Clear the ${opts.passphrase ? 'passphrase' : 'password'} binding for '${name}'?`, options.yes, !output.json);
    if (opts.passphrase) delete profile.passphraseSecret; else delete profile.secret;
    await registry.put(name, profile, { oldName: name }); output.success('Credential binding cleared.');
  });
  const vault = program.command('vault').description('Encrypted registry administration');
  vault.command('status').action(async (_opts, command) => {
    const { registry, output } = context(command);
    const status = await registry.status();
    if (output.json) output.data(status); else output.table(['FIELD', 'VALUE'], Object.entries(status));
  });
  vault.command('migrate').description('Initialize encryption or replace the legacy plaintext registry safely').action(async (_opts, command) => {
    const { registry, output } = context(command);
    await registry.migrate(); output.success('Registry encrypted. Legacy plaintext was replaced without leaving a plaintext backup.');
  });
  const hooks = program.command('hook').description('Configure explicit trusted local shell hooks');
  hooks.command('set <event> [name]').option('--command <command>', 'Trusted local shell command').action(async (event, name, opts, command) => {
    const { registry, output, options } = context(command);
    if (!(hookEvents as readonly string[]).includes(event)) throw new SharxError(`Events: ${hookEvents.join(', ')}`, 'USAGE', 2);
    if (name) await registry.get(name);
    if (!opts.command && output.json) throw new SharxError('Supply --command to set a hook in JSON mode.', 'USAGE', 2);
    if (!opts.command) requireTerminal();
    const value = opts.command ?? await input({ message: 'Trusted local command' });
    await approve('This hook will run local code with your user permissions. Approve?', options.yes, !output.json);
    await registry.transaction(d => { (name ? d.servers[name].hooks : d.hooks)[event as HookEvent] = value; });
    output.success('Hook saved.', { event, name: name ?? 'global' });
  });
  hooks.command('remove <event> [name]').action(async (event, name, _opts, command) => {
    const { registry, output } = context(command);
    if (!(hookEvents as readonly string[]).includes(event)) throw new SharxError('Unknown hook event.', 'USAGE', 2);
    if (name) await registry.get(name);
    await registry.transaction(d => { delete (name ? d.servers[name].hooks : d.hooks)[event as HookEvent]; });
    output.success('Hook removed.');
  });
  hooks.command('list [name]').action(async (name, _opts, command) => {
    const { registry, output } = context(command);
    const data = await registry.read(), selected = name ? (await registry.get(name)).hooks : data.hooks;
    if (output.json) output.data(selected); else output.table(['EVENT', 'COMMAND'], Object.entries(selected));
  });
  const plugins = program.command('plugin').description('Explicitly approve self-contained JavaScript plugins');
  plugins.command('add <file>').option('--name <name>', 'Plugin identifier').action(async (file, opts, command) => {
    const { registry, output, options } = context(command);
    const id = nameSchema.parse(opts.name ?? path.basename(file).replace(/\.[^.]+$/, ''));
    const bytes = await fs.readFile(expandPath(file));
    if (bytes.length > 1024 * 1024) throw new SharxError('Plugin exceeds 1 MiB.', 'PLUGIN', 8);
    if ((await registry.read()).plugins.some(p => p.id === id)) throw new SharxError(`Plugin '${id}' is already installed. Remove it before replacement.`, 'CONFLICT', 2);
    const hash = createHash('sha256').update(bytes).digest('hex'), filename = `${id}-${hash.slice(0, 12)}.mjs`;
    await approve(`Plugin '${id}' will execute local code with full user permissions. SHA256 ${hash}. Approve?`, options.yes, !output.json);
    await atomicWrite(path.join(registry.home, 'plugins', filename), bytes);
    await registry.transaction(d => { d.plugins.push({ id, file: filename, sha256: hash }); });
    output.success(`Approved plugin '${id}'.`, { id, sha256: hash });
  });
  plugins.command('remove <name>').action(async (name, _opts, command) => {
    const { registry, output, options } = context(command);
    const plugin = (await registry.read()).plugins.find(p => p.id === name);
    if (!plugin) throw new SharxError('Plugin not found.', 'NOT_FOUND', 4);
    await approve(`Remove plugin '${name}'?`, options.yes, !output.json);
    await registry.transaction(d => { d.plugins = d.plugins.filter(p => p.id !== name); });
    if (path.basename(plugin.file) === plugin.file) await fs.unlink(path.join(registry.home, 'plugins', plugin.file)).catch(() => {});
    output.success(`Removed plugin '${name}'.`);
  });
  plugins.command('list').action(async (_opts, command) => {
    const { registry, output } = context(command);
    const data = (await registry.read()).plugins;
    if (output.json) output.data(data); else output.table(['PLUGIN', 'APPROVED SHA256'], data.map(p => [p.id, p.sha256]));
  });
  program.command('import-ssh-config [file]').description('Import concrete SSH aliases, inheritance and Includes')
    .option('--replace', 'Replace existing profiles explicitly').action(async (file, opts, command) => {
      const { registry, output } = context(command);
      const result = await importSSHConfig(file ?? path.join(os.homedir(), '.ssh', 'config'), (await registry.read()).servers);
      const imported: string[] = [], skipped: string[] = [];
      await registry.transaction(data => {
        for (const [name, server] of Object.entries(result.servers)) {
          if (Object.hasOwn(data.servers, name) && !opts.replace) skipped.push(name);
          else { data.servers[name] = server; imported.push(name); }
        }
      });
      if (output.json) output.data({ imported, skipped, warnings: result.warnings });
      else { output.success(`Imported ${imported.length} profile(s); ${skipped.length} existing profile(s) skipped.`); result.warnings.forEach(w => output.info(w)); }
    });
  program.command('export-ssh-config [file]').description('Export profiles without passwords or executable hooks')
    .option('--force', 'Replace the specified destination file').action(async (file, opts, command) => {
      const { registry, output } = context(command);
      const text = exportSSHConfig((await registry.read()).servers);
      if (file) {
        const target = expandPath(file);
        if (!opts.force && await fs.lstat(target).catch(() => undefined)) throw new SharxError('Export destination exists. Use --force explicitly.', 'CONFLICT', 2);
        await atomicWrite(target, text); output.success(`Exported ${target}.`, { file: target });
      } else if (output.json) output.data({ config: text }); else process.stdout.write(text);
    });
  const scan = program.command('scan').description('Discover servers through authenticated official cloud CLIs (read-only by default)');
  for (const provider of ['aws', 'gcp'] as const) scan.command(provider).option('--region <region>', 'AWS region')
    .option('--profile <profile>', 'AWS CLI profile').option('--project <project>', 'GCP project')
    .option('-u, --username <user>', 'SSH username', provider === 'aws' ? 'ec2-user' : os.userInfo().username)
    .option('-i, --key <file>', 'Key file (otherwise use SSH agent)').option('--private', 'Use private rather than public IPs')
    .option('--include-stopped', 'Include stopped instances').option('--save', 'Save discovered profiles')
    .option('--replace', 'Replace colliding names explicitly').action(async (opts, command) => {
      const { registry, output } = context(command);
      const result = await output.progress(`Discovering ${provider} servers`, () => scanCloud(provider, opts));
      const saved: string[] = [], skipped: string[] = [];
      if (opts.save) await registry.transaction(d => {
        for (const [name, server] of Object.entries(result.servers)) {
          if (Object.hasOwn(d.servers, name) && !opts.replace) skipped.push(name);
          else { d.servers[name] = server; saved.push(name); }
        }
      });
      if (output.json) output.data({ servers: Object.entries(result.servers).map(([name, server]) => ({ name, ...publicServer(server) })), saved, skipped, warnings: result.warnings });
      else { output.table(['NAME', 'HOST', 'USER'], Object.entries(result.servers).map(([name, s]) => [name, s.host, s.username])); output.info(`Saved ${saved.length}; skipped ${skipped.length}. Use --save to register discoveries.`); result.warnings.forEach(w => output.info(w)); }
    });
  const team = program.command('team').description('Safe credential-free team registries and explicit git synchronization');
  team.command('export <file>').option('--force', 'Replace an existing team file').action(async (file, opts, command) => {
    const { registry, output } = context(command), target = expandPath(file);
    if (!opts.force && await fs.lstat(target).catch(() => undefined)) throw new SharxError('Team destination exists. Use --force.', 'CONFLICT', 2);
    await teamExport(registry, target); output.success(`Exported team registry to ${target}.`, { file: target });
  });
  team.command('import <file>').option('--replace', 'Update existing profiles while preserving local credential bindings').action(async (file, opts, command) => {
    const { registry, output } = context(command);
    const imported = await teamImport(registry, expandPath(file), opts.replace); output.success(`Imported ${imported.length} team profile(s).`, { imported });
  });
  team.command('init <directory>').option('--remote <url>', 'Set an origin remote (no push)').action(async (directory, opts, command) => {
    const { registry, output } = context(command);
    await teamInit(registry, expandPath(directory), opts.remote); output.success('Team repository initialized. Review sharx.json before committing it.');
  });
  team.command('sync <directory>').option('--pull', 'Pull fast-forward only, then import').option('--push', 'Export, commit sharx.json only, and push')
    .option('--replace', 'Apply team updates to existing local profiles').action(async (directory, opts, command) => {
      const { registry, output, options } = context(command);
      if (opts.push) await approve('Export profiles, commit sharx.json and push to the configured remote?', options.yes, !output.json);
      const imported = await teamSync(registry, expandPath(directory), opts); output.success('Team sync complete.', { imported, pushed: Boolean(opts.push) });
    });
  program.command('dashboard').description('Serve a token-protected, read-only localhost dashboard')
    .option('--port <port>', 'Local HTTP port (0 chooses an available port)', listenPort, 0).option('--open', 'Open the dashboard in your default browser')
    .option('--check', 'Explicitly run one set of SSH health probes before serving')
    .action(async (opts, command) => {
      const { registry, output, connection } = context(command);
      await registry.read();
      const health = opts.check ? await output.progress('Checking dashboard connections', () => checkServers(registry, connection)) : [];
      const dashboard = await startDashboard(registry, opts.port, health);
      try {
        output.success(`Dashboard: ${dashboard.url}\nRead-only. Press Ctrl+C to stop.`, { url: dashboard.url, readOnly: true });
        if (opts.open) await openBrowser(dashboard.url);
        await new Promise<void>((resolve, reject) => {
          const stop = () => { cleanup(); resolve(); }, fail = (error: Error) => { cleanup(); reject(error); };
          const cleanup = () => { process.off('SIGINT', stop); process.off('SIGTERM', stop); dashboard.server.off('error', fail); };
          process.once('SIGINT', stop); process.once('SIGTERM', stop); dashboard.server.once('error', fail);
        });
      } finally { await dashboard.close(); }
    });
  const regpath = program.command('regpath').description('Add or remove Sharx on your user PATH (no administrator access)');
  for (const action of ['add', 'remove'] as const) regpath.command(action)
    .description(action === 'add' ? 'Register this Sharx build on PATH' : 'Undo the managed Sharx PATH registration')
    .action(async (_opts, command) => {
      const options = globals(command), output = new Output(options.json, options.quiet);
      const result = await registerPath(action);
      const message = action === 'add'
        ? result.changed ? 'Sharx registered on your user PATH. Open a new terminal to use sharx.' : 'Sharx is already registered on your user PATH.'
        : result.changed ? 'Sharx PATH registration removed. Open a new terminal to refresh PATH.' : 'No Sharx PATH registration to remove.';
      output.success(message, result);
    });
  const protocol = program.command('protocol').description('Explicit user-level sharx: URL handler registration');
  protocol.command('install').action(async (_opts, command) => {
    const { registry, output, options } = context(command);
    await approve('Register sharx: connect links for your user account?', options.yes, !output.json);
    await installProtocol(registry); output.success('Sharx connect links are registered.');
  });
  protocol.command('uninstall').action(async (_opts, command) => {
    const { registry, output, options } = context(command);
    await approve('Remove the URL handler installed by this registry?', options.yes, !output.json);
    await uninstallProtocol(registry); output.success('Sharx URL handler removed.');
  });
  program.command('open <uri>').description('Validate and open a sharx://connect/name link').action(async (uri: string, _opts: GlobalOptions, command: Command) => {
    // Desktop protocol handlers supply exactly one URL. Reject options appended
    // after `open` so a quoted OS URL argument cannot alter the registry/trust flags.
    if (command.args.length !== 1 || command.options.some(option => command.getOptionValueSource(option.attributeName()) === 'cli')) {
      throw new SharxError('Connect links require a single URL, without appended options. Put any deliberate global options before open.', 'USAGE', 2);
    }
    if (globals(command).json) throw new SharxError('Connect links launch an interactive terminal and do not support --json.', 'USAGE', 2);
    const name = parseConnectURI(uri), { registry } = context(command);
    await registry.get(name);
    if (process.stdin.isTTY && process.stdout.isTTY) await connect(name, command); else await launchTerminal(registry, name);
  });
  program.command('completion <shell>').description('Emit bash, zsh, fish or PowerShell completion')
    .action(shell => { process.stdout.write(completion(shell)); });
  program.command('complete', { hidden: true }).description('Print cached aliases without unlocking the vault')
    .action(async (_opts, command) => {
      const { registry } = context(command);
      const names = await registry.names(); if (names.length) process.stdout.write(names.join('\n') + '\n');
    });
  program.command('version').description('Print version').action(() => console.log(`sharx ${VERSION}`));
  // Global flags work both before and after ordinary commands. exec intentionally
  // stops option parsing at the first positional argument to preserve remote flags.
  const inheritGlobals = (parent: Command) => {
    for (const child of parent.commands) {
      child.option('--home <directory>', 'Registry directory').option('--json', 'Machine-readable output')
        .option('-q, --quiet', 'Suppress informational output').option('-y, --yes', 'Approve explicit local changes')
        .option('--accept-new', 'Trust new host keys, never changed keys').option('--no-hooks', 'Disable trusted local hooks/plugins');
      inheritGlobals(child);
    }
  };
  inheritGlobals(program);
  return program;
}

export async function main(argv = process.argv): Promise<void> {
  const program = createCLI();
  try { await program.parseAsync(argv); }
  catch (error) {
    if (error instanceof CommanderError && error.exitCode === 0) return;
    const cancelled = ['ExitPromptError', 'AbortPromptError'].includes((error as Error)?.name);
    const code = cancelled ? 'CANCELLED' : error instanceof z.ZodError ? 'VALIDATION' : (error as SharxError).code ?? 'ERROR';
    const message = cancelled ? 'Cancelled.' : error instanceof z.ZodError ?
      error.issues.map(issue => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; ') : messageOf(error);
    process.exitCode = cancelled ? 130 : error instanceof z.ZodError || error instanceof CommanderError ? 2 : (error as SharxError).exitCode ?? 1;
    const delimiter = argv.indexOf('--');
    if (program.opts().json || argv.slice(0, delimiter < 0 ? undefined : delimiter).includes('--json')) console.error(JSON.stringify({ error: { code, message: safeDisplay(message) } }));
    else console.error(`sharx: ${safeDisplay(message)}`);
  }
}

// Importing the CLI in tests must not run it. Compiled Bun entrypoints use $bunfs.
if (process.argv[1] && (path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)) ||
  import.meta.url.includes('$bunfs'))) await main();
