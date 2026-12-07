# Sharx — Cross-platform SSH connection manager

A lightweight CLI tool to manage and connect to SSH servers.
Save server profiles and connect with a single command.

## Quick start

```bash
# Download the binary for your platform from the releases, or build from source

# Add a server (interactive prompts)
sharx add

# Connect to a saved server
sharx connect myserver

# List all saved servers
sharx list

# Show server details
sharx show myserver
```

## Commands

| Command                 | Description                        |
|-------------------------|------------------------------------|
| `sharx add`             | Add a new SSH server interactively |
| `sharx connect <name>`  | Connect to a server                |
| `sharx list`            | List all configured servers        |
| `sharx remove <name>`   | Remove a server                    |
| `sharx edit <name>`     | Edit a server's configuration      |
| `sharx show <name>`     | Show server details                |
| `sharx test <name>`     | Test a connection without opening  |
| `sharx help`            | Show usage help                    |
| `sharx version`         | Show version                       |

## Configuration

Servers are stored in `~/.sharx/servers.json`. The file is only readable/writable
by the owner (permissions `600`).

### Authentication

- **Password** — SSH password authentication
- **SSH Key** — Private key file authentication (supports passphrase-protected keys)

When connecting, the `add` and `edit` commands test the connection before saving.

## Building from source

### Prerequisites

- [Bun](https://bun.sh) v1.2+

### One-shot build

```bash
# Windows
bun build ./src/index.ts --compile --outfile dist/sharx

# Linux
bun build --target=bun-linux-x64-modern --compile ./src/index.ts --outfile dist/sharx-linux

# macOS (Apple Silicon)
bun build --target=bun-darwin-arm64 --compile ./src/index.ts --outfile dist/sharx-mac-arm64

# macOS (Intel)
bun build --target=bun-darwin-x64 --compile ./src/index.ts --outfile dist/sharx-mac-x64
```

Or use the build script:

```bash
# On Windows
.\build-all.ps1

# On Linux/macOS
chmod +x build-all.sh
./build-all.sh
```

### Run without building

```bash
bun run src/index.ts help
```

## Project structure

```
sharx/
├── src/
│   ├── index.ts      # CLI entry point and command routing
│   ├── config.ts     # Configuration file management
│   └── ssh.ts        # SSH client operations
├── dist/             # Compiled binaries (after build)
├── package.json
├── tsconfig.json
└── README.md
```
