#!/usr/bin/env pwsh
# Build Sharx for all platforms
$ErrorActionPreference = "Stop"

Write-Host "=== Building Sharx for all platforms ===" -ForegroundColor Cyan

# Windows
Write-Host "`n[1/4] Building for Windows..." -ForegroundColor Yellow
bun build ./src/index.ts --compile --outfile dist/sharx
Write-Host "  -> dist/sharx.exe" -ForegroundColor Green

# Linux
Write-Host "`n[2/4] Building for Linux..." -ForegroundColor Yellow
bun build --target=bun-linux-x64-modern --compile ./src/index.ts --outfile dist/sharx-linux
Write-Host "  -> dist/sharx-linux" -ForegroundColor Green

# macOS (Apple Silicon)
Write-Host "`n[3/4] Building for macOS (ARM64)..." -ForegroundColor Yellow
bun build --target=bun-darwin-arm64 --compile ./src/index.ts --outfile dist/sharx-mac-arm64
Write-Host "  -> dist/sharx-mac-arm64" -ForegroundColor Green

# macOS (Intel)
Write-Host "`n[4/4] Building for macOS (x64)..." -ForegroundColor Yellow
bun build --target=bun-darwin-x64 --compile ./src/index.ts --outfile dist/sharx-mac-x64
Write-Host "  -> dist/sharx-mac-x64" -ForegroundColor Green

Write-Host "`n=== All builds complete! ===" -ForegroundColor Cyan
Get-ChildItem dist | Format-Table Name, Length
