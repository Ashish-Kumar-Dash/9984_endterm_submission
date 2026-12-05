<#
.SYNOPSIS
  Heimdall one-line Windows installer.
  The repository is private: run this as a collaborator signed in to GitHub (see README.md).
.EXAMPLE
  gh api -H "Accept: application/vnd.github.raw" repos/Ashish-Kumar-Dash/9984_endterm_submission/contents/source/installer/install.ps1 | Out-String | iex
#>
$ErrorActionPreference = 'Stop'

$HeimdallHome = Join-Path $HOME '.heimdall'
$AppRoot      = Join-Path $HeimdallHome 'app'
$BinDir       = Join-Path $HeimdallHome 'bin'
$RepoUrl      = if ($env:HEIMDALL_REPO_URL) { $env:HEIMDALL_REPO_URL } else { 'https://github.com/Ashish-Kumar-Dash/9984_endterm_submission.git' }
$Branch       = if ($env:HEIMDALL_REPO_BRANCH) { $env:HEIMDALL_REPO_BRANCH } else { 'main' }

function Write-Info($msg) { Write-Host "  $([char]0x2022) $msg" -ForegroundColor Green }
function Write-Ok($msg)   { Write-Host "  $([char]0x2713) $msg" -ForegroundColor Green }

Write-Host ""
Write-Host "  Heimdall Installer" -ForegroundColor Green
Write-Host "  Installing runtime and interactive CLI..." -ForegroundColor DarkGray
Write-Host ""

New-Item -ItemType Directory -Force -Path $HeimdallHome, $BinDir | Out-Null

function Test-NodeSupported {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCmd) { return $false }
  try {
    $ver = (& node -v).Trim().TrimStart('v')
    $parts = $ver.Split('.')
    $maj = [int]$parts[0]
    $min = [int]$parts[1]
    if ($maj -ge 25) { return $maj -lt 27 }
    return ($maj -eq 24 -and $min -ge 15)
  } catch {
    return $false
  }
}

if (-not (Test-NodeSupported)) {
  Write-Info "Installing Node.js 24..."
  $winget = Get-Command winget -ErrorAction SilentlyContinue
  if (-not $winget) {
    throw "winget not found. Please install Node.js 24 from https://nodejs.org and re-run."
  }
  & winget install -e --id OpenJS.NodeJS.24 --accept-package-agreements --accept-source-agreements
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
  if (-not (Test-NodeSupported)) {
    throw "Node.js 24 was installed. Open a new PowerShell window and re-run."
  }
}
Write-Ok "Node.js $(& node -v)"

$env:COREPACK_ENABLE_DOWNLOAD_PROMPT = '0'
& corepack enable 2>$null
& corepack prepare pnpm@10.18.0 --activate 2>$null

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
  Write-Info "Installing Git..."
  & winget install -e --id Git.Git --accept-package-agreements --accept-source-agreements
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}

$HasClone = Test-Path (Join-Path $AppRoot '.git')
if ($HasClone) { $RepoUrl = (& git -C $AppRoot remote get-url origin).Trim() }
Write-Info "Checking access to $RepoUrl..."
$prevEap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
& git ls-remote --heads $RepoUrl $Branch *> $null
$lsExit = $LASTEXITCODE
$ErrorActionPreference = $prevEap
if ($lsExit -ne 0) {
  throw @"
Cannot read $RepoUrl.
The repository is private. Accept your collaborator invite, then sign in:
  gh auth login; gh auth setup-git
(Git for Windows can also sign in through the browser with Git Credential Manager.)
Or use SSH: `$env:HEIMDALL_REPO_URL = 'git@github.com:Ashish-Kumar-Dash/9984_endterm_submission.git'
"@
}

if ($HasClone) {
  Write-Info "Updating Heimdall..."
  & git -C $AppRoot fetch origin $Branch --depth 1
  if ($LASTEXITCODE -ne 0) { throw "git fetch failed." }
  & git -C $AppRoot reset --hard "origin/$Branch"
  if ($LASTEXITCODE -ne 0) { throw "git reset failed." }
} else {
  if (Test-Path $AppRoot) { Remove-Item -Recurse -Force $AppRoot }
  Write-Info "Downloading Heimdall..."
  & git clone --depth 1 --branch $Branch $RepoUrl $AppRoot
  if ($LASTEXITCODE -ne 0) { throw "git clone failed." }
}

$WorkDir = $AppRoot
$SubPkg = Get-ChildItem -Path $AppRoot -Filter 'package.json' -Depth 1 -ErrorAction SilentlyContinue | Select-Object -First 1
if ($SubPkg) { $WorkDir = $SubPkg.DirectoryName }

Push-Location $WorkDir
try {
  Write-Info "Installing dependencies..."
  & corepack pnpm install --frozen-lockfile
  if ($LASTEXITCODE -ne 0) { throw "Dependency installation failed." }

  Write-Info "Building web interface..."
  & corepack pnpm run build:ui
  if ($LASTEXITCODE -ne 0) { throw "Web interface build failed." }
} finally {
  Pop-Location
}

$CmdShim = "@echo off`r`ncd /d `"$WorkDir`" && corepack pnpm run heimdall %*`r`n"
Set-Content -Path (Join-Path $BinDir 'heimdall.cmd') -Value $CmdShim -Encoding Ascii

$PsShim = "Push-Location `"$WorkDir`"; try { & corepack pnpm run heimdall @args } finally { Pop-Location }`n"
Set-Content -Path (Join-Path $BinDir 'heimdall.ps1') -Value $PsShim -Encoding Utf8

$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if ($userPath -notlike "*$BinDir*") {
  $newPath = if ($userPath) { "$userPath;$BinDir" } else { $BinDir }
  [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
  $env:Path = "$BinDir;$env:Path"
}

Write-Ok "Installed 'heimdall' CLI"
Write-Host ""
Write-Info "Launching Heimdall..."
Write-Host ""

Push-Location $WorkDir
try {
  & corepack pnpm run heimdall
} finally {
  Pop-Location
}
