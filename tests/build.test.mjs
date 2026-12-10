import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const directories = [];
const temporary = process.env.RUNNER_TEMP || path.join(os.tmpdir(), "opencode");
mkdirSync(temporary, { recursive: true });

after(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

function fixture(script) {
  const directory = mkdtempSync(path.join(temporary, "sharx-build-test-"));
  directories.push(directory);
  const folder = script === "cli.smoke.mjs" ? "tests" : "scripts";
  mkdirSync(path.join(directory, folder), { recursive: true });
  mkdirSync(path.join(directory, "dist/binaries"), { recursive: true });
  writeFileSync(path.join(directory, "package.json"), JSON.stringify({ type: "module", version: "1.2.3" }));
  const entry = path.join(directory, folder, script);
  copyFileSync(fileURLToPath(new URL(`../${folder}/${script}`, import.meta.url)), entry);
  return { directory, entry };
}

function run(entry, args = [], tag = "v1.2.3") {
  const env = { ...process.env, RELEASE_TAG: tag };
  delete env.SHARX_SMOKE_BINARY;
  const result = spawnSync(process.execPath, [entry, ...args], {
    encoding: "utf8",
    env,
    timeout: 30_000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function artifacts(directory) {
  // Deliberately tiny, synthetic fixtures: these test manifest integrity, not SSH or executable format.
  const names = [
    "sharx-windows-x64.exe",
    "sharx-linux-x64",
    "sharx-linux-arm64",
    "sharx-linux-x64-musl",
    "sharx-linux-arm64-musl",
    "sharx-darwin-x64",
    "sharx-darwin-arm64",
  ];
  const destination = path.join(directory, "dist/binaries");
  const lines = names.map((name) => {
    const content = Buffer.from(`Fixture for ${name}\n`);
    writeFileSync(path.join(destination, name), content);
    return `${createHash("sha256").update(content).digest("hex")}  ${name}`;
  });
  writeFileSync(path.join(destination, "SHA256SUMS"), `${lines.join("\n")}\n`);
  return destination;
}

test("CLI smoke tests verify version, help, and unknown-command exit codes", () => {
  const { directory, entry } = fixture("cli.smoke.mjs");
  const cli = path.join(directory, "dist/index.js");
  writeFileSync(cli, `
    const command = process.argv[2];
    if (command === "--version") console.log("1.2.3");
    else if (command === "--help") console.log("add connect list remove edit show test");
    else { console.error("Unknown command"); process.exitCode = 1; }
  `);
  let result = run(entry);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  writeFileSync(cli, 'console.log("9.9.9");');
  result = run(entry);
  assert.notEqual(result.status, 0, "Smoke tests must reject a broken CLI");
});

test("release validation accepts only a version tag matching package.json", () => {
  const { entry } = fixture("verify-release.mjs");
  assert.equal(run(entry, ["--tag-only"]).status, 0);
  for (const tag of ["v9.9.9", "main", "v1.2.3\nunexpected"]) {
    assert.notEqual(run(entry, ["--tag-only"], tag).status, 0, `Must reject ${JSON.stringify(tag)}`);
  }
});

test("release validation accepts a complete checksum manifest", () => {
  const { directory, entry } = fixture("verify-release.mjs");
  artifacts(directory);
  const result = run(entry);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Verified 7 standalone binaries/);
});

test("release validation detects modified binary content", () => {
  const { directory, entry } = fixture("verify-release.mjs");
  const destination = artifacts(directory);
  writeFileSync(path.join(destination, "sharx-linux-x64"), "Corrupted");
  const result = run(entry);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Checksum mismatch/);
});

test("release validation rejects duplicate checksums", () => {
  const { directory, entry } = fixture("verify-release.mjs");
  const destination = artifacts(directory);
  const manifest = path.join(destination, "SHA256SUMS");
  const original = readFileSync(manifest, "utf8");
  writeFileSync(manifest, `${original}${original.split("\n")[0]}\n`);
  const result = run(entry);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Duplicate checksum/);
});

test("release validation rejects missing targets", () => {
  const { directory, entry } = fixture("verify-release.mjs");
  const destination = artifacts(directory);
  const manifest = path.join(destination, "SHA256SUMS");
  const original = readFileSync(manifest, "utf8");
  writeFileSync(manifest, original.split("\n").slice(1).join("\n"));
  const result = run(entry);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Missing required standalone target/);
});

test("release validation rejects unchecked files and path traversal", () => {
  const { directory, entry } = fixture("verify-release.mjs");
  const destination = artifacts(directory);
  const extra = path.join(destination, "unexpected.txt");
  writeFileSync(extra, "Not part of the release");
  assert.match(run(entry).stderr, /Unexpected release asset/);
  rmSync(extra);
  const manifest = path.join(destination, "SHA256SUMS");
  writeFileSync(manifest, `${"0".repeat(64)}  ../sharx-linux-x64\n`);
  assert.match(run(entry).stderr, /Invalid SHA256SUMS entry/);
});
