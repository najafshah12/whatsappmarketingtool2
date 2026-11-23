<#
.SYNOPSIS
  Keeps Windows awake for as long as this process runs.

.DESCRIPTION
  Belt-and-braces for the 24/7 bridge host: even after the power plan is set to
  "never sleep", some drivers, vendor utilities or policy refreshes can put the
  machine back to sleep. This script calls SetThreadExecutionState(ES_CONTINUOUS
  | ES_SYSTEM_REQUIRED) in a loop, which tells Windows "do not idle-suspend".

  It does NOT stop a manual shutdown, a critical-battery shutdown or a closed
  laptop lid (those are deliberate actions). Screen can still turn off - that is
  fine, the bridge keeps running.

  Started automatically by the scheduled task "WhatsAppCRM-KeepAwake" (see
  scripts\install-autostart.ps1).
#>
param()

Add-Type -Namespace Win32Power -Name Native -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true)]
public static extern uint SetThreadExecutionState(uint esFlags);
'@

$ES_CONTINUOUS = 0x80000000
$ES_SYSTEM_REQUIRED = 0x00000001
$flags = [uint32]($ES_CONTINUOUS -bor $ES_SYSTEM_REQUIRED)

while ($true) {
  # Re-assert every 45 seconds: cheap, and survives a power-plan refresh.
  [void][Win32Power.Native]::SetThreadExecutionState($flags)
  Start-Sleep -Seconds 45
}
