# Sharx user guide

[Project overview](../README.md) · [Security model](../SECURITY.md) · [Development](../CONTRIBUTING.md)

**A secure, scriptable SSH workspace for your terminal.**

Register a server once. Connect, execute commands, copy files, open tunnels, and share safe profiles with your team.

```sh
sharx add
sharx connect production
```

Sharx asks for a registry name, host, port, username, and password/private key. It verifies the SSH connection before saving, asks you to verify an unfamiliar host fingerprint, and stores credentials securely. `sharx` without arguments opens a searchable, recency-ranked server picker in a terminal.

## Install / develop

### Node.js distribution

Requires **Node.js 22+**. Bun is not required to run the Node distribution.

```sh
npm ci
npm run build
node dist/index.js --help

# Optional: install the local CLI into your PATH
npm link
sharx add
```

Or run the source with `npm run dev -- --help`.

For an installable Node package, run `npm pack` after building, then install the generated `sharx-2.0.0.tgz` with `npm install -g ./sharx-2.0.0.tgz` on a device with Node.js 22+.

### Standalone executables

Requires **Bun 1.4.2+** to build. Executables embed their runtime and need neither Node nor Bun on the target machine.

```sh
npm ci
npm run build:binary  # current OS/architecture
npm run build:all     # all supported targets
```

Outputs are in **`dist/binaries/`**, alongside **`SHA256SUMS`**:

| Platform | Executable |
| --- | --- |
| Windows x64 | `sharx-windows-x64.exe` |
| Windows ARM64 | `sharx-windows-arm64.exe` |
| Linux x64 / glibc | `sharx-linux-x64` |
| Linux ARM64 / glibc | `sharx-linux-arm64` |
| Linux x64 / musl (Alpine) | `sharx-linux-x64-musl` |
| Linux ARM64 / musl | `sharx-linux-arm64-musl` |
| macOS Intel | `sharx-darwin-x64` |
| macOS Apple Silicon | `sharx-darwin-arm64` |

Windows ARM64 is optional when using a Bun release without that compilation target. The tested build supports it. x64 Windows/Linux builds use Bun's baseline CPU target rather than requiring AVX2.

Verify the download checksum before using the executable, and on Unix make it executable with `chmod +x ./sharx-linux-x64` (use your platform's filename). You can register it on PATH automatically as described below, or rename it to `sharx` (`sharx.exe` on Windows) and put it in your PATH manually. `scripts/build-all.ps1` and `scripts/build-all.sh` wrap the same build script.

**Mobile limits:** Android/Termux can use the Node.js distribution with the password-protected vault. Bun does not produce Android/iOS binaries here. iOS/iPadOS do not support a normal standalone SSH CLI executable; they would need a separate native companion application. These platforms have not been device-tested.

### Register Sharx on PATH

Run the downloaded executable once by its path; it does not need to be renamed:

```powershell
# Windows PowerShell
.\sharx-windows-x64.exe regpath add
```

```sh
# Linux/macOS: use your platform's executable
./sharx-linux-x64 regpath add

# Or register the built Node.js distribution
node dist/index.js regpath add
```

Open a **new terminal**, then use `sharx` from any directory. To reverse the registration:

```sh
sharx regpath remove
```

- Registration is **per user**, without administrator access: Windows updates only the raw user PATH in `HKCU\Environment`; Linux/macOS add a marked block to the detected shell's startup files (Bash, Zsh, Fish, or POSIX sh/dash/ksh).
- A managed launcher in `~/.sharx/bin` points to this executable or Node build. Keep the original build in a stable location; to register a different build, remove the previous registration first.
- Both commands are safe to repeat; repeating `add` also configures a newly detected shell. Removal deletes only the managed launcher and Sharx's additions, preserving unrelated PATH entries and shell configuration. It does **not** uninstall Sharx, remove SSH profiles, or undo a separate `npm link`/global npm install.
- PATH registration is independent of `--home` / `SHARX_HOME` and does not unlock the SSH vault. `--json` and `--quiet` work as with other commands. Existing terminals keep their old environment; restart them after adding or removing.

## Everyday commands

```sh
sharx add
sharx connect prod
sharx connect                 # searchable picker
sharx list --tag production
sharx show prod               # metadata only; never passwords
sharx edit prod
sharx rename prod prod-web    # updates profiles that use it as a jump host
sharx remove prod-web
sharx test prod
sharx doctor --concurrency 5
sharx history
```

Flag-based registration supports scripts:

```sh
sharx add bastion --host 203.0.113.10 --username ubuntu \
  --key ~/.ssh/id_ed25519 --tags production,gateway

sharx add db --host 10.0.0.20 --username ubuntu \
  --key ~/.ssh/id_ed25519 --jump bastion --tags production,database

sharx connect db
```

Unfamiliar fingerprints still require confirmation. In non-interactive onboarding, use `--accept-new` **only after independently verifying the destination**. It never accepts a changed key. `--skip-test` explicitly saves a profile without verifying connectivity; failed tests otherwise do not save the profile.

Password flags containing literal values are intentionally not provided. Use a hidden prompt, a provider reference, or `--password-stdin` / `--passphrase-stdin`. `--no-save-password` uses entered credentials for verification but does not retain them.

## Remote commands, files, tunnels

```sh
# Put Sharx options before the registry name, and -- before remote arguments.
sharx exec prod -- uname -a
sharx --json exec prod -- "df -h && uptime"
printf 'hello\n' | sharx exec prod -- cat

sharx cp ./report.txt prod:/tmp/report.txt
sharx cp prod:/var/log/app.log ./app.log
sharx cp --recursive ./app prod:/opt/app
sharx cp --force --preserve prod:/tmp/report.txt ./report.txt

sharx tunnel prod -L 8080:localhost:80
sharx tunnel prod -R 9000:localhost:3000
sharx tunnel prod -D 1080
sharx tunnel prod -L "[::1]:8080:[::1]:80"
```

- `exec` streams stdin/stdout/stderr and returns the remote exit status. JSON mode captures stdout/stderr (16 MiB limit). `--timeout` before the registry name sets an execution deadline.
- Copies use **SFTP**, support recursive directories, preserve file modes/timestamps with `--preserve`, and stage files before renaming. Existing files require `--force`. A failed replacement never unlinks the original to fake atomicity. Some SFTP servers do not support replacing existing files atomically; those replacements fail safely. Symlinks and special files are not followed/copied.
- Exactly one copy endpoint must be remote. For remote-to-remote, use two copies.
- Tunnels run in the foreground until Ctrl+C. Port `0` selects an available listening port. Listeners default to loopback. Non-loopback binds need `--allow-remote`; remote listeners also depend on server forwarding/GatewayPorts policy. The SOCKS5 proxy has **no authentication** and should not be exposed publicly.
- Multi-hop jump chains are supported, with cycle/missing-hop validation and an eight-hop limit. SSH-agent forwarding is deliberately disabled.

### Persistent native sessions

```sh
sharx mux start prod
sharx mux status prod
sharx connect prod --mux
sharx mux stop prod
```

Native mux uses OpenSSH `ControlMaster`/`ControlPersist` on **Linux/macOS**, with strict host checking and key/agent authentication. Add encrypted private keys to `ssh-agent` first. Stored passwords/passphrases are never passed to native SSH in argv.

**Windows OpenSSH does not support ControlMaster.** Ordinary Sharx interactive sessions, exec, copies, and tunnels work on Windows; `mux` reports this platform limitation.

## Security and credentials

All registry content (profiles, fallback secrets, host keys, history, hooks, plugin approvals) is encrypted with **AES-256-GCM** in `~/.sharx/servers.json`.

- Windows: native **Credential Manager** via `CredReadW`/`CredWriteW`.
- macOS: **Keychain** via `security`.
- Linux: **Secret Service** via `secret-tool` (install `libsecret` tools and unlock the desktop keyring).
- The OS keychain stores the random master key and local SSH credentials. If an individual credential cannot fit/be saved, it falls back to the encrypted registry, not plaintext.
- Without a usable keychain, a **master password** derives the key using scrypt. There is no unprotected on-disk master-key fallback.
- For headless use, supply `SHARX_MASTER_PASSWORD` from your CI/secret manager. For a new password-backed vault, set `SHARX_KEYSTORE=password`. Never put real passwords in shell history.
- `SHARX_HOME` or `--home` selects a separate registry. `SHARX_KEYSTORE` accepts `auto`, `keychain`, or `password` for initialization; it never silently changes an existing vault's backend.
- Writes are atomic and process-locked. POSIX registry files are mode `0600`. Windows POSIX mode bits do **not** provide ACL protection; encryption and the per-user credential store provide the credential protection.
- The only unencrypted registry cache is `names.json`, containing **aliases only**, so tab completion never unlocks the vault.
- Legacy v1 plaintext registries migrate on first access or with `sharx vault migrate`. No plaintext backup is left behind. This cannot erase prior backups or recoverably wipe SSD sectors.

```sh
sharx vault status
sharx vault migrate
sharx known-hosts list
sharx known-hosts forget prod  # explicit confirmation; verify the new key first
sharx secret set prod         # hidden prompt
sharx secret set prod --stdin # pipe from your secret source
```

Back up the encrypted registry **and `key.json`**. Password-backed vaults also need their master password. Keychain-backed vaults additionally depend on the OS keychain entries: encrypted files alone are not a portable credential backup. Missing keys/corruption cause a refusal, never a reset.

### 1Password, Bitwarden, Vault, environment

```sh
sharx edit prod --auth password --secret "env:PROD_SSH_PASSWORD"
sharx secret set prod --ref "op://Infrastructure/production/password"
sharx secret set prod --ref "bw:ITEM-ID"
sharx secret set prod --ref "bw:ITEM-ID#ssh-password"
sharx secret set prod --ref "vault:secret/production#password"
sharx secret set prod --passphrase --ref "env:SSH_KEY_PASSPHRASE"
```

Log into/unlock the official `op`, `bw`, or `vault` CLI yourself first. Existing sessions/environment (for example `BW_SESSION` or `VAULT_TOKEN`) are reused. Sharx resolves references only when connecting and does not copy external values into the registry. Provider failures do not relay arbitrary provider output that might contain secrets.

## SSH config and completions

```sh
sharx import-ssh-config                    # ~/.ssh/config
sharx import-ssh-config ./ssh-config --replace
sharx export-ssh-config ./sharx-ssh-config

# Bash
source <(sharx completion bash)
# Zsh (run compinit first)
source <(sharx completion zsh)
# Fish
sharx completion fish | source
# PowerShell (add to $PROFILE if desired)
sharx completion powershell | Out-String | Invoke-Expression
```

SSH import supports concrete aliases, wildcard/default inheritance, negation, first-value precedence, quoted paths, recursive `Include` globs, and registered single-alias `ProxyJump`. Conditional `Match`, `ProxyCommand`, complex `ProxyJump` expressions, automatic forwarding, and remote commands are not executed/imported silently; warnings explain omissions. Exports contain no passwords, hooks, or private key contents.

## Automation

```sh
sharx list --json
sharx doctor --tag production --json
sharx test all --json
sharx tags list
sharx tags add prod production,web
sharx tags remove prod web
sharx history --limit 50 --json

sharx hook set pre-connect prod --command "ssh-add ~/.ssh/id_ed25519"
sharx hook set post-disconnect prod --command "echo session-ended"
sharx edit prod --startup "tmux new-session -A -s sharx"
```

Hook events: `pre-connect`, `post-connect`, `post-disconnect`, `on-error`. Without a profile name, hooks are global. Hooks are **trusted local shell commands**; `startup` is sent to the remote interactive shell. Hook environments include `SHARX_SERVER`, `SHARX_HOST`, `SHARX_USER`, `SHARX_EVENT`, and `SHARX_OPERATION`. Use `--no-hooks` for unattended operations that should not run hooks/plugins.

JSON mode suppresses CLI prompts and spinners. Provide complete flags/credentials and `--yes` for explicit local confirmations. Native OS keychains/providers still need to be unlocked. Interactive `connect` is not a JSON operation; use `exec`.

| Exit | Meaning |
| --- | --- |
| `0` | Success |
| `1` | General failure / mux not running |
| `2` | Invalid arguments, conflict, or missing explicit approval |
| `3` | Vault/credential problem |
| `4` | Profile/path not found |
| `5` | Connection, timeout, or failed health check |
| `6` | Unknown/changed SSH host key |
| `7` | Missing external dependency / unsupported native feature |
| `8` | Registry, plugin, or trust/configuration problem |
| `130` | Cancellation |

`exec` instead returns the remote process's exit code; explicit captured JSON includes it.

### Cloud discovery

```sh
sharx scan aws --profile dev --region us-east-1 --username ubuntu
sharx scan aws --profile dev --region us-east-1 --username ubuntu --save
sharx scan gcp --project my-project --username developer --save
```

Discovery uses authenticated **AWS CLI** `ec2 describe-instances` or **gcloud CLI** `compute instances list`; it never provisions or changes cloud resources. Preview is the default; only `--save` writes local profiles. `--private` selects private IPs. `--include-stopped` includes stopped instances. Existing profiles are skipped unless `--replace` is explicit. Discovery does not automatically trust/test discovered hosts.

## Team workflows

```sh
sharx team export ./sharx.json
sharx team import ./sharx.json
sharx team import ./sharx.json --replace

sharx team init ./team-servers --remote git@github.com:YOUR-ORG/servers.git
sharx team sync ./team-servers --push  # explicit approval required
sharx team sync ./team-servers --pull --replace
```

Team files contain profiles/tags and **external credential references only**. Local passwords, passphrases, keychain IDs, history, trust decisions, hooks/startup commands, and plugins are omitted. Imports reject executable content and local-secret references. Private **key contents** are never exported; key *paths*, hostnames, usernames and descriptions are metadata, so review these before sharing.

Updates preserve existing local credential bindings when appropriate. Team init requires a new/empty directory. Git pulls are fast-forward-only; pushes stage/commit **only `sharx.json`** and refuse unrelated staged files. Git credentials must already be configured; Sharx disables interactive Git credential prompts.

## Optional dashboard and plugins

```sh
sharx dashboard --open
sharx dashboard --check --open   # one explicit set of health probes
sharx protocol install          # user-level sharx://connect/NAME links
sharx protocol uninstall

sharx plugin add ./examples/audit-plugin.mjs
sharx plugin list
sharx plugin remove audit-plugin
```

The dashboard binds only to **127.0.0.1**, uses a random token in the URL fragment, validates Host/Origin, and serves a restrictive CSP. It displays sanitized metadata, recent connection/check status, and copy/connect links. It cannot execute commands, modify profiles, or access secret values. There is no automatic recurring network scan.

URL handlers require explicit installation and a stable built/installed executable. Windows opens PowerShell; macOS uses Terminal and an AppleScript application; Linux uses `x-terminal-emulator`/`xdg-mime`. Connect links accept **only an existing registry name**, never remote commands or options. Desktop-specific installation needs testing on your OS; the Windows/Linux/macOS handler implementations are provided.

Plugins are self-contained ESM JavaScript files implementing hook functions. Installation requires explicit trust approval, copies the entry file, and records its SHA-256. A modified entrypoint fails closed. Plugins have **full user permissions, not a sandbox**; dependency/FS access is inherently trusted. See [plugin API](plugins.md).

## Verification and release

```sh
npm run check            # types, tests, Node build, CLI smoke tests, Pages build
npm run build:binary
npm run test:binary      # repeat CLI integration tests against the actual executable
npm audit --audit-level=high
```

No test needs cloud credentials or accesses production servers. Native mux tests run on POSIX hosts and are skipped on Windows. Tests create/remove isolated temporary registries and a uniquely named Windows keychain test credential.

Verification and releases are run explicitly; there are no repository GitHub Actions workflows. Building locally does not publish a package or release. See [development and release checks](../CONTRIBUTING.md).

See [architecture](architecture.md), [security model](../SECURITY.md), and [implementation/validation status](status.md).

## Landing page

The [public site](https://kstyagi23.github.io/sharx/) is served by GitHub Pages. Run `npm run build:site` to refresh the published files in `docs/`, or `npm run dev:site` for a local preview. The site includes a persistent dark toggle, self-hosted fonts, copyable commands, a complete guide and SEO metadata. See [site setup](../site/README.md).

No public open-source license has been chosen yet (`UNLICENSED`); choose one before publishing source for reuse.
