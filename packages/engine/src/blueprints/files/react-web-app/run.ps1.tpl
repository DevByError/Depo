# Start the web app on Windows (PowerShell). Run its checks and tests with: .\run.ps1 test
param([string]$Task = "run")
$ErrorActionPreference = "Stop"
Set-Location -LiteralPath $PSScriptRoot

# Prefer Bun: it installs the bundler's platform binary reliably, where npm's optional-dependency
# bug can leave it out on Windows ("Cannot find native binding").
$pm = if (Get-Command bun -ErrorAction SilentlyContinue) { "bun" } elseif (Get-Command npm -ErrorAction SilentlyContinue) { "npm" } else { $null }
if (-not $pm) { throw "Bun (https://bun.sh/) or Node.js 20+ (https://nodejs.org/) is needed." }

if (-not (Test-Path "node_modules")) {
  Write-Host "Installing packages ..."
  & $pm install
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

if ($Task -eq "test") {
  & $pm run typecheck
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  & $pm run test
  exit $LASTEXITCODE
}

Write-Host "The web app runs on http://127.0.0.1:5173"
& $pm run dev
exit $LASTEXITCODE
