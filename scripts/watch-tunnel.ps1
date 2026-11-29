<#
.SYNOPSIS
  Keeps a pool of two Cloudflare quick tunnels alive and publishes the healthy
  one plus a backup to the deployed app.

.DESCRIPTION
  A single quick tunnel on a home connection drops now and then: the edge
  connection is lost, Cloudflare answers 530 for a while, and the dashboard
  looks offline even though the bridge itself is fine.

  This script removes that single point of failure:
    1. it runs TWO cloudflared quick tunnels (slots a and b)
    2. it health-checks both through the public URL
    3. it publishes the healthy one as the primary bridge URL and the other
       healthy one as the backup (stored in the database, so no redeploy)
    4. the dashboard client (lib/bridge.ts) fails over to the backup in the
       same request, so one dead tunnel is invisible to the user
    5. a tunnel that stays dead is recycled (new hostname) after a short
       grace period, never touching the healthy one

  It is idempotent and safe to run every 2 minutes. Log: logs\stack.log.

  Manual run: powershell -ExecutionPolicy Bypass -File .\scripts\watch-tunnel.ps1
#>
param(
  [switch]$Force,
  # start-all.ps1 already holds logs\start-all.lock while calling this script;
  # it does not hold the tunnel lock, so the child may still take it.
  [switch]$IgnoreStackLock
)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$base = Split-Path -Parent $root
$tunnelDir = Join-Path $base "tunnel"
$cloudflared = Join-Path $tunnelDir "cloudflared.exe"
$logDir = Join-Path $root "logs"
$stateFile = Join-Path $logDir "tunnels.json"
$urlFile = Join-Path $logDir "tunnel-url.txt"
$appUrl = "https://whatsappmarketingtool-main.vercel.app"
$apiKey = if ($env:WA_BRIDGE_API_KEY) { $env:WA_BRIDGE_API_KEY } else { "CHANGE_THIS_TO_YOUR_SECRET_KEY_786" }
$slotNames = @("a", "b")

New-Item -ItemType Directory -Force -Path $logDir | Out-Null

function Write-Log($message) {
  try { Add-Content -Path (Join-Path $logDir "stack.log") -Value ("[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $message) } catch { }
}

if (-not (Test-Path $cloudflared)) { Write-Log "watch-tunnel: cloudflared not found at $cloudflared"; exit 0 }

# ---------------------------------------------------------------- worker secret
$workerSecret = ""
$workerEnvFile = Join-Path $root ".env.worker"
if (Test-Path $workerEnvFile) {
  $line = Select-String -Path $workerEnvFile -Pattern '^\s*WORKER_SECRET\s*=' | Select-Object -First 1
  if ($line) { $workerSecret = ($line.Line -replace '^\s*WORKER_SECRET\s*=\s*', '').Trim().Trim('"').Trim("'") }
}

# ---------------------------------------------------------------------- locks
function Try-Lock([string]$path) {
  try { return [System.IO.File]::Open($path, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None) }
  catch { return $null }
}

$watchLockPath = Join-Path $logDir "tunnel-watch.lock"
$watchLock = Try-Lock $watchLockPath
if (-not $watchLock) { exit 0 }   # another supervisor run is active

$stackLock = $null
if (-not $IgnoreStackLock) {
  $stackLock = Try-Lock (Join-Path $logDir "start-all.lock")
  if (-not $stackLock) { $watchLock.Dispose(); exit 0 }   # start-all is busy; it will call us
}

try {
  # ------------------------------------------------------------------- state
  $slotState = @{}
  foreach ($slot in $slotNames) {
    $slotState[$slot] = @{ url = ""; pid = 0; startedAt = $null; lastOkAt = $null; badSinceAt = $null }
  }
  $state = @{ published = $null; publishedBackup = $null; publishedAt = $null; lastRestartAt = $null }

  if (Test-Path $stateFile) {
    try {
      $old = Get-Content $stateFile -Raw | ConvertFrom-Json
      foreach ($slot in $slotNames) {
        $o = $old.slots.$slot
        if (-not $o) { continue }
        $slotState[$slot].url = [string]$o.url
        $slotState[$slot].pid = [int]$o.pid
        $slotState[$slot].startedAt = $o.startedAt
        $slotState[$slot].lastOkAt = $o.lastOkAt
        $slotState[$slot].badSinceAt = $o.badSinceAt
      }
      $state.published = $old.published
      $state.publishedBackup = $old.publishedBackup
      $state.publishedAt = $old.publishedAt
      $state.lastRestartAt = $old.lastRestartAt
    } catch { Write-Log "watch-tunnel: could not read tunnels.json ($($_.Exception.Message))" }
  }

  function Save-State {
    $payload = @{
      slots = @{}
      published = $state.published
      publishedBackup = $state.publishedBackup
      publishedAt = $state.publishedAt
      lastRestartAt = $state.lastRestartAt
      updatedAt = (Get-Date).ToString("o")
    }
    foreach ($slot in $slotNames) { $payload.slots[$slot] = $slotState[$slot] }
    try { $payload | ConvertTo-Json -Depth 5 -Compress | Set-Content -Path $stateFile -Encoding UTF8 } catch { }
  }

  # The home router's DNS likes to cache the NXDOMAIN of a brand-new quick-tunnel
  # hostname for hours. The tunnel itself is perfectly fine (Vercel resolves it
  # through public DNS), so a local "name does not exist" must never mark a slot
  # dead - that would recycle a working tunnel and rotate the URL forever.
  $dnsCache = @{}
  function Resolve-PublicIp([string]$hostName) {
    if ($dnsCache.ContainsKey($hostName)) { return $dnsCache[$hostName] }
    $ip = $null
    foreach ($server in @("8.8.8.8", "8.8.4.4")) {
      try {
        $answer = Resolve-DnsName -Name $hostName -Server $server -Type A -ErrorAction Stop |
          Where-Object { $_.IPAddress } | Select-Object -First 1
        if ($answer) { $ip = $answer.IPAddress; break }
      } catch { }
    }
    $dnsCache[$hostName] = $ip
    return $ip
  }

  function Test-Health([string]$url) {
    if (-not $url) { return $false }
    try {
      $response = Invoke-WebRequest -Uri "$url/health" -UseBasicParsing -TimeoutSec 10
      if ($response.StatusCode -eq 200) {
        $data = $response.Content | ConvertFrom-Json
        return ($data.status -eq $true)
      }
    } catch {
      # System DNS failed. Retry the same URL against the real Cloudflare edge IP.
      $hostName = ([uri]$url).Host
      $ip = Resolve-PublicIp $hostName
      if ($ip -and (Get-Command curl.exe -ErrorAction SilentlyContinue)) {
        try {
          $raw = & curl.exe -s -m 12 --resolve "$($hostName):443:$ip" "$url/health"
          if ($LASTEXITCODE -eq 0 -and $raw) {
            $data = $raw | ConvertFrom-Json
            return ($data.status -eq $true)
          }
        } catch { }
      }
    }
    return $false
  }

  function Stop-Slot([string]$slot) {
    $s = $slotState[$slot]
    if ($s.pid) {
      $proc = Get-Process -Id $s.pid -ErrorAction SilentlyContinue
      if ($proc -and $proc.ProcessName -eq "cloudflared") {
        try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch { }
      }
    }
    $s.pid = 0
    $s.url = ""
    $s.badSinceAt = $null
  }

  function Start-Slot([string]$slot) {
    Stop-Slot $slot
    $logPath = Join-Path $logDir "tunnel-$slot.log"
    Remove-Item $logPath -Force -ErrorAction SilentlyContinue
    Remove-Item "$logPath.out" -Force -ErrorAction SilentlyContinue

    $started = Start-Process -FilePath $cloudflared `
      -ArgumentList "tunnel", "--url", "http://localhost:3000", "--no-autoupdate", "--protocol", "http2", "--edge-ip-version", "4" `
      -WorkingDirectory $tunnelDir -WindowStyle Hidden -PassThru `
      -RedirectStandardError $logPath -RedirectStandardOutput "$logPath.out"

    $newUrl = $null
    for ($i = 0; $i -lt 75; $i++) {
      Start-Sleep -Seconds 1
      if (Test-Path $logPath) {
        $match = Select-String -Path $logPath -Pattern "https://[a-z0-9-]+\.trycloudflare\.com" -AllMatches -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($match) { $newUrl = $match.Matches[0].Value; break }
      }
      if ($started.HasExited) { break }
    }

    $slotState[$slot].pid = $started.Id
    $slotState[$slot].startedAt = (Get-Date).ToString("o")
    $slotState[$slot].badSinceAt = $null
    if ($newUrl) {
      $slotState[$slot].url = $newUrl
      Write-Log "watch-tunnel: slot $slot tunnel up: $newUrl"
    } else {
      $slotState[$slot].url = ""
      Write-Log "watch-tunnel: slot $slot started but no URL yet (see logs\tunnel-$slot.log)"
    }
  }

  function Publish-Urls([string]$primary, [string]$backup) {
    if (-not $workerSecret) { Write-Log "watch-tunnel: WORKER_SECRET missing, cannot publish $primary"; return $null }
    $body = @{ url = $primary }
    if ($backup -and $backup -ne $primary) { $body.backupUrl = $backup }
    if ($apiKey) { $body.key = $apiKey }
    try {
      return Invoke-RestMethod -Method Post -Uri "$appUrl/api/bridge/url" `
        -Headers @{ Authorization = "Bearer $workerSecret" } `
        -Body ($body | ConvertTo-Json -Compress) -ContentType "application/json" -TimeoutSec 45
    } catch {
      Write-Log "watch-tunnel: publish failed: $($_.Exception.Message)"
      return $null
    }
  }

  # ------------------------------------------------- adopt an existing tunnel
  # First run after an upgrade: a single tunnel from start-all.ps1 may already
  # be running. Keep it instead of starting two brand-new hostnames.
  $anyUrl = ($slotNames | Where-Object { $slotState[$_].url }) | Select-Object -First 1
  if (-not $anyUrl -and (Test-Path $urlFile)) {
    $cached = (Get-Content $urlFile -Raw).Trim()
    if ($cached -and (Test-Health $cached)) {
      $candidate = Get-Process cloudflared -ErrorAction SilentlyContinue | Sort-Object StartTime | Select-Object -First 1
      $slotState["a"].url = $cached
      $slotState["a"].pid = if ($candidate) { $candidate.Id } else { 0 }
      $slotState["a"].startedAt = (Get-Date).ToString("o")
      $slotState["a"].lastOkAt = (Get-Date).ToString("o")
      Write-Log "watch-tunnel: adopted existing tunnel as slot a: $cached"
    }
  }

  # ------------------------------------------------ make sure every slot runs
  foreach ($slot in $slotNames) {
    $s = $slotState[$slot]
    $proc = if ($s.pid) { Get-Process -Id $s.pid -ErrorAction SilentlyContinue } else { $null }
    $alive = $proc -and $proc.ProcessName -eq "cloudflared"
    if (-not $alive) {
      $s.pid = 0
      $s.url = ""
    }
    if (-not $s.pid -or -not $s.url) {
      Start-Slot $slot
      Save-State
    }
  }

  # --------------------------------------------------------- health snapshot
  $now = Get-Date
  $healthy = @()
  foreach ($slot in $slotNames) {
    $s = $slotState[$slot]
    if (Test-Health $s.url) {
      $s.lastOkAt = $now.ToString("o")
      $s.badSinceAt = $null
      $healthy += $slot
    } elseif (-not $s.badSinceAt) {
      $s.badSinceAt = $now.ToString("o")
    }
  }

  # ------------------------------------------------------- recycle dead slots
  $toRestart = @()
  foreach ($slot in $slotNames) {
    $s = $slotState[$slot]
    if (-not $s.url) { continue }
    if ($healthy -contains $slot) { continue }
    $since = if ($s.badSinceAt) { [datetime]$s.badSinceAt } else { $now }
    $startedAt = if ($s.startedAt) { [datetime]$s.startedAt } else { $now.AddHours(-1) }
    if (($now - $startedAt).TotalSeconds -lt 150) { continue }    # still warming up
    if (($now - $since).TotalMinutes -ge 3) { $toRestart += $slot }
  }

  $lastRestart = if ($state.lastRestartAt) { [datetime]$state.lastRestartAt } else { $now.AddHours(-1) }
  if ($toRestart.Count -gt 0 -and ($now - $lastRestart).TotalSeconds -lt 60) {
    Write-Log "watch-tunnel: restart throttled for slot(s) $($toRestart -join ',')"
    $toRestart = @()
  }

  foreach ($slot in $toRestart) {
    Write-Log "watch-tunnel: recycling slot $slot (unhealthy since $($slotState[$slot].badSinceAt))"
    Stop-Slot $slot
    Start-Slot $slot
    Save-State
  }
  if ($toRestart.Count -gt 0) { $state.lastRestartAt = (Get-Date).ToString("o") }

  # Re-check after recycling so a freshly created tunnel can be published.
  $healthy = @()
  foreach ($slot in $slotNames) {
    if (Test-Health ($slotState[$slot].url)) { $healthy += $slot }
  }

  # ------------------------------------------------------------ choose + publish
  $primary = $null
  $secondary = $null
  $preferredSlot = $null
  if ($state.published) {
    $preferredSlot = $slotNames | Where-Object { $slotState[$_].url -eq $state.published } | Select-Object -First 1
  }
  $order = @()
  if ($preferredSlot) { $order += $preferredSlot }
  $order += $slotNames

  foreach ($slot in $order) {
    if ($healthy -notcontains $slot) { continue }
    $candidate = $slotState[$slot].url
    if (-not $candidate) { continue }
    if (-not $primary) { $primary = $candidate }
    elseif (-not $secondary -and $candidate -ne $primary) { $secondary = $candidate }
  }

  if (-not $primary) {
    # Nobody answers right now: keep the most recent URL published anyway so the
    # dashboard recovers on its own as soon as the tunnel does.
    foreach ($slot in $slotNames) {
      if ($slotState[$slot].url) { $primary = $slotState[$slot].url; break }
    }
    if ($primary) { Write-Log "watch-tunnel: no healthy tunnel, keeping $primary" }
  }

  if ($primary) {
    [System.IO.File]::WriteAllText($urlFile, $primary)
    $changed = ($primary -ne $state.published) -or ($secondary -ne $state.publishedBackup)
    $stale = -not $state.publishedAt -or ((Get-Date) - [datetime]$state.publishedAt).TotalMinutes -ge 10
    if ($Force -or $changed -or $stale) {
      $result = Publish-Urls $primary $secondary
      if ($result) {
        $state.published = $primary
        $state.publishedBackup = $secondary
        $state.publishedAt = (Get-Date).ToString("o")
        $backupLabel = if ($secondary) { $secondary } else { "-" }
        Write-Log "watch-tunnel: primary=$primary backup=$backupLabel reachable=$($result.reachable)"

        if ($result.reachable -ne "yes" -and $secondary -and $secondary -ne $primary) {
          # Vercel cannot see the primary but the pool has another tunnel: flip.
          Write-Log "watch-tunnel: primary not reachable from the app, switching to backup $secondary"
          $flipped = Publish-Urls $secondary $primary
          if ($flipped -and $flipped.reachable -eq "yes") {
            $state.published = $secondary
            $state.publishedBackup = $primary
            $state.publishedAt = (Get-Date).ToString("o")
            [System.IO.File]::WriteAllText($urlFile, $secondary)
            Write-Log "watch-tunnel: flipped primary to $secondary"
          }
        }
        Save-State
      }
    } else {
      Save-State
    }
  } else {
    Write-Log "watch-tunnel: no tunnel URL available yet"
    Save-State
  }

  # ------------------------------------------------- drop untracked processes
  $tracked = @($slotNames | ForEach-Object { $slotState[$_].pid } | Where-Object { $_ })
  Get-Process cloudflared -ErrorAction SilentlyContinue | Where-Object { $tracked -notcontains $_.Id } | ForEach-Object {
    try { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue } catch { }
  }
} catch {
  Write-Log "watch-tunnel error: $($_.Exception.Message)"
} finally {
  if ($stackLock) { $stackLock.Dispose() }
  $watchLock.Dispose()
  Remove-Item $watchLockPath -Force -ErrorAction SilentlyContinue
}

exit 0
