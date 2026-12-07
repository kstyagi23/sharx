#!/usr/bin/env bun
import { input, password, select, confirm } from '@inquirer/prompts';
import * as config from './config';
import type { ServerConfig } from './config';
import { testConnection, createInteractiveSession } from './ssh';

// ---------------------------------------------------------------------------
// ANSI helpers  (zero-dependency coloured output)
// ---------------------------------------------------------------------------

const C = {
  green:  (s: string) => `\x1b[32m${s}\x1b[0m`,
  red:    (s: string) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  cyan:   (s: string) => `\x1b[36m${s}\x1b[0m`,
  dim:    (s: string) => `\x1b[2m${s}\x1b[0m`,
  bold:   (s: string) => `\x1b[1m${s}\x1b[0m`,
};

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

function showHelp(): void {
  console.log(`\n  ${C.bold('Sharx')} — SSH connection manager\n`);
  console.log(`  ${C.cyan('sharx add')}           ${C.dim('Add a new SSH server')}`);
  console.log(`  ${C.cyan('sharx connect')} <name> ${C.dim('Connect to a server')}`);
  console.log(`  ${C.cyan('sharx list')}          ${C.dim('List all servers')}`);
  console.log(`  ${C.cyan('sharx remove')} <name>  ${C.dim('Remove a server')}`);
  console.log(`  ${C.cyan('sharx edit')} <name>    ${C.dim('Edit a server')}`);
  console.log(`  ${C.cyan('sharx show')} <name>    ${C.dim('Show server details')}`);
  console.log(`  ${C.cyan('sharx test')} <name>    ${C.dim('Test connection')}`);
  console.log(`  ${C.cyan('sharx help')}          ${C.dim('Show this help')}`);
  console.log(`  ${C.cyan('sharx version')}       ${C.dim('Show version')}\n`);
}

// ---------------------------------------------------------------------------
// Command: add
// ---------------------------------------------------------------------------

async function cmdAdd(): Promise<void> {
  console.log(`\n  ${C.bold('Add a new SSH server')}\n`);

  const name = await input({
    message: 'Server name',
    validate: (v) => (v.trim().length > 0 ? true : 'Name is required'),
  });

  const host = await input({
    message: 'Host (IP or domain)',
    validate: (v) => (v.trim().length > 0 ? true : 'Host is required'),
  });

  const port = await input({
    message: 'Port',
    default: '22',
    validate: (v) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 && n <= 65535 ? true : 'Invalid port';
    },
  });

  const username = await input({
    message: 'Username',
    validate: (v) => (v.trim().length > 0 ? true : 'Username is required'),
  });

  const authType = await select<'password' | 'key'>({
    message: 'Authentication type',
    choices: [
      { value: 'password', name: 'Password' },
      { value: 'key',      name: 'SSH key file' },
    ],
  });

  let password: string | undefined;
  let keyPath: string | undefined;

  if (authType === 'password') {
    password = await password({
      message: 'Password',
      mask: true,
      validate: (v) => (v.length > 0 ? true : 'Password is required'),
    });
  } else {
    keyPath = await input({
      message: 'SSH key path',
      default: '~/.ssh/id_rsa',
      validate: (v) => (v.trim().length > 0 ? true : 'Key path is required'),
    });
  }

  const server: ServerConfig = {
    host: host.trim(),
    port,
    username: username.trim(),
    authType,
    password,
    keyPath,
  };

  // --- test connection ---
  const shouldTest = await confirm({
    message: 'Test connection before saving?',
    default: true,
  });

  if (shouldTest) {
    process.stdout.write(`  ${C.dim('Testing connection…')} `);
    try {
      await testConnection(server);
      console.log(C.green('✓'));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.log(C.red('✗'));
      console.log(`  ${C.red(`Connection failed: ${msg}`)}`);

      const saveAnyway = await confirm({
        message: 'Save anyway?',
        default: false,
      });
      if (!saveAnyway) {
        console.log(`  ${C.yellow('Aborted.')}\n`);
        return;
      }
    }
  }

  await config.set(name.trim(), server);
  console.log(`  ${C.green(`✓ Server '${name.trim()}' saved.`)}\n`);
}

// ---------------------------------------------------------------------------
// Command: connect
// ---------------------------------------------------------------------------

async function cmdConnect(name: string): Promise<void> {
  const server = await config.get(name);
  if (!server) {
    console.error(`  ${C.red(`Server '${name}' not found.`)}`);
    process.exit(1);
  }

  console.log(`\n  ${C.bold(`Connecting to '${name}'…`)}`);
  try {
    await createInteractiveSession(server);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`\n  ${C.red(`Connection error: ${msg}`)}`);
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// Command: list
// ---------------------------------------------------------------------------

async function cmdList(): Promise<void> {
  const entries = await config.getAllEntries();

  if (entries.length === 0) {
    console.log(`\n  ${C.yellow('No servers configured.')}`);
    console.log(`  ${C.dim('Use')} ${C.cyan('sharx add')} ${C.dim('to add one.')}\n`);
    return;
  }

  console.log(`\n  ${C.bold('Configured servers')}\n`);
  for (const [name, srv] of entries) {
    const auth = srv.authType === 'password' ? 'pwd' : 'key';
    console.log(`  ${C.cyan(name.padEnd(20))} ${C.dim(`${srv.username}@${srv.host}:${srv.port} [${auth}]`)}`);
  }
  console.log();
}

// ---------------------------------------------------------------------------
// Command: remove
// ---------------------------------------------------------------------------

async function cmdRemove(name: string): Promise<void> {
  const server = await config.get(name);
  if (!server) {
    console.error(`  ${C.red(`Server '${name}' not found.`)}`);
    process.exit(1);
  }

  const ok = await confirm({
    message: `Remove '${name}'?`,
    default: false,
  });

  if (!ok) {
    console.log(`  ${C.yellow('Cancelled.')}\n`);
    return;
  }

  await config.remove(name);
  console.log(`  ${C.green(`✓ Removed '${name}'.`)}\n`);
}

// ---------------------------------------------------------------------------
// Command: edit
// ---------------------------------------------------------------------------

async function cmdEdit(name: string): Promise<void> {
  const existing = await config.get(name);
  if (!existing) {
    console.error(`  ${C.red(`Server '${name}' not found.`)}`);
    process.exit(1);
  }

  console.log(`\n  ${C.bold(`Editing '${name}'`)}\n`);

  // Fields that CAN be renamed — we need a new key name
  const newName = await input({
    message: 'Server name',
    default: name,
    validate: (v) => (v.trim().length > 0 ? true : 'Name is required'),
  });

  const host = await input({
    message: 'Host',
    default: existing.host,
    validate: (v) => (v.trim().length > 0 ? true : 'Host is required'),
  });

  const port = await input({
    message: 'Port',
    default: existing.port,
    validate: (v) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 && n <= 65535 ? true : 'Invalid port';
    },
  });

  const username = await input({
    message: 'Username',
    default: existing.username,
    validate: (v) => (v.trim().length > 0 ? true : 'Username is required'),
  });

  const authType = await select<'password' | 'key'>({
    message: 'Authentication type',
    default: existing.authType,
    choices: [
      { value: 'password', name: 'Password' },
      { value: 'key', name: 'SSH key file' },
    ],
  });

  let password: string | undefined;
  let keyPath: string | undefined;

  if (authType === 'password') {
    password = await password({
      message: 'Password (leave empty to keep current)',
      mask: true,
    });
    if (!password) password = existing.password;
  } else {
    keyPath = await input({
      message: 'SSH key path',
      default: existing.keyPath || '~/.ssh/id_rsa',
      validate: (v) => (v.trim().length > 0 ? true : 'Key path is required'),
    });
  }

  const updated: ServerConfig = {
    host: host.trim(),
    port,
    username: username.trim(),
    authType,
    password,
    keyPath,
  };

  // Test if user wants
  const shouldTest = await confirm({
    message: 'Test connection before saving?',
    default: true,
  });

  if (shouldTest) {
    process.stdout.write(`  ${C.dim('Testing connection…')} `);
    try {
      await testConnection(updated);
      console.log(C.green('✓'));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.log(C.red('✗'));
      console.log(`  ${C.red(`Connection failed: ${msg}`)}`);

      const saveAnyway = await confirm({
        message: 'Save anyway?',
        default: false,
      });
      if (!saveAnyway) {
        console.log(`  ${C.yellow('Aborted.')}\n`);
        return;
      }
    }
  }

  // If name changed, remove old key first
  if (newName.trim() !== name) {
    await config.remove(name);
  }

  await config.set(newName.trim(), updated);
  console.log(`  ${C.green(`✓ Server '${newName.trim()}' saved.`)}\n`);
}

// ---------------------------------------------------------------------------
// Command: show
// ---------------------------------------------------------------------------

async function cmdShow(name: string): Promise<void> {
  const server = await config.get(name);
  if (!server) {
    console.error(`  ${C.red(`Server '${name}' not found.`)}`);
    process.exit(1);
  }

  console.log(`\n  ${C.bold(name)}`);
  console.log(`  ${C.dim('─'.repeat(40))}`);
  console.log(`  Host:     ${server.host}`);
  console.log(`  Port:     ${server.port}`);
  console.log(`  Username: ${server.username}`);
  console.log(`  Auth:     ${server.authType === 'password' ? 'Password' : 'SSH Key'}`);
  if (server.authType === 'password') {
    console.log(`  Password: ${server.password ? '********' : '(not set)'}`);
  } else {
    console.log(`  Key file: ${server.keyPath || '(not set)'}`);
  }
  console.log();
}

// ---------------------------------------------------------------------------
// Command: test
// ---------------------------------------------------------------------------

async function cmdTest(name: string): Promise<void> {
  const server = await config.get(name);
  if (!server) {
    console.error(`  ${C.red(`Server '${name}' not found.`)}`);
    process.exit(1);
  }

  process.stdout.write(`  ${C.dim(`Testing connection to '${name}'…`)} `);
  try {
    await testConnection(server);
    console.log(C.green('✓'));
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.log(C.red('✗'));
    console.error(`  ${C.red(msg)}`);
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// CLI router
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const cmd = process.argv[2]?.toLowerCase();
  const arg = process.argv[3];

  switch (cmd) {
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      showHelp();
      break;

    case 'version':
    case '--version':
    case '-v':
      console.log(`sharx v${'1.0.0'}`);
      break;

    case 'add':
      await cmdAdd();
      break;

    case 'connect':
      if (!arg) {
        console.error(`  ${C.red('Usage:')} sharx connect ${C.dim('<name>')}`);
        process.exit(1);
      }
      await cmdConnect(arg);
      break;

    case 'list':
    case 'ls':
      await cmdList();
      break;

    case 'remove':
    case 'rm':
      if (!arg) {
        console.error(`  ${C.red('Usage:')} sharx remove ${C.dim('<name>')}`);
        process.exit(1);
      }
      await cmdRemove(arg);
      break;

    case 'edit':
      if (!arg) {
        console.error(`  ${C.red('Usage:')} sharx edit ${C.dim('<name>')}`);
        process.exit(1);
      }
      await cmdEdit(arg);
      break;

    case 'show':
      if (!arg) {
        console.error(`  ${C.red('Usage:')} sharx show ${C.dim('<name>')}`);
        process.exit(1);
      }
      await cmdShow(arg);
      break;

    case 'test':
      if (!arg) {
        console.error(`  ${C.red('Usage:')} sharx test ${C.dim('<name>')}`);
        process.exit(1);
      }
      await cmdTest(arg);
      break;

    default:
      console.error(`  ${C.red(`Unknown command: '${cmd}'`)}`);
      showHelp();
      process.exit(1);
  }
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`\n  ${C.red(`Error: ${msg}`)}\n`);
  process.exit(1);
});
