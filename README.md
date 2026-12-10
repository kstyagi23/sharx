<p align="center">
  <img src="site/favicon.svg" width="64" height="64" alt="">
</p>

<h1 align="center">Sharx</h1>

<p align="center">
  <strong>Your servers. A name away.</strong><br>
  A secure, scriptable SSH workspace for Windows, macOS and Linux.
</p>

<p align="center">
  <a href="https://kstyagi23.github.io/sharx/">Website</a> ·
  <a href="docs/usage.md">User guide</a> ·
  <a href="SECURITY.md">Security</a> ·
  <a href="CONTRIBUTING.md">Development</a>
</p>

---

Save a server once. Connect by name, run remote commands, move files and open tunnels without retyping its details.

```sh
sharx add
sharx connect production
sharx exec production -- uptime
sharx cp ./app.log production:/tmp/app.log
sharx tunnel production -L 8080:localhost:80
```

Run **`sharx`** on its own for a searchable server picker, ranked by recent use.

## Get started

Requires **Node.js 22+** and Git. Bun is only needed to build standalone executables.

```sh
git clone https://github.com/kstyagi23/sharx.git
cd sharx
npm ci
npm run build
node dist/index.js regpath add
```

Keep the checkout in a stable location. Open a **new terminal**, then run:

```sh
sharx add
sharx connect production
```

Registration is per user and does not require administrator access. `sharx regpath remove` reverses it without deleting your profiles.

Sharx tests the connection before saving. Verify an unfamiliar host fingerprint through an independent channel before accepting it. On systems without an available OS keychain, you will be asked to create a master password.

**Prefer an executable?** Build your platform with `npm run build:binary` using Bun 1.4.2+. Files land in `dist/binaries/` with SHA-256 checksums. See the [installation guide](docs/usage.md#standalone-executables) for all targets and setup.

> Sharx is not currently published to npm, and a public binary release is not assumed. The source installation above works without either.

## Built for daily use

| Task | Command |
| --- | --- |
| Pick a saved server | `sharx` |
| List production servers | `sharx list --tag production` |
| Inspect a profile, without secrets | `sharx show production` |
| Update a saved server | `sharx edit production` |
| Check connectivity | `sharx test production` |
| Check your fleet | `sharx doctor --concurrency 5` |
| Review recent connections | `sharx history` |
| Open the local, read-only dashboard | `sharx dashboard --open` |
| Import existing SSH aliases | `sharx import-ssh-config` |

### More than a server picker

- **SSH, SFTP and forwarding:** streamed execution, recursive copies, local/reverse/SOCKS5 tunnels and multi-hop jump hosts.
- **Credentials stay local:** an AES-256-GCM registry, OS keychain integration and strict host-key checking.
- **Script-friendly:** JSON output, meaningful exit codes, tags, shell completions and explicit hooks.
- **Bring your tools:** SSH agent, environment, 1Password, Bitwarden and HashiCorp Vault references.
- **Share profiles, not passwords:** reviewed team exports and explicit Git sync.

Windows, macOS and Linux support the core CLI. Native OpenSSH multiplexing is **Linux/macOS only**. Android/Termux is an untested Node.js option; there are no Android or iOS standalone builds.

## Find your way

| Resource | What's inside |
| --- | --- |
| [User guide](docs/usage.md) | Installation, commands, credentials, tunnels and team setup |
| [Security model](SECURITY.md) | Encryption, trust decisions, backups and security boundaries |
| [Architecture](docs/architecture.md) | Modules, storage and connection lifecycle |
| [Plugin API](docs/plugins.md) | Explicitly trusted JavaScript hooks |
| [Validation status](docs/status.md) | What is tested and what still needs platform validation |
| [Contributing](CONTRIBUTING.md) | Local checks, repository structure and manual releases |
| [Site setup](site/README.md) | Previewing and maintaining GitHub Pages |

## Develop

```sh
npm ci
npm run dev -- --help
npm run check
```

`check` runs type checks, tests, the Node build, compiled CLI smoke tests and the Pages build. Tests use isolated local fixtures, not production servers or cloud accounts.

The repository has **no GitHub Actions workflow files**. GitHub Pages publishes the committed `docs/` site from `main`; rebuild it before pushing site or documentation changes.

## License

No open-source license has been selected. The package remains **`UNLICENSED`**; public source availability does not grant reuse rights.
