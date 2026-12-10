$ErrorActionPreference = 'Stop'
Push-Location (Join-Path $PSScriptRoot '..')
try {
  node scripts/build.mjs @args
  if ($LASTEXITCODE -ne 0) { throw "Sharx build failed (exit $LASTEXITCODE)." }
} finally { Pop-Location }
