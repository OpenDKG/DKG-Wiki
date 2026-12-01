# SPDX-License-Identifier: GPL-3.0-or-later
# One-shot installer for OpenDKG Workspace (DKG-Wiki) on Windows (PowerShell).
# Usage:
#   irm https://raw.githubusercontent.com/OpenDKG/DKG-Wiki/main/scripts/install.ps1 | iex
# Optional env vars:
#   OPENDKG_DIR   OPENDKG_WORKSPACE   OPENDKG_SLUG   OPENDKG_ADMIN   OPENDKG_PORT   OPENDKG_NO_SERVE=1

$ErrorActionPreference = 'Stop'

$RepoUrl       = if ($env:OPENDKG_REPO_URL)  { $env:OPENDKG_REPO_URL }  else { 'https://github.com/OpenDKG/DKG-Wiki.git' }
$InstallDir    = if ($env:OPENDKG_DIR)       { $env:OPENDKG_DIR }       else { Join-Path (Get-Location).Path 'DKG-Wiki' }
$WorkspaceName = if ($env:OPENDKG_WORKSPACE) { $env:OPENDKG_WORKSPACE } else { 'My Team' }
$WorkspaceSlug = if ($env:OPENDKG_SLUG)      { $env:OPENDKG_SLUG }      else { 'my-team' }
$AdminName     = if ($env:OPENDKG_ADMIN)     { $env:OPENDKG_ADMIN }     else { 'Admin' }
$ProjectName   = if ($env:OPENDKG_PROJECT)   { $env:OPENDKG_PROJECT }   else { 'Core' }
$ModuleName    = if ($env:OPENDKG_MODULE)    { $env:OPENDKG_MODULE }    else { 'Workspace' }
$Port          = if ($env:OPENDKG_PORT)      { $env:OPENDKG_PORT }      else { '3929' }

function Write-Info([string]$Msg) { Write-Host "[OpenDKG] $Msg" -ForegroundColor Cyan }
function Fail([string]$Msg) { Write-Host "[OpenDKG Error] $Msg" -ForegroundColor Red; throw $Msg }

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
  Fail 'git is required. Install Git for Windows and re-run.'
}
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Fail 'Node.js >= 22.13 is required. Install from https://nodejs.org/'
}

$nodeVer = (node -p 'process.versions.node').Trim()
$parts = $nodeVer.Split('.')
if ([int]$parts[0] -lt 22 -or ([int]$parts[0] -eq 22 -and [int]$parts[1] -lt 13)) {
  Fail "Node.js >= 22.13.0 is required (found v$nodeVer)."
}

if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
  if (Get-Command corepack -ErrorAction SilentlyContinue) {
    Write-Info 'Enabling pnpm via corepack...'
    corepack enable | Out-Null
    corepack prepare pnpm@11.21.0 --activate | Out-Null
  }
}
if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
  Fail 'pnpm is required. Run: corepack enable (or npm install -g pnpm@11.21.0)'
}

if (Test-Path (Join-Path $InstallDir '.git')) {
  Write-Info "Updating existing checkout in $InstallDir..."
  git -C $InstallDir pull --ff-only origin main
  if ($LASTEXITCODE -ne 0) { Fail 'git pull failed.' }
} elseif (Test-Path $InstallDir) {
  Fail "Target directory $InstallDir already exists and is not a git repo. Set `$env:OPENDKG_DIR to a different path."
} else {
  Write-Info "Cloning OpenDKG Workspace into $InstallDir..."
  git clone --depth 1 $RepoUrl $InstallDir
  if ($LASTEXITCODE -ne 0) { Fail 'git clone failed.' }
}

Push-Location $InstallDir
try {
  Write-Info 'Installing dependencies...'
  pnpm install --frozen-lockfile
  if ($LASTEXITCODE -ne 0) {
    pnpm install
    if ($LASTEXITCODE -ne 0) { Fail 'pnpm install failed.' }
  }

  Write-Info 'Building workspace (API, CLI, and Web UI)...'
  pnpm build
  if ($LASTEXITCODE -ne 0) { Fail 'pnpm build failed.' }

  $dbPath = Join-Path $InstallDir 'opendkg.db'
  if (-not (Test-Path $dbPath)) {
    Write-Info "Initializing local SQLite workspace at $dbPath..."
    Write-Host ''
    Write-Host '========================================================================' -ForegroundColor Yellow
    Write-Host '  SAVE YOUR ONE-TIME ACCESS TOKEN (opd_...) PRINTED BELOW!' -ForegroundColor Yellow
    Write-Host '========================================================================' -ForegroundColor Yellow
    pnpm exec tsx apps/cli/src/main.ts setup `
      --database $dbPath `
      --workspace $WorkspaceName `
      --slug $WorkspaceSlug `
      --admin $AdminName `
      --project $ProjectName `
      --module $ModuleName
    if ($LASTEXITCODE -ne 0) { Fail 'opendkg setup failed.' }
    Write-Host '========================================================================' -ForegroundColor Yellow
    Write-Host ''
  } else {
    Write-Info "Existing database found at $dbPath (skipping setup)."
  }

  if ($env:OPENDKG_NO_SERVE -eq '1') {
    Write-Info 'Install complete (OPENDKG_NO_SERVE=1). Start anytime with:'
    Write-Host "  cd `"$InstallDir`"; pnpm exec tsx apps/cli/src/main.ts serve --database `"$dbPath`" --port $Port"
    return
  }

  Write-Info "Starting OpenDKG Workspace on http://127.0.0.1:$Port ..."
  pnpm exec tsx apps/cli/src/main.ts serve --database $dbPath --port $Port
} finally {
  Pop-Location
}
