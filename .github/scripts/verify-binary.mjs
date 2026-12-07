import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const platform = { win32: "windows", linux: "linux", darwin: "darwin" }[process.platform];
assert.ok(platform, `Unsupported CI platform: ${process.platform}`);
assert.ok(["x64", "arm64"].includes(process.arch), `Unsupported CI architecture: ${process.arch}`);

const extension = process.platform === "win32" ? ".exe" : "";
const binary = path.join(root, "dist/binaries", `sharx-${platform}-${process.arch}${extension}`);
assert.ok(statSync(binary).isFile(), `Missing native executable: ${binary}`);

const result = spawnSync(process.execPath, ["--test", ".github/scripts/cli-smoke.test.mjs"], {
  cwd: root,
  env: { ...process.env, SHARX_SMOKE_BINARY: binary },
  stdio: "inherit",
  timeout: 60_000,
});
assert.ifError(result.error);
assert.equal(result.signal, null, "Native smoke tests must exit normally");
process.exitCode = result.status ?? 1;
