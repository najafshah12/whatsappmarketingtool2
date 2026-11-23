<#
.SYNOPSIS
  Publishes the current Cloudflare quick-tunnel URL to the deployed app.

.DESCRIPTION
  The quick tunnel gets a NEW hostname every time cloudflared restarts. The app
  stores the bridge URL in the database, so it has to be told the new address.
  This script is deliberately tiny and independent of start-all.ps1: it only
  reads the cached URL (logs\tunnel-url.txt) and POSTs it to /api/bridge/url.

  Why it exists: start-all.ps1 publishes the URL after waiting for the fresh
  tunnel to answer (up to ~2 minutes). If the PC sleeps / the run is killed in
  that window, the app keeps pointing at a dead URL until someone notices. This
  script closes that gap and runs every 2 minutes from the scheduled task
  "WhatsAppCRM-PublishUrl".

  Exit code is always 0 so the scheduler never flags it as failed.
#>
param([switch]$Force)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$logDir = Join-Path $root "logs"
$appUrl = "https://whatsappmarketingtool-main.vercel.app"
$apiKey = if ($env:WA_BRIDGE_API_KEY) { $env:WA_BRIDGE_API_KEY } else { "CHANGE_THIS_TO_YOUR_SECRET_KEY_786" }
$urlFile = Join-Path $logDir "tunnel-url.txt"
$stateFile = Join-Path $logDir "publish-state.json"
$lockPath = Join-Path $logDir "publish-url.lock"

New-Item -ItemType Directory -Force -Path $logDir | Out-Null

function Write-Log($message) {
  try { Add-Content -Path (Join-Path $logDir "stack.log") -Value ("[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $message) } catch { }
}

# Only one instance at a time (scheduler + a manual run can overlap).
$lock = $null
try {
  $lock = [System.IO.File]::Open($lockPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
} catch { exit 0 }

try {
  $workerSecret = ""
  $workerEnvFile = Join-Path $root ".env.worker"
  if (Test-Path $workerEnvFile) {
    $line = Select-String -Path $workerEnvFile -Pattern '^\s*WORKER_SECRET\s*=' | Select-Object -First 1
    if ($line) { $workerSecret = ($line.Line -replace '^\s*WORKER_SECRET\s*=\s*', '').Trim().Trim('"').Trim("'") }
  }
  if (-not $workerSecret) { exit 0 }   # nothing to authenticate with yet

  # Current URL: cache first, tunnel.log as fallback (cache can be missing after
  # a manual cleanup).
  $url = if (Test-Path $urlFile) { (Get-Content $urlFile -Raw).Trim() } else { "" }
  if (-not $url) {
    $tunnelLog = Join-Path $logDir "tunnel.log"
    if (Test-Path $tunnelLog) {
      $match = Select-String -Path $tunnelLog -Pattern "https://[a-z0-9-]+\.trycloudflare\.com" | Select-Object -Last 1
      if ($match) {
        $url = $match.Matches[0].Value
        [System.IO.File]::WriteAllText($urlFile, $url)
      }
    }
  }
  if (-not $url) { exit 0 }

  # Skip when this exact URL was confirmed recently: keeps the log quiet and
  # avoids hammering the API on every tick.
  $state = $null
  if (Test-Path $stateFile) {
    try { $state = Get-Content $stateFile -Raw | ConvertFrom-Json } catch { $state = $null }
  }
  if (-not $Force -and $state -and $state.url -eq $url -and $state.ok) {
    $ageMinutes = ((Get-Date) - [datetime]$state.at).TotalMinutes
    if ($ageMinutes -lt 15) { exit 0 }
  }

  try {
    $body = @{ url = $url; key = $apiKey } | ConvertTo-Json -Compress
    $result = Invoke-RestMethod -Method Post -Uri "$appUrl/api/bridge/url" -Headers @{ Authorization = "Bearer $workerSecret" } -Body $body -ContentType "application/json" -TimeoutSec 45
    $ok = ($result.reachable -eq "yes")
    if ($ok -or -not $state -or $state.url -ne $url) {
      Write-Log "publish-url: $url -> reachable=$($result.reachable)"
    }
    @{ url = $url; ok = $ok; at = (Get-Date).ToString("o") } | ConvertTo-Json -Compress | Set-Content -Path $stateFile -Encoding UTF8
  } catch {
    Write-Log "publish-url failed: $($_.Exception.Message)"
  }
} catch {
  Write-Log "publish-url error: $($_.Exception.Message)"
} finally {
  if ($lock) { $lock.Dispose() }
  Remove-Item $lockPath -Force -ErrorAction SilentlyContinue
}

exit 0
