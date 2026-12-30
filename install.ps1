<#
.SYNOPSIS
  AGY Beautify one-click installer (Windows PowerShell 5.1+ / PowerShell 7+).
.DESCRIPTION
  Install from:
    1) Git repository (default): clone https://github.com/DreamsTOF/agy-beautify.git
    2) Local folder: copy an extracted plugin directory (excluding .git)
    3) ZIP archive: extract and install
  Backs up an existing install, verifies plugin.json, and rolls back on failure.
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install.ps1
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -Source .\agy-beautify-v2.3.4-translator-fix.zip
.EXAMPLE
  irm https://raw.githubusercontent.com/DreamsTOF/agy-beautify/main/install.ps1 | iex
#>
[CmdletBinding()]
param(
  [string]$Source = 'https://github.com/DreamsTOF/agy-beautify.git',
  [string]$Branch = 'main',
  [string]$Target = '',
  [switch]$Force
)

$ErrorActionPreference = 'Stop'

if (-not $Target) {
  $Target = Join-Path (Join-Path $env:USERPROFILE '.gemini\config\plugins') 'agy-beautify'
}
$Target = [System.IO.Path]::GetFullPath($Target)
$parent = Split-Path -Parent $Target
if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }

function Test-PluginManifest([string]$dir) {
  $manifest = Join-Path $dir 'plugin.json'
  if (-not (Test-Path -LiteralPath $manifest)) { return $false }
  try {
    $json = Get-Content -LiteralPath $manifest -Raw -Encoding UTF8 | ConvertFrom-Json
    return ($json.name -eq 'agy-beautify')
  } catch { return $false }
}

function Expand-ZipSafe([string]$zipPath, [string]$dest) {
  try {
    Expand-Archive -LiteralPath $zipPath -DestinationPath $dest -Force
  } catch {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $dest)
  }
}

$backup = ''
if (Test-Path -LiteralPath $Target) {
  if ($Force) {
    Write-Host '[AGY Beautify] Removing existing install (-Force)...' -ForegroundColor Yellow
    Remove-Item -LiteralPath $Target -Recurse -Force
  } else {
    $backupRoot = Join-Path (Split-Path -Parent $parent) 'agy-beautify-backups'
    if (-not (Test-Path -LiteralPath $backupRoot)) { New-Item -ItemType Directory -Path $backupRoot -Force | Out-Null }
    $backup = Join-Path $backupRoot ('agy-beautify.bak-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
    Write-Host "[AGY Beautify] Backing up existing install -> $backup" -ForegroundColor Yellow
    Move-Item -LiteralPath $Target -Destination $backup
  }
}

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('agy-beautify-install-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null
$installed = $false
try {
  if (Test-Path -LiteralPath $Source) {
    $resolved = (Resolve-Path -LiteralPath $Source).Path
    $item = Get-Item -LiteralPath $resolved
    if ($item.PSIsContainer) {
      if (Test-PluginManifest $resolved) {
        Copy-Item -LiteralPath $resolved -Destination $Target -Recurse -Force
        $gitDir = Join-Path $Target '.git'
        if (Test-Path -LiteralPath $gitDir) { Remove-Item -LiteralPath $gitDir -Recurse -Force }
        $installed = $true
      } elseif (Test-PluginManifest (Join-Path $resolved 'agy-beautify')) {
        Copy-Item -LiteralPath (Join-Path $resolved 'agy-beautify') -Destination $Target -Recurse -Force
        $installed = $true
      }

# Migrate any legacy backups that were accidentally placed inside the plugins folder
# (Antigravity scans every subfolder of plugins\ as a separate plugin!).
$legacyBackups = Get-ChildItem -LiteralPath $parent -Directory -Filter 'agy-beautify.bak-*' -ErrorAction SilentlyContinue
foreach ($lb in $legacyBackups) {
  $migrateRoot = Join-Path (Split-Path -Parent $parent) 'agy-beautify-backups'
  if (-not (Test-Path -LiteralPath $migrateRoot)) { New-Item -ItemType Directory -Path $migrateRoot -Force | Out-Null }
  try {
    Move-Item -LiteralPath $lb.FullName -Destination (Join-Path $migrateRoot $lb.Name) -Force -ErrorAction Stop
    Write-Host "[AGY Beautify] Moved legacy backup out of plugins/ -> $migrateRoot\$($lb.Name)" -ForegroundColor Yellow
  } catch {
    Write-Host "[AGY Beautify] Note: could not move legacy backup $($lb.Name) (restart Antigravity and move it out of plugins\)." -ForegroundColor Yellow
  }
}
    } elseif ($resolved -match '\.zip$') {
      $extract = Join-Path $tmp 'zip'
      New-Item -ItemType Directory -Path $extract -Force | Out-Null
      Expand-ZipSafe $resolved $extract
      $inner = Join-Path $extract 'agy-beautify'
      if (Test-PluginManifest $inner) {
        Copy-Item -LiteralPath $inner -Destination $Target -Recurse -Force
        $installed = $true
      } elseif (Test-PluginManifest $extract) {
        Copy-Item -LiteralPath $extract -Destination $Target -Recurse -Force
        $installed = $true
      }
    }
  }
  if (-not $installed) {
    $gitCmd = Get-Command git -ErrorAction SilentlyContinue
    if (-not $gitCmd) {
      throw 'git not found. Install Git for Windows, or use -Source <zip path>.'
    }
    Write-Host "[AGY Beautify] git clone $Source ($Branch) ..." -ForegroundColor Cyan
    & git clone --depth 1 --branch $Branch $Source $Target
    if ($LASTEXITCODE -ne 0) {
      if (Test-Path -LiteralPath $Target) { Remove-Item -LiteralPath $Target -Recurse -Force }
      & git clone --depth 1 $Source $Target
      if ($LASTEXITCODE -ne 0) { throw "git clone failed (exit code $LASTEXITCODE)" }
    }
    $installed = $true
  }
  if (-not $installed -or -not (Test-PluginManifest $Target)) {
    throw "Install failed: plugin.json is missing in $Target"
  }
  Write-Host "[AGY Beautify] Installed -> $Target" -ForegroundColor Green
  Write-Host 'Next: close and restart Antigravity, then enable translation in AGY Beautify -> Live Thought Chain Translation.' -ForegroundColor Cyan
  if ($backup) { Write-Host "Previous version backed up to: $backup" -ForegroundColor DarkGray }
} catch {
  Write-Host "[AGY Beautify] Install failed: $($_.Exception.Message)" -ForegroundColor Red
  if (Test-Path -LiteralPath $Target) { Remove-Item -LiteralPath $Target -Recurse -Force -ErrorAction SilentlyContinue }
  if ($backup -and (Test-Path -LiteralPath $backup)) {
    Move-Item -LiteralPath $backup -Destination $Target -ErrorAction SilentlyContinue
    Write-Host '[AGY Beautify] Previous install restored.' -ForegroundColor Yellow
  }
  throw
} finally {
  if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
}
