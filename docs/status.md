# Implementation and validation

## Roadmap

All four phases have concrete implementations:

1. **Security/polish:** native keychain adapters, encrypted registry and legacy migration, strict SSH trust, SSH config import/export, four shell completions, tables/spinners.
2. **Daily driver:** interactive/fuzzy connect, exec/stdin/exit codes, recursive SFTP copy, local/remote/SOCKS5 tunnels, multi-hop bastions, native ControlMaster, tags.
3. **Automation:** JSON/exit contracts, global/profile hooks, remote startup, parallel doctor/checks, read-only AWS/GCP discovery.
4. **Team/ecosystem:** safe team files and explicit Git sync, env/1Password/Bitwarden/Vault references, token-protected local dashboard/connect links, explicit approval/hash-checked plugins.

## What is validated locally

- Node.js on Windows: type-checking and unit/CLI/integration tests.
- Native Windows Credential Manager: isolated round-trip test.
- Real local SSH: password, keyboard-interactive, encrypted private-key and agent authentication; unknown/changed host rejection; multi-hop connections.
- Real local SFTP: recursive/empty-file upload/download, metadata, conflict protection and replacement.
- Real local TCP: local, reverse and fragmented SOCKS5 forwarding.
- Terminal adapter: resize propagation, tail draining and raw-mode/listener restoration.
- Team Git safety: local temporary/bare repos, push, and unrelated staged-file refusal.
- Plugin approval/tampering and disabled hooks.
- Dashboard token, Host/Origin, method, CSP and secret-redaction boundaries.
- PATH registration: idempotence, ownership/conflict checks, shell-file preservation and launcher forwarding; Windows PATH round-trips use an isolated test registry key, never the real user PATH.
- Standalone binaries and checksum validation for the supported OS/CPU target set.

## Platform/service-specific validation still needed

- Actual Linux/macOS execution is handled by the GitHub matrix when the repository is pushed; cross-compilation alone is not an execution test.
- Native ControlMaster is tested by the POSIX suite, not on Windows.
- macOS Keychain / Linux Secret Service behavior should be verified with unlocked real desktop keyrings. Their adapters are implemented; Windows's native adapter is tested locally.
- AWS/GCP and 1Password/Bitwarden/Vault parsers/commands are fixture-tested. No production account has been used, so validate them with your own authenticated CLI sessions.
- Desktop URL registration is implemented for Windows/macOS/Linux but should be exercised on the target desktop; it is intentionally not installed during normal tests.
- PATH registration shell adapters are fixture-tested; fresh-terminal behavior and desktop environment notifications should also be checked on each target OS.
- Android/Termux is a Node runtime option, not a tested downloadable mobile binary. iOS needs a separate native application.

## Release boundary

CI/release workflows exist, but a configured GitHub remote and pushed commit/tag are needed for remote checks and publication. No provider login, production connection, system-wide install or public release is performed automatically.

Before a public launch: run the platform matrix and real-service smoke tests, select a source license, configure private security reporting, and add platform signing/notarization if you need publisher-verified downloads. Checksums currently provide integrity, not publisher identity.
