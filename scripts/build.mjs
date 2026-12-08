import spawn from 'cross-spawn';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, writeFile, chmod, lstat, copyFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = path.join(root, 'dist', 'binaries');
const targets = [
  { os: 'windows', arch: 'x64', target: 'bun-windows-x64-baseline', name: 'sharx-windows-x64.exe' },
  { os: 'windows', arch: 'arm64', target: 'bun-windows-arm64', name: 'sharx-windows-arm64.exe', optional: true },
  { os: 'linux', arch: 'x64', target: 'bun-linux-x64-baseline', name: 'sharx-linux-x64' },
  { os: 'linux', arch: 'arm64', target: 'bun-linux-arm64', name: 'sharx-linux-arm64' },
  { os: 'linux', arch: 'x64', target: 'bun-linux-x64-baseline-musl', name: 'sharx-linux-x64-musl' },
  { os: 'linux', arch: 'arm64', target: 'bun-linux-arm64-musl', name: 'sharx-linux-arm64-musl' },
  { os: 'darwin', arch: 'x64', target: 'bun-darwin-x64', name: 'sharx-darwin-x64' },
  { os: 'darwin', arch: 'arm64', target: 'bun-darwin-arm64', name: 'sharx-darwin-arm64' },
];
const host = process.platform === 'win32' ? 'windows' : process.platform;
const selection = process.argv.includes('--host') ? targets.filter(t => t.os === host && t.arch === process.arch && !t.name.endsWith('-musl')) : targets;
if (!selection.length) throw new Error(`No standalone target for ${process.platform}/${process.arch}. Use the Node.js distribution.`);
const bun = process.env.SHARX_BUN ?? 'bun';
// cross-spawn respects npm-installed bun.cmd shims on Windows, unlike raw
// spawnSync("bun"), which can accidentally pick an older bun.exe later on PATH.
const version = spawn.sync(bun, ['--version'], { cwd: root, encoding: 'utf8' });
if (version.error || version.status !== 0) throw new Error('Install Bun and put it on PATH, or set SHARX_BUN to its executable.');
console.log(`Using Bun ${version.stdout.trim()}.`);
await mkdir(output, { recursive: true });
const built = [];
for (const target of selection) {
  console.log(`Building ${target.name}…`);
  const result = spawn.sync(bun, ['./scripts/compile.ts', target.target, path.join(output, target.name)], {
    cwd: root, encoding: 'utf8', env: process.env,
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) throw new Error(`Cannot run Bun. Install Bun and put it on PATH: ${result.error.message}`);
  if (result.status !== 0) {
    if (target.optional && !process.argv.includes('--host') && /invalid.*target|unsupported.*target|not found|404/i.test(result.stderr ?? '')) {
      console.warn(`${target.name} is not available in this Bun release; use Node.js on Windows ARM64.`); continue;
    }
    throw new Error(`Build failed for ${target.name} (exit ${result.status}).`);
  }
  if (process.platform !== 'win32') await chmod(path.join(output, target.name), 0o755);
  built.push(target.name);
}
const files = (await readdir(output)).filter(name => targets.some(t => t.name === name)).sort();
const sums = await Promise.all(files.map(async name => {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path.join(output, name))) hash.update(chunk);
  return `${hash.digest('hex')}  ${name}`;
}));
await writeFile(path.join(output, 'SHA256SUMS'), sums.join('\n') + '\n');
// Refresh original v1 build filenames only when those generated files already
// exist. Never follow an alias symlink or create extra release assets.
const aliases = {
  'sharx-windows-x64.exe': 'sharx.exe',
  'sharx-linux-x64': 'sharx-linux',
  'sharx-darwin-x64': 'sharx-mac-x64',
  'sharx-darwin-arm64': 'sharx-mac-arm64',
};
for (const name of built) {
  const alias = aliases[name];
  if (!alias) continue;
  const destination = path.join(root, 'dist', alias);
  const existing = await lstat(destination).catch(() => undefined);
  if (!existing?.isFile() || existing.isSymbolicLink()) continue;
  await copyFile(path.join(output, name), destination).catch(() => {
    console.warn(`Could not refresh legacy dist/${alias}; use dist/binaries/${name} instead.`);
  });
}
console.log(`Built ${built.length} executable(s) in dist/binaries/. SHA256SUMS updated.`);
