import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const { version } = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const tag = process.env.RELEASE_TAG ?? `v${version}`;
assert.equal(typeof tag, "string", "RELEASE_TAG is required");
assert.match(tag, /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/);
assert.equal(tag, `v${version}`, "The release tag must match package.json exactly");
assert.ok(
  process.argv.length === 2 || (process.argv.length === 3 && process.argv[2] === "--tag-only"),
  "Usage: node scripts/verify-release.mjs [--tag-only]",
);

if (process.argv[2] === "--tag-only") {
  console.log(`Release tag ${tag} matches package version ${version}.`);
} else {
  const directory = path.join(root, "dist/binaries");
  const required = [
    "sharx-windows-x64.exe",
    "sharx-linux-x64",
    "sharx-linux-arm64",
    "sharx-linux-x64-musl",
    "sharx-linux-arm64-musl",
    "sharx-darwin-x64",
    "sharx-darwin-arm64",
  ];
  // Windows ARM64 is included only when the pinned Bun version supports it.
  const allowed = new Set([...required, "sharx-windows-arm64.exe"]);
  const entries = await readdir(directory, { withFileTypes: true });
  const binaries = entries.filter((entry) => entry.name !== "SHA256SUMS");
  for (const entry of entries) {
    assert.ok(entry.isFile(), `Release assets must be regular files: ${entry.name}`);
    assert.ok(
      entry.name === "SHA256SUMS" || allowed.has(entry.name),
      `Unexpected release asset: ${entry.name}`,
    );
  }

  const manifest = await readFile(path.join(directory, "SHA256SUMS"), "utf8");
  const checksums = new Map();
  for (const line of manifest.trim().split(/\r?\n/)) {
    const match = /^([a-f0-9]{64}) {2}(sharx-[a-z0-9.-]+)$/.exec(line);
    assert.ok(match, `Invalid SHA256SUMS entry: ${line}`);
    const [, checksum, name] = match;
    assert.ok(allowed.has(name), `Unexpected checksum filename: ${name}`);
    assert.ok(!checksums.has(name), `Duplicate checksum filename: ${name}`);
    checksums.set(name, checksum);
  }
  for (const name of required) {
    assert.ok(checksums.has(name), `Missing required standalone target: ${name}`);
  }
  assert.equal(checksums.size, binaries.length, "Every binary must appear exactly once in SHA256SUMS");

  for (const { name } of binaries) {
    assert.ok(checksums.has(name), `No checksum for ${name}`);
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of createReadStream(path.join(directory, name))) {
      size += chunk.length;
      hash.update(chunk);
    }
    assert.ok(size > 0, `Empty release binary: ${name}`);
    assert.equal(hash.digest("hex"), checksums.get(name), `Checksum mismatch for ${name}`);
  }
  console.log(`Verified ${checksums.size} standalone binaries for ${tag}.`);
}
