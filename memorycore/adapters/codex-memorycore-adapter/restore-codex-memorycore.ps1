param(
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$source = Join-Path $root "backup\config.toml.before-integration"
$codexHome = Join-Path $env:USERPROFILE ".codex"
$config = Join-Path $codexHome "config.toml"
$startup = Join-Path ([Environment]::GetFolderPath("Startup")) "codex-memorycore-adapter.vbs"
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"

if (-not (Test-Path -LiteralPath $source)) {
  throw "Missing integration baseline: $source"
}
if (-not (Test-Path -LiteralPath $config)) {
  throw "Missing Codex config: $config"
}

$adapterProcesses = Get-CimInstance Win32_Process | Where-Object {
  $_.Name -eq "node.exe" -and $_.CommandLine -like "*codex-memorycore-adapter*server.mjs*"
}

if ($DryRun) {
  Write-Host "DRY RUN: rollback is available."
  Write-Host "Baseline: $source"
  Write-Host "Codex config: $config"
  Write-Host "Startup entry present: $(Test-Path -LiteralPath $startup)"
  Write-Host "Adapter processes found: $(@($adapterProcesses).Count)"
  exit 0
}

foreach ($process in $adapterProcesses) {
  Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
}

Copy-Item -LiteralPath $config -Destination (Join-Path $codexHome "config.toml.bak-before-memorycore-restore-$stamp") -Force

if (Test-Path -LiteralPath $startup) {
  Remove-Item -LiteralPath $startup -Force
}

Copy-Item -LiteralPath $source -Destination $config -Force
$restored = Get-Content -LiteralPath $config -Raw
if ($restored -notmatch '(?m)^model = "group/dsh"\s*$') {
  throw "Restore verification failed: model did not return to group/dsh"
}
if ($restored -notmatch '(?m)^model_provider = "magpie"\s*$') {
  throw "Restore verification failed: model_provider did not return to magpie"
}

Write-Host ""
Write-Host "Codex memorycore adapter rollback complete." -ForegroundColor Green
Write-Host "Adapter processes stopped: $(@($adapterProcesses).Count)"
Write-Host "Startup entry removed: $startup"
Write-Host "Config restored from: $source"
Write-Host "Current config backup: config.toml.bak-before-memorycore-restore-$stamp"
Write-Host "Fully exit and reopen Codex so the restored config takes effect."
exit 0
