# Security model

Sharx protects credentials **at rest** and verifies the identity of saved SSH endpoints. It is not a sandbox, an authorization system, or a replacement for SSH server hardening.

## Storage

- AES-256-GCM, fresh 96-bit nonce per write, 128-bit authentication tag, and version-bound associated data.
- Random 256-bit master key stored in the per-user OS keychain, or a scrypt-derived master key (`N=32768`, `r=8`, `p=1`, 16-byte salt) when using a password-backed vault.
- Password initialization requires 12+ characters. Use a strong randomly generated master password; the length requirement is not a strength guarantee.
- The password itself and an unprotected raw key are never written to disk.
- Local SSH credentials use the native keychain where possible. Encrypted fallback entries are allowed when an individual keychain item cannot be saved.
- Atomic temporary-file writes, fsync, and a process lock avoid partial overwrites/concurrent lost updates. Unknown/live lock owners are not discarded. Stale locks are reclaimed only when their recorded process is gone.
- `names.json` exposes registry aliases only. Other plaintext metadata includes encryption backend/salt/account ID, explicitly exported team/SSH files, generated OpenSSH known-hosts/config files, installed plugin code, and protocol-handler metadata.
- POSIX files are created with owner-only permissions. On Windows, encryption and Windows Credential Manager provide credential protection, not the POSIX `mode` argument.
- Restoring encrypted files alone is insufficient for keychain-backed vaults. Back up the OS keychain separately or retain the master password for password-backed vaults. Missing master keys never cause silent re-initialization.

Keys/passwords exist in process memory during use. Environment-based credentials can be read by processes with sufficient OS permissions. A compromised account, runtime, approved plugin/hook, or SSH server is outside the protection boundary.

## SSH identity

New keys require explicit confirmation or `--accept-new`. Compare fingerprints through an independent channel before accepting them. Changed keys are always refused, including with `--yes` or `--accept-new`.

Trust is keyed by hostname and port and uses SHA-256 fingerprints of the raw SSH public host key. Jump hosts and final hosts are verified independently. DNS aliases are separate trust entries. OpenSSH's system known-hosts database is not automatically imported into this trust store.

`known-hosts forget` is an explicit reset, not an automatic repair. Never reset a changed key merely to make a warning disappear.

## Boundaries

- Tunnels are loopback-only by default. Exposed listeners require `--allow-remote`. SOCKS5 uses no client authentication.
- Team imports reject executable hooks/startup commands and local credential references. External references are resolved only during a subsequent user-requested connection.
- Team metadata can reveal infrastructure addresses, usernames, key paths and external secret identifiers. Review before committing.
- Plugins and hooks run as your user and can access files/environment/network. Their entrypoint hash detects changes, not malicious approved behavior or altered dependencies.
- Provider secrets are passed/read through stdin or environment, never secret-value argv flags. Errors do not echo arbitrary provider stdout/stderr.
- Native mux uses strict host checking, no agent forwarding, key/agent authentication and a restricted control directory. It is unavailable on Windows OpenSSH.
- The dashboard is read-only, loopback-bound, token-protected, CSP-restricted and Host/Origin-checked. Anyone with its printed token and local access can read the sanitized metadata. Do not share the token.
- URL handlers accept only `sharx://connect/NAME`, validate the alias and never accept query-string commands/options. Installation is opt-in and refuses existing handler files/registrations.
- SFTP copies do not follow symlinks/special files and reject unsafe remote filenames. Transfers stage files, but recursive copies are not atomic transactions across a whole directory.

## Migration

The original v1 registry stored plaintext passwords and did not verify host keys. First access migrates valid legacy records into the encrypted format. Malformed legacy data fails before overwriting it.

Replacing a plaintext file does not erase backups, snapshots, journaled copies or SSD blocks. Rotate passwords if legacy files may have been exposed. SSH trust must be established afresh.

## Reporting

Do not put passwords, key contents, decrypted registries, provider tokens or dashboard access tokens in public issues. Share redacted reproduction steps and the output of `sharx version` / `sharx vault status`. A private reporting channel should be configured before public distribution.
