# memorycore Studio 一键静默启动脚本（无黑框后台常驻、防重复启动，已运行则直接打开浏览器）
param(
  [int]$Port = 3737,
  [string]$BindHost = "127.0.0.1",
  [switch]$NoBrowser
)

$ErrorActionPreference = "SilentlyContinue"
$Url = "http://${BindHost}:${Port}"
$PingUrl = "${Url}/api/ping"
$StateUrl = "${Url}/api/state"
$RepoRoot = Split-Path -Parent $PSScriptRoot

function Test-StudioReady {
  foreach ($u in @($PingUrl, $StateUrl)) {
    try {
      $r = Invoke-WebRequest -Uri $u -UseBasicParsing -TimeoutSec 2
      if ($r.StatusCode -eq 200) { return $true }
    } catch {}
  }
  return $false
}

if (Test-StudioReady) {
  if (-not $NoBrowser) { Start-Process $Url }
  exit 0
}

Set-Location $RepoRoot
$nodeCmd = $null
if ($env:MEMORYCORE_NODE_PATH -and (Test-Path $env:MEMORYCORE_NODE_PATH)) {
  $nodeCmd = $env:MEMORYCORE_NODE_PATH
}
if (-not $nodeCmd) {
  $nodeCmd = (Get-Command node -ErrorAction SilentlyContinue).Source
}
if (-not $nodeCmd) {
  Write-Host "未找到 node，请先确认 Node.js 已加入 PATH。" -ForegroundColor Red
  Read-Host "按回车退出"
  exit 1
}

# 彻底静默无窗口后台拉起服务（不占任务栏窗口，关掉浏览器网页也绝不断开服务）
$env:MEMORYCORE_HOST = $BindHost
$env:MEMORYCORE_PORT = "$Port"
$env:MEMORYCORE_NODE_PATH = $nodeCmd
$silentVbs = Join-Path $PSScriptRoot "launch-studio-silent.vbs"

if (Test-Path $silentVbs) {
  Start-Process -FilePath "wscript.exe" -ArgumentList @("//nologo", $silentVbs) -WorkingDirectory $RepoRoot
} else {
  $ensureScript = Join-Path $PSScriptRoot "ensure-studio.mjs"
  Start-Process -FilePath $nodeCmd `
    -ArgumentList @($ensureScript, "--quiet") `
    -WorkingDirectory $RepoRoot `
    -WindowStyle Hidden
}

# 最多等 6 秒直到端口就绪
for ($i = 0; $i -lt 24; $i++) {
  if (Test-StudioReady) { break }
  Start-Sleep -Milliseconds 250
}

if (-not $NoBrowser) {
  Start-Process $Url
}
