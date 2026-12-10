# Contributing to Sharx

Keep changes small, tested and explicit about their security boundaries. Start with the [user guide](docs/usage.md), [architecture](docs/architecture.md) and [security model](SECURITY.md).

## Local setup

Use Node.js 22+ and the committed npm lockfile:

```sh
npm ci
npm run dev -- --help
npm run check
```

`npm run check` runs type checks, the full test suite, the Node CLI build, compiled CLI smoke tests and the static site build. It does not register PATH, install a URL handler, connect to production, publish a release or push Git changes.

Useful individual commands:

| Command | Purpose |
| --- | --- |
| `npm run typecheck` | Check application, test and Bun build-driver types |
| `npm test` | Unit, local SSH/SFTP/TCP, CLI, site and build-script tests |
| `npm run build` | Compile the Node distribution into `dist/` |
| `npm run test:smoke` | Check the compiled Node CLI after building |
| `npm run build:binary` | Build the current OS/CPU executable with Bun |
| `npm run test:binary` | Exercise the actual standalone executable |
| `npm run build:all` | Cross-compile all supported executable targets |
| `npm run dev:site` | Build and serve a loopback-only site preview |
| `npm run setup:pages` | Configure GitHub Pages once; requires repository admin access |
| `npm audit --audit-level=high` | Check dependency vulnerabilities |

## Repository structure

```text
.github/       Issue/PR templates and npm dependency updates; no workflows
docs/          Authored Markdown guides + generated GitHub Pages site
examples/      Safe team configuration and plugin examples
scripts/       Build, verification, preview and Pages setup tools
site/          Landing-page templates, styles, scripts and artwork
src/           TypeScript SSH application
tests/         Unit, integration, site and maintenance-tool tests
dist/          Local CLI/executable build outputs; ignored by Git
```

The Markdown files in `docs/` are source documents. Its HTML, `assets/`, sitemap and other published files are generated. Edit `site/`, the Markdown guides, `SECURITY.md` or this file, then run `npm run build:site`. **Do not hand-edit the generated site.**

## Before opening a pull request

1. Run `npm ci` if dependencies changed, then `npm run check`.
2. Add regression tests for behavior changes. Never put real credentials, hosts, private keys or provider tokens in fixtures.
3. Update the relevant documentation and include the rebuilt `docs/` files.
4. Review `git diff --check` and the actual diff. Do not commit local registries, `.env` files, package archives or executables.
5. Describe user-visible changes, checks performed and any platform limitations.

Use the surrounding ESM/TypeScript patterns. Avoid silently relaxing host verification, overwrite protections, plugin approvals or credential handling.

## Test boundaries

Tests use temporary registries, local SSH/SFTP/TCP servers, synthetic provider responses and temporary Git repositories. Windows native tests create an isolated Credential Manager item and a separate test registry key, then clean them up.

POSIX-only cases are skipped on Windows. Cross-compiling a Linux or macOS executable does not prove it runs there. Run the checks on the target OS before claiming platform validation. See [validation status](docs/status.md).

## Manual releases

There is no tag-triggered release automation. A pushed tag alone does not publish binaries.

1. Choose a release version, update `package.json` and `package-lock.json`, and run `npm run check`.
2. With Bun 1.4.2+, run `npm run build:all`. Execute `npm run test:binary` on each available target OS/CPU.
3. Validate the complete manifest with `npm run verify:release`. It rejects missing targets, unchecked assets, duplicate filenames and checksum mismatches.
4. If distributing the Node package, run `npm pack --pack-destination dist`.
5. Create a reviewed version tag and publish the matching `dist/binaries/` files plus `SHA256SUMS` through GitHub Releases. Upload the Node tarball only if intended.
6. For site download links, set `SHARX_DOWNLOAD_BASE` to that release's actual asset directory, rebuild the site, review the links and commit the result.

Checksums establish integrity, not publisher identity. Signing/notarization, a source license and real platform/service checks remain separate release decisions.

## Publishing the website

GitHub Pages serves **`main` → `/docs`**. It automatically deploys committed site changes when they are pushed; it does not rebuild the source templates for you.

```sh
npm run check
git diff --check
```

Commit the reviewed source and generated files together, then push to `main`. Site publishing needs no custom workflow, hosting token in the repository, or scheduled job. See [site setup](site/README.md) for the one-time configuration and preview options.
