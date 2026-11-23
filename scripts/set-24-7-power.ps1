<#
.SYNOPSIS
  Makes this PC a reliable 24/7 host for the WhatsApp bridge.

.DESCRIPTION
  Why this exists: a laptop that sleeps after 30 minutes kills the WhatsApp
  socket, the tunnel and the campaign worker. This script removes every automatic
  sleep/hibernate path and stops Windows Update from rebooting the machine while
  it is in use.

  What it changes (all reversible from Settings > Power):
    - Sleep: never (AC and battery)
    - Hibernate: never (AC and battery)
    - Hard disk: never turns off
    - Lid close: does nothing (so the laptop can run shut)
    - Screen: turns off after 15 minutes (saves power, PC stays awake)
    - Windows Update: no automatic reboot while a user is signed in

  Run it from an elevated PowerShell (UAC prompt):
    powershell -ExecutionPolicy Bypass -File scripts\set-24-7-power.ps1
#>
param()

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$logDir = Join-Path $root "logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$log = Join-Path $logDir "power-setup.log"

function Write-Log($message) {
  $line = "[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $message
  Add-Content -Path $log -Value $line
}

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  # On many systems the current user can change the active power scheme without
  # elevation; if a setting is rejected, run this script as administrator.
  Write-Log "note: running without elevation - if a setting below is rejected, re-run as administrator"
}

Write-Log "=== 24/7 power setup started ==="

# Never sleep / hibernate on AC (charger) or DC (battery).
powercfg /change standby-timeout-ac 0
powercfg /change standby-timeout-dc 0
powercfg /change hibernate-timeout-ac 0
powercfg /change hibernate-timeout-dc 0
powercfg /change disk-timeout-ac 0
powercfg /change disk-timeout-dc 0
powercfg /change monitor-timeout-ac 15
powercfg /change monitor-timeout-dc 15
Write-Log "sleep/hibernate/disk timeouts disabled, screen off after 15 min"

# Closing the lid must not suspend the bridge.
powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0
powercfg /setdcvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0
# Hybrid sleep and unattended sleep can still sneak in on some drivers.
powercfg /setacvalueindex SCHEME_CURRENT SUB_SLEEP HYBRIDSLEEP 0 2>$null
powercfg /setdcvalueindex SCHEME_CURRENT SUB_SLEEP HYBRIDSLEEP 0 2>$null
powercfg /setactive SCHEME_CURRENT
Write-Log "lid-close action set to 'do nothing' on AC and battery"

# Do not reboot automatically while somebody is signed in (updates install,
# the restart happens on the next manual shutdown/reboot).
$auKey = "HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU"
try {
  New-Item -Path $auKey -Force | Out-Null
  Set-ItemProperty -Path $auKey -Name "NoAutoRebootWithLoggedOnUsers" -Value 1 -Type DWord
  Write-Log "Windows Update auto-reboot disabled while signed in"
} catch {
  Write-Log "could not set the update policy: $($_.Exception.Message)"
}

# Show the resulting values so the log is self-explanatory.
Write-Log "--- effective values ---"
foreach ($pair in @(
  @{ Name = "sleep"; Key = "SUB_SLEEP"; Setting = "STANDBYIDLE" },
  @{ Name = "hibernate"; Key = "SUB_SLEEP"; Setting = "HIBERNATEIDLE" },
  @{ Name = "disk"; Key = "SUB_DISK"; Setting = "DISKIDLE" },
  @{ Name = "lid close"; Key = "SUB_BUTTONS"; Setting = "LIDACTION" }
)) {
  $out = powercfg /query SCHEME_CURRENT $pair.Key $pair.Setting 2>$null
  $ac = ($out | Select-String "Current AC Power Setting Index" | Select-Object -First 1).Line
  $dc = ($out | Select-String "Current DC Power Setting Index" | Select-Object -First 1).Line
  Write-Log ("{0,-10} {1} | {2}" -f $pair.Name, ($ac -replace '\s+', ' '), ($dc -replace '\s+', ' '))
}

Write-Log "=== done - keep the charger connected ==="
