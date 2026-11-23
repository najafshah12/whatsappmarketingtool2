<#
.SYNOPSIS
  Installs (or removes) the auto-start watchdog for the WhatsApp CRM stack.

.DESCRIPTION
  Registers a scheduled task that runs scripts\start-all.ps1 at logon and every
  3 minutes. The script is idempotent: healthy services are left alone, and a
  dead bridge / revoked Cloudflare tunnel / stopped worker is restarted
  automatically. A new tunnel URL is pushed to the deployed app immediately
  (stored in the database), so no redeploy is needed.

  Install:  powershell -ExecutionPolicy Bypass -File .\scripts\install-autostart.ps1
  Remove:   powershell -ExecutionPolicy Bypass -File .\scripts\install-autostart.ps1 -Remove
#>
param([switch]$Remove)

$taskName = "WhatsAppCRM-Stack"
$publishTaskName = "WhatsAppCRM-PublishUrl"
$script = Join-Path $PSScriptRoot "start-all.ps1"
$publishScript = Join-Path $PSScriptRoot "publish-bridge-url.ps1"

if ($Remove) {
  foreach ($name in @($taskName, $publishTaskName)) {
    Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
    Write-Host "Removed scheduled task '$name'."
  }
  exit 0
}

if (-not (Test-Path $script)) { throw "start-all.ps1 not found next to this script." }
if (-not (Test-Path $publishScript)) { throw "publish-bridge-url.ps1 not found next to this script." }

$action = New-ScheduledTaskAction -Execute "powershell.exe" `
  -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$script`" -Quiet"

$triggers = @(
  (New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME),
  (New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 3))
)

$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 10)

$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $triggers -Settings $settings `
  -Principal $principal -Force `
  -Description "Keeps the WhatsApp CRM bridge, Cloudflare tunnel and campaign worker running." | Out-Null

Write-Host "Installed scheduled task '$taskName'."
Write-Host "  - runs at logon"
Write-Host "  - re-checks every 3 minutes"
Write-Host "  - log: logs\stack.log"

# Separate, tiny task: keeps the app's stored bridge URL in sync with the
# current quick-tunnel hostname. Runs every 2 minutes so a URL change is
# published even if a start-all run is interrupted (sleep, logoff, reboot).
$publishAction = New-ScheduledTaskAction -Execute "powershell.exe" `
  -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$publishScript`""

$publishTriggers = @(
  (New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME),
  (New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 2))
)

$publishSettings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5)

Register-ScheduledTask -TaskName $publishTaskName -Action $publishAction -Trigger $publishTriggers -Settings $publishSettings `
  -Principal $principal -Force `
  -Description "Publishes the current Cloudflare tunnel URL to the dashboard (self-heal)." | Out-Null

Write-Host "Installed scheduled task '$publishTaskName'."
Write-Host "  - runs at logon"
Write-Host "  - re-checks every 2 minutes"
Write-Host "  - log: logs\stack.log"
