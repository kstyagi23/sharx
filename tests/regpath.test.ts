import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import spawn from 'cross-spawn';
import { registerPath, pathLauncher, type RegPathOptions } from '../src/regpath.js';
import { run } from '../src/utils.js';
import { temporary } from './helpers.js';

async function fixture(t: TestContext, platform: NodeJS.Platform = 'linux'): Promise<RegPathOptions & { home: string; command: string[] }> {
  const home = await temporary(); t.after(() => fs.rm(home, { recursive: true, force: true }));
  const entry = path.join(home, "fixture's ! %SHARX_TEST_PERCENT% (Ж &).mjs");
  await fs.writeFile(entry, 'import { unlinkSync } from "node:fs"; console.log(JSON.stringify(process.argv.slice(2))); if (process.env.SHARX_FIXTURE_DELETE) unlinkSync(process.env.SHARX_FIXTURE_DELETE); process.exitCode = Number(process.env.SHARX_FIXTURE_EXIT ?? 0);\n');
  return { home, platform, command: [process.execPath, entry], env: { ...process.env, SHELL: '/bin/bash', ZDOTDIR: undefined, XDG_CONFIG_HOME: undefined } };
}
const markerAt = (home: string) => path.join(home, '.sharx', 'regpath.json');
const launcherAt = (home: string, windows = false) => path.join(home, '.sharx', 'bin', windows ? 'sharx.cmd' : 'sharx');
const missing = async (file: string) => assert.equal(await fs.lstat(file).catch(() => undefined), undefined);

type UserPath = { value: string | null; kind: 'String' | 'ExpandString' };
function windowsStore(initial: UserPath) {
  let current = { ...initial };
  const calls: Array<{ operation: string; expected?: UserPath; next?: UserPath }> = [];
  let conflict = false;
  const runner: typeof run = async (file, args, options) => {
    assert.match(file, /powershell\.exe$/);
    assert.ok(args?.includes('-NoProfile')); assert.ok(args?.includes('-NonInteractive'));
    const script = args![args!.indexOf('-Command') + 1];
    assert.match(script, /DoNotExpandEnvironmentNames/); assert.match(script, /CurrentUser/);
    assert.match(script, /SendMessageTimeout/); assert.ok(!script.includes('LocalMachine'));
    const request = JSON.parse(options!.input!); calls.push(request);
    if (request.operation === 'read') return JSON.stringify(current);
    if (conflict) { conflict = false; current.value = (current.value ?? '') + ';C:\\Concurrent edit'; return '{"conflict":true}'; }
    assert.deepEqual(request.expected, current);
    current = { ...request.next };
    return '{"conflict":false}';
  };
  return { runner, calls, read: () => ({ ...current }), set: (value: UserPath) => { current = { ...value }; }, conflict: () => { conflict = true; } };
}

test('bash registration is idempotent, preserves existing bytes/modes and reverses only owned changes', async t => {
  const options = await fixture(t), profile = path.join(options.home, '.profile'), rc = path.join(options.home, '.bashrc');
  const original = '# existing profile\r\nexport EXISTING=kept';
  await fs.writeFile(profile, original); await fs.writeFile(rc, '# existing bashrc\n', { mode: 0o640 });
  const first = await registerPath('add', options);
  assert.equal(first.changed, true); assert.equal(first.restartRequired, true);
  assert.deepEqual(first.files, [profile, rc]);
  const registered = await fs.readFile(profile, 'utf8');
  assert.ok(registered.startsWith(original + '\r\n# >>> sharx regpath'));
  assert.ok(!registered.replace(/\r\n/g, '').includes('\n'));
  assert.match(registered, /case ":\$\{PATH-\}:"/);
  assert.equal((await registerPath('add', options)).changed, false);
  assert.equal(await fs.readFile(profile, 'utf8'), registered);
  if (process.platform !== 'win32') assert.equal((await fs.stat(rc)).mode & 0o777, 0o640);
  await fs.appendFile(rc, '# unrelated later edit\n');
  const unrelated = path.join(first.directory, 'other-tool'); await fs.writeFile(unrelated, 'keep');
  assert.equal((await registerPath('remove', options)).changed, true);
  assert.equal(await fs.readFile(profile, 'utf8'), original);
  assert.equal(await fs.readFile(rc, 'utf8'), '# existing bashrc\n# unrelated later edit\n');
  assert.equal(await fs.readFile(unrelated, 'utf8'), 'keep');
  await missing(launcherAt(options.home)); await missing(markerAt(options.home));
  assert.equal((await registerPath('remove', options)).changed, false);
});

test('removal keeps a newline between an unterminated original file and later user additions', async t => {
  const options = await fixture(t), file = path.join(options.home, '.profile');
  await fs.writeFile(file, 'export ORIGINAL=yes');
  await registerPath('add', options); await fs.appendFile(file, 'export LATER=yes\n');
  await registerPath('remove', options);
  assert.equal(await fs.readFile(file, 'utf8'), 'export ORIGINAL=yes\nexport LATER=yes\n');
});

test('bash uses existing login-file precedence without creating a shadowing .bash_profile', async t => {
  const options = await fixture(t), profile = path.join(options.home, '.profile'), login = path.join(options.home, '.bash_login');
  await fs.writeFile(profile, '# not used for login\n'); await fs.writeFile(login, '# used for login\n');
  const added = await registerPath('add', options);
  assert.equal(added.files[0], login); await missing(path.join(options.home, '.bash_profile'));
  assert.equal(await fs.readFile(profile, 'utf8'), '# not used for login\n');
  await registerPath('remove', options);
  assert.equal(await fs.readFile(login, 'utf8'), '# used for login\n');
  await missing(path.join(options.home, '.bashrc'));
});

test('zsh honors ZDOTDIR, re-registration follows shell changes, and removal cleans all recorded files', async t => {
  const options = await fixture(t, 'darwin'), dotdir = path.join(options.home, 'zsh-config');
  options.env = { ...options.env, SHELL: '/bin/zsh', ZDOTDIR: dotdir };
  const added = await registerPath('add', options);
  assert.deepEqual(added.files, [path.join(dotdir, '.zprofile'), path.join(dotdir, '.zshrc')]);
  await missing(path.join(options.home, '.zshrc'));
  const switched = { ...options, env: { ...options.env, SHELL: '/bin/bash', ZDOTDIR: undefined } };
  const repeated = await registerPath('add', switched);
  assert.deepEqual(repeated.files, [...added.files, path.join(options.home, '.profile'), path.join(options.home, '.bashrc')]);
  await registerPath('remove', switched);
  for (const file of repeated.files) await missing(file);
});

test('fish uses XDG conf.d without changing universal variables, and sh uses .profile', async t => {
  const options = await fixture(t), config = path.join(options.home, 'xdg');
  options.env = { ...options.env, SHELL: '/usr/bin/fish', XDG_CONFIG_HOME: config };
  const added = await registerPath('add', options), file = path.join(config, 'fish', 'conf.d', 'sharx.fish');
  assert.deepEqual(added.files, [file]);
  const content = await fs.readFile(file, 'utf8');
  assert.match(content, /if not contains --/); assert.match(content, /set -gx PATH/); assert.ok(!content.includes('fish_add_path'));
  await registerPath('remove', options); await missing(file);
  const relative = await registerPath('add', { ...options, env: { ...options.env, XDG_CONFIG_HOME: 'relative-config' } });
  assert.deepEqual(relative.files, [path.join(options.home, '.config', 'fish', 'conf.d', 'sharx.fish')]);
  await registerPath('remove', options);
  const sh = await registerPath('add', { ...options, env: { ...options.env, SHELL: '/bin/sh' } });
  assert.deepEqual(sh.files, [path.join(options.home, '.profile')]);
  await registerPath('remove', options);
});

test('shell startup symlinks and target permissions survive add/remove', { skip: process.platform === 'win32' }, async t => {
  const options = await fixture(t), file = path.join(options.home, '.bashrc'), target = path.join(options.home, 'dotfiles', 'bashrc');
  await fs.mkdir(path.dirname(target)); await fs.writeFile(target, '# linked user config\n', { mode: 0o640 });
  await fs.symlink(target, file);
  await registerPath('add', options); assert.equal((await fs.lstat(file)).isSymbolicLink(), true);
  await registerPath('remove', options); assert.equal((await fs.lstat(file)).isSymbolicLink(), true);
  assert.equal(await fs.readFile(target, 'utf8'), '# linked user config\n');
  assert.equal((await fs.stat(target)).mode & 0o777, 0o640);
});

test('registration refuses unrelated launchers, modified managed files and invalid metadata', async t => {
  const options = await fixture(t), launcher = launcherAt(options.home), file = path.join(options.home, '.profile');
  await fs.mkdir(path.dirname(launcher), { recursive: true }); await fs.writeFile(launcher, 'user launcher');
  await assert.rejects(registerPath('add', options), /already exists or was modified/);
  assert.equal(await fs.readFile(launcher, 'utf8'), 'user launcher'); await missing(file); await missing(markerAt(options.home));
  await fs.unlink(launcher); await registerPath('add', options);
  const script = await fs.readFile(launcher, 'utf8'), profile = await fs.readFile(file, 'utf8');
  await fs.appendFile(launcher, '# edited\n');
  await assert.rejects(registerPath('remove', options), /already exists or was modified/);
  assert.equal(await fs.readFile(file, 'utf8'), profile);
  await fs.writeFile(launcher, script);
  await fs.writeFile(file, profile.replace('export PATH=', 'export CHANGED_PATH='));
  await assert.rejects(registerPath('remove', options), /was modified/);
  await assert.rejects(registerPath('add', options), /was modified/);
  assert.equal(await fs.readFile(launcher, 'utf8'), script);
  await fs.writeFile(file, profile); await registerPath('remove', options);
  await fs.writeFile(markerAt(options.home), 'not-json');
  await assert.rejects(registerPath('remove', options), /Invalid Sharx PATH registration metadata/);
});

test('add refuses a different executable and unsupported shells without touching user configuration', async t => {
  const options = await fixture(t);
  await assert.rejects(registerPath('add', { ...options, env: { ...options.env, SHELL: '/bin/unsupported' } }), /does not support/);
  await missing(markerAt(options.home)); await missing(launcherAt(options.home));
  await registerPath('add', options);
  await assert.rejects(registerPath('add', { ...options, command: [process.execPath] }), /another executable/);
  await registerPath('remove', { ...options, command: [process.execPath] });
});

test('managed launchers forward arguments and exit statuses from any directory', async t => {
  const options = await fixture(t, process.platform);
  const launcher = launcherAt(options.home, process.platform === 'win32');
  await fs.mkdir(path.dirname(launcher), { recursive: true });
  const ascii = path.join(options.home, 'fixture.mjs'); await fs.copyFile(options.command[1], ascii);
  const args = ['version', 'two words', "a'b", 'a"b', '!literal!', '%literal%', 'Ж', '$literal', 'a&b', '(value)', 'a|b', '^', ''];
  for (const command of [options.command, [process.execPath, ascii]]) {
    await fs.writeFile(launcher, pathLauncher(command, process.platform), { mode: 0o700 });
    const invoked = spawn.sync(launcher, args, { cwd: path.dirname(options.home), env: { ...process.env, SHARX_TEST_PERCENT: 'not-the-filename' }, encoding: 'utf8' });
    assert.equal(invoked.status, 0, invoked.stderr || invoked.error?.message);
    assert.deepEqual(JSON.parse(invoked.stdout), args);
    const failed = spawn.sync(launcher, [], { env: { ...process.env, SHARX_FIXTURE_EXIT: '7' }, encoding: 'utf8' });
    assert.equal(failed.status, 7, failed.stderr || failed.error?.message);
    const removed = spawn.sync(launcher, [], {
      env: { ...process.env, ERRORLEVEL: '99', SHARX_FIXTURE_EXIT: '7', SHARX_FIXTURE_DELETE: launcher }, encoding: 'utf8',
    });
    assert.equal(removed.status, 7, removed.stderr || removed.error?.message); await missing(launcher);
  }
  assert.throws(() => pathLauncher(['relative'], process.platform), /stable, absolute/);
});

test('home directories containing the native PATH delimiter are rejected before changes', async t => {
  const options = await fixture(t, process.platform), home = path.join(options.home, `bad${path.delimiter}directory`);
  await assert.rejects(registerPath('add', { ...options, home }), /cannot be safely registered/);
  await missing(path.join(home, '.sharx'));
});

test('Unicode Windows launchers restore the caller console code page', { skip: process.platform !== 'win32' }, async t => {
  const options = await fixture(t, 'win32'), launcher = launcherAt(options.home, true);
  await fs.mkdir(path.dirname(launcher), { recursive: true }); await fs.writeFile(launcher, pathLauncher(options.command, 'win32'));
  const invoked = spawn.sync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c',
    `chcp & call "${launcher}" version & chcp`], { encoding: 'utf8' });
  assert.equal(invoked.status, 0, invoked.stderr || invoked.error?.message);
  const pages = [...invoked.stdout.matchAll(/:\s*(\d+)/g)].map(match => match[1]);
  assert.equal(pages.length, 2, invoked.stdout); assert.equal(pages[0], pages[1]);
});

test('POSIX startup blocks add one PATH entry even when sourced repeatedly or PATH is unset', { skip: process.platform === 'win32' }, async t => {
  const options = await fixture(t);
  options.home = path.join(options.home, "home's [space] $ !");
  const added = await registerPath('add', options);
  const file = added.files[0];
  const script = `. "$1"; . "$1"; printf '%s' "$PATH"`;
  const output = await run('/bin/sh', ['-c', script, 'sh', file], { env: { ...process.env, PATH: '/usr/bin:/bin' } });
  assert.equal(output, `/usr/bin:/bin:${added.directory}`);
  const unset = await run('/bin/sh', ['-c', `unset PATH; ${script}`, 'sh', file]);
  assert.equal(unset, added.directory);
  await registerPath('remove', options);
});

test('Windows preserves long raw user PATH values, expansion syntax, kind and later edits', async t => {
  const options = await fixture(t, 'win32');
  const original: UserPath = { value: '%SystemRoot%\\System32;' + 'C:\\Existing;'.repeat(120) + ';', kind: 'ExpandString' };
  const store = windowsStore(original); options.runner = store.runner;
  const added = await registerPath('add', options);
  assert.deepEqual(store.read(), { value: original.value + ';' + added.directory, kind: original.kind });
  assert.equal((await registerPath('add', options)).changed, false);
  store.set({ value: store.read().value + ';C:\\Added later', kind: 'String' });
  await registerPath('remove', options);
  assert.deepEqual(store.read(), { value: original.value + ';C:\\Added later', kind: 'String' });
  await missing(launcherAt(options.home, true)); await missing(markerAt(options.home));
});

test('Windows leaves pre-existing equivalent PATH entries untouched on remove', async t => {
  const options = await fixture(t, 'win32');
  const original: UserPath = { value: '"%SHARX_USER_HOME%\\.sharx\\bin\\";C:\\Other', kind: 'ExpandString' };
  const store = windowsStore(original); options.runner = store.runner;
  options.env = { ...options.env, SHARX_USER_HOME: options.home };
  await registerPath('add', options); await registerPath('remove', options);
  assert.deepEqual(store.read(), original); assert.ok(store.calls.every(call => call.operation === 'read'));
});

test('Windows restores missing versus empty PATH values exactly', async t => {
  for (const original of [{ value: null, kind: 'ExpandString' }, { value: '', kind: 'String' }] as UserPath[]) {
    const options = await fixture(t, 'win32'), store = windowsStore(original); options.runner = store.runner;
    await registerPath('add', options); await registerPath('remove', options);
    assert.deepEqual(store.read(), original);
  }
});

test('failed Windows updates retain ownership metadata for safe retry/removal', async t => {
  const options = await fixture(t, 'win32'), store = windowsStore({ value: 'C:\\Original', kind: 'String' });
  options.runner = store.runner; store.conflict();
  await assert.rejects(registerPath('add', options), /changed during registration/);
  assert.ok(await fs.lstat(markerAt(options.home)));
  await missing(path.join(options.home, '.sharx', 'regpath.lock'));
  await registerPath('add', options); await registerPath('remove', options);
  assert.deepEqual(store.read(), { value: 'C:\\Original;C:\\Concurrent edit', kind: 'String' });
});

test('registration preserves active/unknown locks and recovers locks belonging to exited processes', async t => {
  const options = await fixture(t), file = path.join(options.home, '.sharx', 'regpath.lock');
  await fs.mkdir(path.dirname(file), { recursive: true });
  const active = JSON.stringify({ pid: process.pid });
  await fs.writeFile(file, active); await assert.rejects(registerPath('remove', options), /Another PATH registration/);
  assert.equal(await fs.readFile(file, 'utf8'), active);
  await fs.writeFile(file, 'unknown lock'); await assert.rejects(registerPath('remove', options), /Another PATH registration/);
  assert.equal(await fs.readFile(file, 'utf8'), 'unknown lock');
  const exited = spawn.sync(process.execPath, ['-e', '']);
  assert.equal(exited.status, 0);
  await fs.writeFile(file, JSON.stringify({ pid: exited.pid }));
  assert.equal((await registerPath('remove', options)).changed, false); await missing(file);
});

test('native Windows adapter round-trips an isolated test registry value, never the actual user PATH', { skip: process.platform !== 'win32' }, async t => {
  const options = await fixture(t, 'win32'), key = `Software\\SharxTests\\RegPath-${randomUUID()}`;
  const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  t.after(() => run(powershell, ['-NoProfile', '-NonInteractive', '-Command',
    `$ErrorActionPreference='Stop';[Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree('${key}',$false)`]));
  const original = '%SystemRoot%\\System32;' + 'C:\\Existing Ж;'.repeat(100);
  await run(powershell, ['-NoProfile', '-NonInteractive', '-Command',
    `[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);$r=[Console]::In.ReadToEnd()|ConvertFrom-Json;$k=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('${key}');try{$k.SetValue('Path',$r.value,[Microsoft.Win32.RegistryValueKind]::ExpandString)}finally{$k.Dispose()}`],
  { input: JSON.stringify({ value: original }) });
  const reads: UserPath[] = [];
  options.runner = async (file, args = [], settings) => {
    const index = args.indexOf('-Command') + 1, modified = [...args];
    modified[index] = args[index]
      .replace("OpenSubKey('Environment',", `OpenSubKey('${key}',`)
      .replace("CreateSubKey('Environment')", `CreateSubKey('${key}')`)
      .replace(/\[void\]\[SharxPathBroadcast\]::SendMessageTimeout[^\n]*/, '# Do not notify the desktop during tests.');
    const output = await run(file, modified, settings);
    if (JSON.parse(settings!.input!).operation === 'read') reads.push(JSON.parse(output));
    return output;
  };
  const added = await registerPath('add', options); await registerPath('remove', options);
  assert.deepEqual(reads[0], { value: original, kind: 'ExpandString' });
  assert.deepEqual(reads[1], { value: original + ';' + added.directory, kind: 'ExpandString' });
  const restored = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command',
    `[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${key}');try{@{value=$k.GetValue('Path',$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames);kind=$k.GetValueKind('Path').ToString()}|ConvertTo-Json -Compress}finally{$k.Dispose()}`]);
  assert.deepEqual(JSON.parse(restored), { value: original, kind: 'ExpandString' });
});
