# Architecture

Sharx is a Node.js/TypeScript ESM application with an optional Bun standalone build. There are no required native Node addons.

| Module | Responsibility |
| --- | --- |
| `index.ts` | Commander routing, global flags, output/exit contracts |
| `profiles.ts` | Interactive/flag-based onboarding, fuzzy selection, verify-before-save |
| `types.ts` | Zod schema validation, metadata redaction, jump graph validation |
| `config.ts`, `crypto.ts`, `keychain.ts` | Encrypted registry, process-locked atomic writes, native credential adapters |
| `secrets.ts` | Local/env/1Password/Bitwarden/HashiCorp Vault resolution |
| `ssh.ts` | Verified SSH handshakes, MFA/key/agent auth, jump chaining, exec and terminal lifecycle |
| `transfer.ts` | Atomic SFTP file copies and recursive directory traversal |
| `tunnels.ts` | Local/reverse TCP forwarding and fragmented SOCKS5 protocol handling |
| `mux.ts` | Restricted native OpenSSH ControlMaster adapter |
| `hooks.ts`, `operations.ts` | Approved local extension lifecycle, cleanup, bounded history |
| `health.ts` | Bounded parallel authenticated SSH health checks |
| `ssh-config.ts`, `completion.ts` | SSH import/export, safe shell completion, fuzzy ranking |
| `cloud.ts` | Read-only authenticated AWS/gcloud CLI discovery adapters |
| `team.ts` | Credential-free team format and explicit safe Git workflows |
| `dashboard.ts`, `protocol.ts` | Read-only loopback UI and validated desktop connect links |
| `regpath.ts` | Reversible per-user PATH registration, owned launchers and shell/native environment adapters |
| `output.ts`, `utils.ts`, `errors.ts` | Structured output, safe process spawning, shared utilities/errors |

## Registry lifecycle

1. Read/decrypt the existing document using `key.json`; never infer a new key for an existing encrypted registry.
2. Validate the v2 schema. On legacy access, validate and encrypt the old document without retaining a plaintext backup.
3. Serialize in-process updates and acquire `registry.lock` for cross-process writes.
4. Read the latest document under the lock, apply the mutation, and validate the jump graph.
5. Write a fresh encrypted temporary file, fsync and atomically rename it into place.
6. Refresh the alias-only completion cache. Delete obsolete keychain credentials after a successful profile commit.

Credential storage uses references, not a `password` field on profiles. A keychain-backed local reference is an opaque UUID pointing to a native item; an encrypted-vault fallback stores the value only inside the AES-GCM envelope.

## Connections

Jump chains are expanded from outer gateway to target. Each hop authenticates and verifies its own key; a `direct-tcpip` channel supplies the next hop's socket.

Interactive terminals preserve the original raw state, forward resize events, drain output before finishing, remove listeners and unpipe stdin. Exec resolves only after channel closure and uses the received exit status. Cancellation/deadlines close channels and connections.

ControlMaster is a separate native backend because ssh2 does not implement the OpenSSH control-socket protocol. It uses generated strict known-hosts/config files and never injects stored passwords into native SSH.

## External integration choices

Cloud/password-manager adapters use official CLIs rather than embedding account logins or large SDKs. Authentication/refresh/session management remains in the existing provider tools. Process calls use `cross-spawn` so npm `.cmd` wrappers work on Windows. Arbitrary provider errors are not relayed.

Plugins are trusted self-contained ESM files, not untrusted “extensions”. Team files deliberately cannot install them or enable commands. The dashboard has no write/execute API.

PATH registration is independent of vault selection. It journals ownership in `~/.sharx/regpath.json` before changes, creates a user-only launcher in `~/.sharx/bin`, and preserves unrelated configuration on removal. Windows reads/writes the raw HKCU PATH with its original registry value type and broadcasts an environment-change notification. POSIX registration uses marked, duplicate-safe shell startup blocks and preserves existing file modes and symlinks. Existing or modified launchers/blocks are never overwritten silently.

## Development

`npm ci` is authoritative. `npm run build` emits the normal Node CLI in `dist/`. `scripts/build.mjs` invokes the typed `scripts/compile.ts` Bun build driver, cross-compiles explicitly named targets, disables auto-loading adjacent dotenv/bunfig files, and streams checksum calculation. A build plugin replaces optional native addon imports with bundled throwing shims, so SSH2's pure-JS fallback cannot accidentally load a host-architecture addon or an untrusted `cpu-features` package beside a standalone executable.

`npm test` covers schemas, encryption, migration, concurrency, imports, secret/cloud adapters, team Git safety, plugin approval/tampering, dashboard boundaries, real local SSH/SFTP/TCP/agent sessions and child-process CLI behavior.

`npm run test:binary` repeats CLI integration cases against the current host's actual standalone executable. Cross-target files can be built on one machine, but executing them requires the target OS/CPU.
