import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const { version } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const binary = process.env.SHARX_SMOKE_BINARY;

function run(...args) {
  const result = spawnSync(
    binary || process.execPath,
    binary ? args : [path.join(root, "dist/index.js"), ...args],
    {
      cwd: root,
      encoding: "utf8",
      timeout: 15_000,
      env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
    },
  );
  assert.ifError(result.error);
  assert.equal(result.signal, null, "CLI must exit normally, not be killed");
  return result;
}

test("the built CLI reports the packaged version", () => {
  const result = run("--version");
  assert.equal(result.status, 0, result.stderr);
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  assert.match(result.stdout.trim(), new RegExp(`(?:^|\\s)v?${escaped}(?=\\s|$)`));
});

test("the built CLI exposes the core commands without prompting", () => {
  const result = run("--help");
  assert.equal(result.status, 0, result.stderr);
  for (const command of ["add", "connect", "list", "remove", "edit", "show", "test"]) {
    assert.match(result.stdout, new RegExp(`\\b${command}\\b`));
  }
});

test("unknown commands fail with a useful error", () => {
  const result = run("__sharx_smoke_unknown_command__");
  assert.notEqual(result.status, 0, "Unknown commands must not succeed");
  assert.match(result.stderr, /unknown command/i);
});
