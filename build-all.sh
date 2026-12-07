#!/usr/bin/env bash
# Build Sharx for all platforms
set -euo pipefail

echo "=== Building Sharx for all platforms ==="

# Windows
echo ""
echo "[1/4] Building for Windows..."
bun build ./src/index.ts --compile --outfile dist/sharx
echo "  -> dist/sharx.exe"

# Linux
echo ""
echo "[2/4] Building for Linux..."
bun build --target=bun-linux-x64-modern --compile ./src/index.ts --outfile dist/sharx-linux
echo "  -> dist/sharx-linux"

# macOS (Apple Silicon)
echo ""
echo "[3/4] Building for macOS (ARM64)..."
bun build --target=bun-darwin-arm64 --compile ./src/index.ts --outfile dist/sharx-mac-arm64
echo "  -> dist/sharx-mac-arm64"

# macOS (Intel)
echo ""
echo "[4/4] Building for macOS (x64)..."
bun build --target=bun-darwin-x64 --compile ./src/index.ts --outfile dist/sharx-mac-x64
echo "  -> dist/sharx-mac-x64"

echo ""
echo "=== All builds complete! ==="
ls -lh dist/
