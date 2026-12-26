<#
.SYNOPSIS
  AGY Beautify 一键安装脚本（Windows PowerShell 5.1+ / PowerShell 7+）
.DESCRIPTION
  支持三种安装来源：
    1) Git 仓库（默认）：从 GitHub 克隆到 Antigravity 插件目录，与官方 git clone 安装方式一致；
    2) 本地目录：复制已解压的插件目录（自动排除 .git）；
    3) 压缩包：解压 .zip 后安装。
  安装前自动备份已有安装；安装后校验 plugin.json；失败时自动回滚备份。
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install.ps1
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -Source .\agy-beautify-v2.3.4-translator-fix.zip
.EXAMPLE
  & ([scriptblock]::Create((irm https://raw.githubusercontent.com/DreamsTOF/agy-beautify/main/install.ps1)))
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
    Write-Host '[AGY Beautify] 删除已有安装（-Force）...' -ForegroundColor Yellow
    Remove-Item -LiteralPath $Target -Recurse -Force
  } else {
    $backup = $Target + '.bak-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
    Write-Host "[AGY Beautify] 备份已有安装 -> $backup" -ForegroundColor Yellow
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
    } elseif ($resolved -match '\.zip$') {
      $extract = Join-Path $tmp 'zip'
      New-Item -ItemType Directory -Path $extract -Force | Out-Null
      Expand-ZipSafe $resolved $extract
      $inner = Join-Path $extract 'agy-beautify'
      if (Test-PluginManifest $inner) {
        Move-Item -LiteralPath $inner -Destination $Target
        $installed = $true
      } elseif (Test-PluginManifest $extract) {
        Move-Item -LiteralPath $extract -Destination $Target
        $installed = $true
      }
    }
  }
  if (-not $installed) {
    $gitCmd = Get-Command git -ErrorAction SilentlyContinue
    if (-not $gitCmd) {
      throw '未找到 git，请先安装 Git for Windows，或改用压缩包：-Source <zip 路径>'
    }
    $cloneDir = Join-Path $tmp 'clone'
    Write-Host "[AGY Beautify] git clone $Source ($Branch) ..." -ForegroundColor Cyan
    & git clone --depth 1 --branch $Branch $Source $cloneDir
    if ($LASTEXITCODE -ne 0) {
      # 分支不存在时退回默认分支
      if (Test-Path -LiteralPath $cloneDir) { Remove-Item -LiteralPath $cloneDir -Recurse -Force }
      & git clone --depth 1 $Source $cloneDir
      if ($LASTEXITCODE -ne 0) { throw "git clone 失败（退出码 $LASTEXITCODE）" }
    }
    if (-not (Test-PluginManifest $cloneDir)) { throw '克隆结果缺少 agy-beautify 插件清单 plugin.json' }
    Move-Item -LiteralPath $cloneDir -Destination $Target
    $installed = $true
  }
  if (-not $installed -or -not (Test-PluginManifest $Target)) {
    throw "安装失败：$Target 中缺少有效的 plugin.json"
  }
  Write-Host "[AGY Beautify] 安装成功 -> $Target" -ForegroundColor Green
  Write-Host '下一步：关闭并重新启动 Antigravity；在侧栏 AGY Beautify -> 实时思维链翻译 中开启翻译。' -ForegroundColor Cyan
  if ($backup) { Write-Host "旧版本已备份到：$backup" -ForegroundColor DarkGray }
} catch {
  Write-Host "[AGY Beautify] 安装失败：$($_.Exception.Message)" -ForegroundColor Red
  if (-not (Test-Path -LiteralPath $Target)) {
    if ($backup -and (Test-Path -LiteralPath $backup)) {
      Move-Item -LiteralPath $backup -Destination $Target -ErrorAction SilentlyContinue
      Write-Host '[AGY Beautify] 已恢复原安装。' -ForegroundColor Yellow
    }
  }
  throw
} finally {
  if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
}
