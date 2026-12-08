import { spawnSync } from 'node:child_process';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const os = process.platform === 'win32' ? 'windows' : process.platform;
const executable = process.env.SHARX_TEST_BINARY ?? path.join(root, 'dist', 'binaries', `sharx-${os}-${process.arch}${os === 'windows' ? '.exe' : ''}`);
await access(executable);
const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', 'tests/cli.test.ts'], {
  cwd: root, stdio: 'inherit', env: { ...process.env, SHARX_TEST_BINARY: executable },
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
