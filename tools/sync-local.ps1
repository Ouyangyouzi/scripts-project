<#
.SYNOPSIS
    把本地「GitHub同步脚本目录」里的脚本和说明复制进本仓库，提交并推送到 GitHub。

.DESCRIPTION
    对应关系来自 scripts.json：
      脚本：<SourceDir>\<localFile>       -> <script>  例如 ARK视频下载器.js -> scripts\ark-video-downloader\ark-video-downloader.user.js
      说明：<SourceDir>\<同名 .md>        -> <readme>  例如 ARK视频下载器.md -> scripts\ark-video-downloader\README.md（存在才复制）
    推送后 GitHub Webhook 会通知 GreasyFork 自动同步（脚本 + 附加信息）。

.PARAMETER SourceDir
    本地脚本目录，默认是本仓库同级的「GitHub同步脚本目录」。

.PARAMETER Message
    git commit 信息，留空则自动生成。

.PARAMETER NoPush
    只复制并提交，不推送。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File tools\sync-local.ps1
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File tools\sync-local.ps1 -Message "M3U8 6.8.10"
#>
param(
    [string]$SourceDir = "",
    [string]$Message = "",
    [switch]$NoPush
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $SourceDir) { $SourceDir = Join-Path (Split-Path -Parent $root) 'GitHub同步脚本目录' }

$manifestPath = Join-Path $root 'scripts.json'
$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json

if (-not (Test-Path -LiteralPath $SourceDir)) {
    Write-Error "找不到本地脚本目录：$SourceDir"
    exit 1
}

function Get-ScriptVersion([string]$path) {
    if (-not (Test-Path -LiteralPath $path)) { return '-' }
    $head = (Get-Content -LiteralPath $path -TotalCount 30 -Encoding UTF8) -join "`n"
    if ($head -match '(?m)^//\s*@version\s+(\S+)') { return $Matches[1].Trim() }
    return '?'
}

function Test-SameFile([string]$a, [string]$b) {
    if (-not (Test-Path -LiteralPath $a) -or -not (Test-Path -LiteralPath $b)) { return $false }
    return (Get-FileHash -LiteralPath $a -Algorithm SHA256).Hash -eq (Get-FileHash -LiteralPath $b -Algorithm SHA256).Hash
}

$changed = 0
foreach ($s in $manifest.scripts) {
    $srcJs = Join-Path $SourceDir $s.localFile
    $dstJs = Join-Path $root $s.script

    if (Test-Path -LiteralPath $srcJs) {
        if (Test-SameFile $srcJs $dstJs) {
            Write-Host ("[脚本] {0,-20} 无变化  v{1}" -f $s.slug, (Get-ScriptVersion $dstJs))
        } else {
            $oldVer = Get-ScriptVersion $dstJs
            $newVer = Get-ScriptVersion $srcJs
            Copy-Item -LiteralPath $srcJs -Destination $dstJs -Force
            Write-Host ("[脚本] {0,-20} v{1} -> v{2}" -f $s.slug, $oldVer, $newVer)
            $changed++
        }
    } else {
        Write-Warning ("找不到 {0}，跳过 {1}" -f $srcJs, $s.slug)
    }

    $srcMd = [IO.Path]::ChangeExtension($srcJs, '.md')
    $dstMd = Join-Path $root $s.readme
    if ((Test-Path -LiteralPath $srcMd) -and -not (Test-SameFile $srcMd $dstMd)) {
        Copy-Item -LiteralPath $srcMd -Destination $dstMd -Force
        Write-Host ("[说明] {0,-20} 已更新" -f $s.slug)
        $changed++
    }
}

Push-Location $root
try {
    git add -A
    $staged = @(git diff --cached --name-only)
    if ($staged.Count -eq 0) {
        Write-Host '没有需要提交的改动。'
        return
    }
    if (-not $Message) { $Message = '同步脚本 ' + (Get-Date -Format 'yyyy-MM-dd HH:mm') }
    git commit -m $Message | Out-Host
    if ($NoPush) {
        Write-Host '已提交（未推送，-NoPush）。'
    } else {
        git push | Out-Host
        Write-Host '已推送到 GitHub，GreasyFork 会通过 Webhook 自动同步。'
    }
} finally {
    Pop-Location
}