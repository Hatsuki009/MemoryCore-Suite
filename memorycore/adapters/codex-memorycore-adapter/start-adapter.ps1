$ErrorActionPreference = "Stop"

$root = $PSScriptRoot
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  throw "Cannot find 'node' in PATH. Please install Node.js >= 18."
}
$node = $nodeCmd.Source
$script = Join-Path $root "server.mjs"
$stdout = Join-Path $root "adapter.out.log"
$stderr = Join-Path $root "adapter.err.log"

if (Get-NetTCPConnection -State Listen -LocalPort 3741 -ErrorAction SilentlyContinue) {
  exit 0
}

Start-Process -FilePath $node -ArgumentList @("`"$script`"") -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr | Out-Null

for ($i = 0; $i -lt 20; $i += 1) {
  Start-Sleep -Milliseconds 300
  try {
    Invoke-RestMethod -Uri "http://127.0.0.1:3741/health" -TimeoutSec 2 | Out-Null
    exit 0
  } catch {
  }
}

exit 1
