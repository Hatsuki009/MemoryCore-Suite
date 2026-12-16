param(
  [string]$ConfigPath = (Join-Path (Join-Path $env:USERPROFILE ".codex") "config.toml"),
  [string]$Model = "memorycore-proxy/dsh",
  [string]$ProviderName = "magpie-memorycore",
  [string]$BaseUrl = "http://127.0.0.1:3741/v1",
  [string]$WireApi = "responses",
  [switch]$KeepTopLevelOpenAiBaseUrl,
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"

function Set-TomlKeyInLines {
  param(
    [System.Collections.Generic.List[string]]$Lines,
    [string]$Key,
    [string]$Value
  )

  $escapedKey = [regex]::Escape($Key)
  $formatted = '{0} = "{1}"' -f $Key, $Value
  for ($i = 0; $i -lt $Lines.Count; $i += 1) {
    if ($Lines[$i] -match ('^\s*' + $escapedKey + '\s*=')) {
      $Lines[$i] = $formatted
      return
    }
  }
  $Lines.Add($formatted)
}

$configDir = Split-Path -Parent $ConfigPath
$existing = ""
$fileExists = Test-Path -LiteralPath $ConfigPath
if ($fileExists) {
  $existing = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8
  if ($null -eq $existing) { $existing = "" }
}

$rawLines = @()
if ($existing.Length -gt 0) {
  $rawLines = $existing -split "`r?`n"
}

$topLines = New-Object System.Collections.Generic.List[string]
$restLines = New-Object System.Collections.Generic.List[string]
$inTop = $true
foreach ($line in $rawLines) {
  if ($inTop -and $line -match '^\s*\[') {
    $inTop = $false
  }
  if ($inTop) {
    $topLines.Add($line)
  } else {
    $restLines.Add($line)
  }
}

$removedOpenAiBaseUrl = @()
if (-not $KeepTopLevelOpenAiBaseUrl) {
  $filteredTop = New-Object System.Collections.Generic.List[string]
  foreach ($line in $topLines) {
    if ($line -match '^\s*openai_base_url\s*=') {
      $removedOpenAiBaseUrl += $line.Trim()
    } else {
      $filteredTop.Add($line)
    }
  }
  $topLines = $filteredTop
} else {
  foreach ($line in $topLines) {
    if ($line -match '^\s*openai_base_url\s*=') {
      Write-Warning "Detected top-level openai_base_url ($($line.Trim())). It may override model_provider routing and bypass the adapter."
    }
  }
}

# Remove trailing blank lines from top section before upserting keys
while ($topLines.Count -gt 0 -and [string]::IsNullOrWhiteSpace($topLines[$topLines.Count - 1])) {
  $topLines.RemoveAt($topLines.Count - 1)
}

Set-TomlKeyInLines -Lines $topLines -Key "model" -Value $Model
Set-TomlKeyInLines -Lines $topLines -Key "model_provider" -Value $ProviderName

$sectionHeader = "[model_providers.$ProviderName]"
$sectionRegex = '^\s*' + [regex]::Escape($sectionHeader) + '\s*$'

$outputLines = New-Object System.Collections.Generic.List[string]
foreach ($line in $topLines) {
  $outputLines.Add($line)
}

$foundSection = $false
$i = 0
while ($i -lt $restLines.Count) {
  $line = $restLines[$i]
  if ($line -match $sectionRegex) {
    $foundSection = $true
    $sectionBody = New-Object System.Collections.Generic.List[string]
    $i += 1
    while ($i -lt $restLines.Count -and ($restLines[$i] -notmatch '^\s*\[')) {
      $sectionBody.Add($restLines[$i])
      $i += 1
    }
    while ($sectionBody.Count -gt 0 -and [string]::IsNullOrWhiteSpace($sectionBody[$sectionBody.Count - 1])) {
      $sectionBody.RemoveAt($sectionBody.Count - 1)
    }
    Set-TomlKeyInLines -Lines $sectionBody -Key "base_url" -Value $BaseUrl
    Set-TomlKeyInLines -Lines $sectionBody -Key "name" -Value $ProviderName
    Set-TomlKeyInLines -Lines $sectionBody -Key "wire_api" -Value $WireApi

    if ($outputLines.Count -gt 0 -and -not [string]::IsNullOrWhiteSpace($outputLines[$outputLines.Count - 1])) {
      $outputLines.Add("")
    }
    $outputLines.Add($sectionHeader)
    foreach ($sLine in $sectionBody) {
      $outputLines.Add($sLine)
    }
    continue
  }

  if ($outputLines.Count -gt 0 -and $line -match '^\s*\[' -and -not [string]::IsNullOrWhiteSpace($outputLines[$outputLines.Count - 1])) {
    $outputLines.Add("")
  }
  $outputLines.Add($line)
  $i += 1
}

if (-not $foundSection) {
  if ($outputLines.Count -gt 0 -and -not [string]::IsNullOrWhiteSpace($outputLines[$outputLines.Count - 1])) {
    $outputLines.Add("")
  }
  $outputLines.Add($sectionHeader)
  $outputLines.Add(('base_url = "{0}"' -f $BaseUrl))
  $outputLines.Add(('name = "{0}"' -f $ProviderName))
  $outputLines.Add(('wire_api = "{0}"' -f $WireApi))
}

$newContent = ($outputLines -join "`n").TrimEnd() + "`n"

if ($DryRun) {
  Write-Host "DRY RUN: no files were modified."
  Write-Host "Target config: $ConfigPath"
  Write-Host "Existing file: $fileExists"
  if ($removedOpenAiBaseUrl.Count -gt 0) {
    Write-Host "Would remove top-level openai_base_url: $($removedOpenAiBaseUrl -join '; ')"
  }
  Write-Host "Would set model = `"$Model`", model_provider = `"$ProviderName`", base_url = `"$BaseUrl`", wire_api = `"$WireApi`""
  exit 0
}

if (-not (Test-Path -LiteralPath $configDir)) {
  New-Item -ItemType Directory -Path $configDir -Force | Out-Null
}

$backupPath = $null
if ($fileExists) {
  $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
  $backupPath = "$ConfigPath.bak-before-memorycore-setup-$stamp"
  Copy-Item -LiteralPath $ConfigPath -Destination $backupPath -Force
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($ConfigPath, $newContent, $utf8NoBom)

Write-Host "Codex config updated: $ConfigPath" -ForegroundColor Green
if ($backupPath) {
  Write-Host "Backup saved: $backupPath"
}
if ($removedOpenAiBaseUrl.Count -gt 0) {
  Write-Host "Removed top-level openai_base_url to prevent routing override: $($removedOpenAiBaseUrl -join '; ')" -ForegroundColor Yellow
}
Write-Host "Configured: model = `"$Model`", model_provider = `"$ProviderName`", base_url = `"$BaseUrl`", wire_api = `"$WireApi`""
Write-Host "Next steps: start adapter (start-adapter.ps1), run check-adapter.ps1, and reopen Codex."
exit 0
