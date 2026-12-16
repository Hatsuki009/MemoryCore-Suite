#requires -Version 5.1
[CmdletBinding()]
param(
    [int]$Port = 3742,
    [string]$ProjectRoot = '',
    [string]$BrowserPath = ''
)

# 一键桌面启动器：
# 1. 3742 未监听时以隐藏进程独立拉起 strategy-router（绝不重启既有实例）；
# 2. 用本机 Edge/Chrome 的 --app 模式打开无地址栏独立窗口。

$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($ProjectRoot)) {
    $ProjectRoot = Split-Path -Parent $PSScriptRoot
}
$ProjectRoot = (Resolve-Path -LiteralPath $ProjectRoot).Path
$entry = Join-Path $ProjectRoot 'bin\strategy-router.mjs'
if (-not (Test-Path -LiteralPath $entry)) {
    throw "未找到 strategy-router 入口：$entry"
}

function Test-RouterPort {
    param([int]$TargetPort)
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $async = $client.BeginConnect('127.0.0.1', $TargetPort, $null, $null)
        if (-not $async.AsyncWaitHandle.WaitOne(300, $false)) {
            return $false
        }
        $client.EndConnect($async)
        return $true
    }
    catch {
        return $false
    }
    finally {
        $client.Close()
    }
}

function Wait-RouterReady {
    param([int]$TargetPort, [int]$TimeoutSeconds = 20)
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        if (Test-RouterPort -TargetPort $TargetPort) {
            try {
                $response = Invoke-WebRequest -Uri "http://127.0.0.1:$TargetPort/health" -UseBasicParsing -TimeoutSec 2
                if ($response.StatusCode -eq 200) {
                    return $true
                }
            }
            catch {
                # 端口已开但健康检查尚未就绪，继续等待
            }
        }
        Start-Sleep -Milliseconds 400
    }
    return $false
}

function Join-SafePath {
    param([string]$Base, [string]$Leaf)
    if ([string]::IsNullOrWhiteSpace($Base)) {
        return ''
    }
    return (Join-Path -Path $Base -ChildPath $Leaf)
}

function Find-Browser {
    $candidates = @(
        (Join-SafePath $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe'),
        (Join-SafePath ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe'),
        (Join-SafePath $env:LOCALAPPDATA 'Microsoft\Edge\Application\msedge.exe'),
        (Join-SafePath $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'),
        (Join-SafePath ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe'),
        (Join-SafePath $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe')
    )
    foreach ($candidate in $candidates) {
        if (-not [string]::IsNullOrWhiteSpace($candidate) -and (Test-Path -LiteralPath $candidate)) {
            return $candidate
        }
    }
    $edge = Get-Command 'msedge.exe' -ErrorAction SilentlyContinue
    if ($edge) {
        return $edge.Source
    }
    $chrome = Get-Command 'chrome.exe' -ErrorAction SilentlyContinue
    if ($chrome) {
        return $chrome.Source
    }
    return ''
}

if (-not (Test-RouterPort -TargetPort $Port)) {
    $node = Get-Command 'node.exe' -ErrorAction SilentlyContinue
    if (-not $node) {
        throw '未找到 node.exe，请先确保 Node.js 在 PATH 中'
    }
    $logDir = Join-Path $env:LOCALAPPDATA 'strategy-router'
    New-Item -ItemType Directory -Force -Path $logDir | Out-Null
    $stdoutLog = Join-Path $logDir "desktop-$Port.log"
    $stderrLog = Join-Path $logDir "desktop-$Port.err.log"
    $process = Start-Process -FilePath $node.Source `
        -ArgumentList @("`"$entry`"", '--port', "$Port") `
        -WorkingDirectory $ProjectRoot `
        -WindowStyle Hidden `
        -RedirectStandardOutput $stdoutLog `
        -RedirectStandardError $stderrLog `
        -PassThru
    Write-Host "[launch-desktop] 已独立拉起 strategy-router（PID $($process.Id)）"
    if (-not (Wait-RouterReady -TargetPort $Port)) {
        throw "strategy-router 未能就绪，请查看日志：$stdoutLog / $stderrLog"
    }
}
else {
    Write-Host "[launch-desktop] 端口 $Port 已在监听，保持现有服务不动"
}

$url = "http://127.0.0.1:$Port/"
if ([string]::IsNullOrWhiteSpace($BrowserPath)) {
    $BrowserPath = Find-Browser
}
if ([string]::IsNullOrWhiteSpace($BrowserPath)) {
    Write-Host '[launch-desktop] 未找到 Edge/Chrome，回退默认浏览器'
    Start-Process $url | Out-Null
    exit 0
}

$profileDir = Join-Path $env:LOCALAPPDATA 'strategy-router\desktop-profile'
New-Item -ItemType Directory -Force -Path $profileDir | Out-Null
$browserArgs = @(
    "--app=$url",
    '--window-size=1280,860',
    "--user-data-dir=`"$profileDir`"",
    '--no-first-run',
    '--no-default-browser-check'
)
Start-Process -FilePath $BrowserPath -ArgumentList $browserArgs | Out-Null
Write-Host "[launch-desktop] 已打开独立客户端窗口：$url"
