$ErrorActionPreference = 'Stop'
Push-Location $PSScriptRoot
try {
  node scripts/build.mjs
  if ($LASTEXITCODE -ne 0) { throw "Sharx build failed (exit $LASTEXITCODE)." }
} finally { Pop-Location }
