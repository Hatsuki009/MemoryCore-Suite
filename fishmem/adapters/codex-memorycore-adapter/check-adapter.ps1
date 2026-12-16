param(
  [string]$AdapterUrl = "http://127.0.0.1:3741",
  [string]$ConfigPath = (Join-Path (Join-Path $env:USERPROFILE ".codex") "config.toml"),
  [string]$Model = "memorycore-proxy/dsh",
  [switch]$SkipForwardCheck
)

$ErrorActionPreference = "Stop"

$trimmedUrl = $AdapterUrl.TrimEnd("/")
$uri = [System.Uri]$trimmedUrl
$port = $uri.Port
$failures = 0

function Write-CheckResult {
  param(
    [string]$Status,
    [string]$Name,
    [string]$Detail
  )
  $color = "White"
  if ($Status -eq "PASS") { $color = "Green" }
  elseif ($Status -eq "WARN") { $color = "Yellow" }
  elseif ($Status -eq "FAIL") { $color = "Red" }
  Write-Host ("[{0}] {1}: {2}" -f $Status, $Name, $Detail) -ForegroundColor $color
}

# 1. Read-only Codex config check
if (Test-Path -LiteralPath $ConfigPath) {
  $rawConfig = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8
  $topLines = @()
  foreach ($line in ($rawConfig -split "`r?`n")) {
    if ($line -match '^\s*\[') { break }
    $topLines += $line
  }
  $topOpenAi = @($topLines | Where-Object { $_ -match '^\s*openai_base_url\s*=' })
  if ($topOpenAi.Count -gt 0) {
    Write-CheckResult -Status "FAIL" -Name "config.toml" -Detail ("Found top-level openai_base_url ({0}), which can override model_provider routing." -f ($topOpenAi[0].Trim()))
    $failures += 1
  } elseif ($rawConfig -match '(?m)^\s*model_provider\s*=\s*"magpie-memorycore"\s*$' -and $rawConfig -match [regex]::Escape($trimmedUrl)) {
    Write-CheckResult -Status "PASS" -Name "config.toml" -Detail "model_provider = magpie-memorycore and adapter base_url detected, no top-level openai_base_url."
  } else {
    Write-CheckResult -Status "WARN" -Name "config.toml" -Detail "Config exists but does not appear to point to magpie-memorycore / $trimmedUrl."
  }
} else {
  Write-CheckResult -Status "WARN" -Name "config.toml" -Detail "Not found at $ConfigPath (run setup-codex-config.ps1 to configure)."
}

# 2. Port listening check
$listen = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue
if ($listen) {
  Write-CheckResult -Status "PASS" -Name "Port $port" -Detail "Adapter port is listening."
} else {
  Write-CheckResult -Status "FAIL" -Name "Port $port" -Detail "No process is listening on port $port."
  $failures += 1
}

# 3. /health check
try {
  $health = Invoke-RestMethod -Uri "$trimmedUrl/health" -Method Get -TimeoutSec 3
  if ($health.ok -eq $true) {
    Write-CheckResult -Status "PASS" -Name "/health" -Detail ("ok=true, magpieUrl={0}, memorycoreUrl={1}" -f $health.magpieUrl, $health.memorycoreUrl)
  } else {
    Write-CheckResult -Status "FAIL" -Name "/health" -Detail "Unexpected /health payload."
    $failures += 1
  }
} catch {
  Write-CheckResult -Status "FAIL" -Name "/health" -Detail $_.Exception.Message
  $failures += 1
}

# 4. /persona list zero-token interception check
try {
  $personaBody = @{
    model = $Model
    stream = $false
    input = @(
      @{
        type = "message"
        role = "user"
        content = @(
          @{
            type = "input_text"
            text = "/persona list"
          }
        )
      }
    )
  } | ConvertTo-Json -Depth 6

  $personaResp = Invoke-RestMethod -Uri "$trimmedUrl/v1/responses" -Method Post -ContentType "application/json" -Body $personaBody -TimeoutSec 5
  $totalTokens = $personaResp.usage.total_tokens
  if ($personaResp.status -eq "completed" -and $totalTokens -eq 0) {
    Write-CheckResult -Status "PASS" -Name "/persona list" -Detail "Intercepted with status=completed and total_tokens=0."
  } else {
    Write-CheckResult -Status "FAIL" -Name "/persona list" -Detail ("Unexpected response: status={0}, total_tokens={1}" -f $personaResp.status, $totalTokens)
    $failures += 1
  }
} catch {
  Write-CheckResult -Status "FAIL" -Name "/persona list" -Detail $_.Exception.Message
  $failures += 1
}

# 5. Normal request forwarding check (read-only probe via /v1/models)
if (-not $SkipForwardCheck) {
  try {
    $forwardResp = Invoke-WebRequest -Uri "$trimmedUrl/v1/models" -Method Get -TimeoutSec 5 -UseBasicParsing
    Write-CheckResult -Status "PASS" -Name "Forwarding (/v1/models)" -Detail ("Upstream responded with HTTP {0}." -f $forwardResp.StatusCode)
  } catch {
    $resp = $_.Exception.Response
    if ($null -ne $resp) {
      $statusCode = [int]$resp.StatusCode
      $reader = New-Object System.IO.StreamReader($resp.GetResponseStream())
      $errBody = $reader.ReadToEnd()
      $reader.Close()
      if ($statusCode -eq 502 -and $errBody -match 'magpie unavailable') {
        Write-CheckResult -Status "FAIL" -Name "Forwarding (/v1/models)" -Detail "Adapter could not reach upstream Magpie (502 magpie unavailable)."
        $failures += 1
      } else {
        Write-CheckResult -Status "PASS" -Name "Forwarding (/v1/models)" -Detail ("Forwarded to upstream (HTTP {0})." -f $statusCode)
      }
    } else {
      Write-CheckResult -Status "FAIL" -Name "Forwarding (/v1/models)" -Detail $_.Exception.Message
      $failures += 1
    }
  }
}

if ($failures -gt 0) {
  Write-Host ("Self-check failed with {0} issue(s)." -f $failures) -ForegroundColor Red
  exit 1
}

Write-Host "All self-checks passed." -ForegroundColor Green
exit 0
