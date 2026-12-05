<#
.SYNOPSIS
  Fresh-laptop setup for Heimdall (Windows). Afterwards, `pnpm heimdall` is the only command needed.
.DESCRIPTION
  Installs Node 24 (winget), pnpm 10.18.0, the workspace packages, Foundry, llama.cpp, the default model
  (Qwen3-4B, 2.33 GB) and the web UI bundle. Safe to re-run: skips what is already there.
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
#>
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

function Update-SessionPath {
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}
function Test-NodeSupported {
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) { return $false }
  $p = (& node -v).Trim().TrimStart('v').Split('.')
  $maj = [int]$p[0]; $min = [int]$p[1]
  if ($maj -ge 25) { return $maj -lt 27 }
  return ($maj -eq 24 -and $min -ge 15)
}

# 1. Node 24
if (-not (Test-NodeSupported)) {
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    throw 'winget not found. Install Node.js 24 from https://nodejs.org, then re-run.'
  }
  Write-Host '  .. Installing Node.js 24...'
  & winget install -e --id OpenJS.NodeJS.24 --accept-package-agreements --accept-source-agreements
  Update-SessionPath
  if (-not (Test-NodeSupported)) { throw 'Node.js 24 installed, but this window cannot see it. Open a new PowerShell and re-run.' }
}
Write-Host "  ok Node.js $(& node -v)"

# 2. `pnpm` on PATH. corepack enable writes into Program Files (needs admin); npm's global folder does not.
$env:COREPACK_ENABLE_DOWNLOAD_PROMPT = '0'
try { & corepack enable 2>$null } catch { }  # PS 5.1 turns its stderr into a terminating error
if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
  Write-Host '  .. Installing pnpm 10.18.0...'
  & npm install -g pnpm@10.18.0
  if ($LASTEXITCODE -ne 0) { throw 'pnpm install failed.' }
  Update-SessionPath
}
Write-Host "  ok pnpm $(& pnpm --version)"

# A fresh Windows blocks .ps1 shims (pnpm.ps1), so `pnpm heimdall` would fail in PowerShell.
if ((Get-ExecutionPolicy -Scope CurrentUser) -eq 'Undefined' -and
    (Get-ExecutionPolicy -Scope LocalMachine) -in @('Undefined', 'Restricted')) {
  Set-ExecutionPolicy -Scope CurrentUser RemoteSigned -Force
  Write-Host '  ok PowerShell execution policy (current user): RemoteSigned, so the pnpm command can run'
}

# 3. Workspace packages
Write-Host '  .. Installing workspace packages (pnpm install)...'
& pnpm install --frozen-lockfile
if ($LASTEXITCODE -ne 0) { throw 'pnpm install failed.' }

# 4. Foundry, llama.cpp, model, web UI (same installers `pnpm heimdall` uses)
& node scripts/setup-deps.ts
exit $LASTEXITCODE
