<#
.SYNOPSIS
  Deploy the QR bridge to an always-on Linux VM in one command.

.DESCRIPTION
  Copies the bridge to the VM, runs the bundled setup-vm.sh (Docker + Caddy +
  HTTPS), waits for /health, then points the dashboard at the new URL and
  disables the PC watchdog. After this the PC can be switched off.

  Prerequisites on the VM (Oracle Cloud "Always Free" instance):
    - Ubuntu image, public IP, SSH key
    - Security list / NSG allows TCP 80 and 443 (Oracle blocks them by default)

  Examples
    # Oracle Ubuntu image (default user "ubuntu"), fresh install
    powershell -ExecutionPolicy Bypass -File scripts\deploy-bridge-to-vm.ps1 `
      -SshHost 140.238.12.34 -SshUser ubuntu -SshKey $HOME\.ssh\oracle.key

    # Keep the already-linked numbers (copies auth_sessions to the VM)
    ... -WithSessions

  Note: if the numbers do not come up after copying sessions, scan the QR once
  on the VM - WhatsApp only allows one live link per number.

  Prerequisites on this PC: OpenSSH client (ssh.exe, scp.exe).
#>
param(
  [Parameter(Mandatory = $true)][string]$SshHost,        # VM public IP address
  [string]$SshUser = "ubuntu",
  [string]$HostName = "",                                 # default: <ip-with-dashes>.sslip.io
  [string]$SshKey = "",
  [string]$BridgeDir = (Join-Path (Split-Path -Parent $PSScriptRoot) "..\whatsapp-crm-api\whatsapp-crm-api"),
  [switch]$WithSessions
)

$ErrorActionPreference = "Stop"

if (-not (Get-Command ssh -ErrorAction SilentlyContinue)) { throw "ssh.exe not found. Enable 'OpenSSH Client' in Windows optional features." }
if (-not (Get-Command scp -ErrorAction SilentlyContinue)) { throw "scp.exe not found. Enable 'OpenSSH Client' in Windows optional features." }

$BridgeDir = (Resolve-Path $BridgeDir).Path
if (-not (Test-Path (Join-Path $BridgeDir "index.js"))) { throw "Bridge source not found at $BridgeDir" }

if (-not $HostName) { $HostName = ($SshHost -replace '\.', '-') + ".sslip.io" }

$sshArgs = @("-o", "StrictHostKeyChecking=accept-new")
if ($SshKey) { $sshArgs += @("-i", $SshKey) }
$scpArgs = $sshArgs
$remote = "$SshUser@$SshHost"

Write-Host "1/5  Packing the bridge ..." -ForegroundColor Cyan
$stage = Join-Path $env:TEMP ("wa-bridge-stage-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Force -Path $stage | Out-Null

$excludeNames = @("node_modules", "logs", ".git", "qr-account1.png")
Get-ChildItem -Path $BridgeDir -Force | Where-Object {
  $excludeNames -notcontains $_.Name -and $_.Name -ne ".env" -and
  ($WithSessions -or $_.Name -ne "auth_sessions")
} | Copy-Item -Destination $stage -Recurse -Force

# Never ship local secrets other than the ones setup-vm.sh writes itself.
Remove-Item (Join-Path $stage ".env") -Force -ErrorAction SilentlyContinue

$zip = Join-Path $env:TEMP "bridge-deploy.zip"
Remove-Item $zip -Force -ErrorAction SilentlyContinue
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($stage, $zip, [System.IO.Compression.CompressionLevel]::Optimal, $false)
Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue
Write-Host ("     {0:N1} KB -> {1}" -f ((Get-Item $zip).Length / 1KB), $zip) -ForegroundColor Green

Write-Host "2/5  Copying to the VM ..." -ForegroundColor Cyan
& scp @scpArgs $zip "${remote}:/tmp/bridge-deploy.zip"
if ($LASTEXITCODE -ne 0) { throw "scp failed. Check the IP, user and SSH key." }

Write-Host "3/5  Installing on the VM (Docker + Caddy + HTTPS) ..." -ForegroundColor Cyan
$remoteCmd = "sudo apt-get update -y && sudo apt-get install -y unzip && " +
  "sudo mkdir -p /opt/wa-bridge && sudo unzip -oq /tmp/bridge-deploy.zip -d /opt/wa-bridge && " +
  "cd /opt/wa-bridge && sudo bash setup-vm.sh $HostName"
& ssh @sshArgs $remote $remoteCmd
if ($LASTEXITCODE -ne 0) { throw "Remote setup failed. Re-run the command above on the VM to see the full output." }

Write-Host "4/5  Waiting for https://$HostName/health ..." -ForegroundColor Cyan
$url = "https://$HostName"
$ok = $false
for ($i = 0; $i -lt 36; $i++) {
  Start-Sleep -Seconds 5
  try {
    $health = Invoke-RestMethod -Uri "$url/health" -TimeoutSec 10
    if ($health.status) { $ok = $true; break }
  } catch { }
}
if (-not $ok) { throw "Bridge is not answering on https://$HostName. Check: ssh $remote 'docker logs wa-bridge' and port 443 in the Oracle security list." }
Write-Host "     bridge is live" -ForegroundColor Green

Write-Host "5/5  Pointing the dashboard at the VM ..." -ForegroundColor Cyan
$switch = Join-Path $PSScriptRoot "switch-bridge-to-vm.ps1"
& powershell -NoProfile -ExecutionPolicy Bypass -File $switch -Url $url
if ($LASTEXITCODE -ne 0) { throw "The bridge is live but publishing the URL failed. Run switch-bridge-to-vm.ps1 manually." }

Write-Host ""
Write-Host "Done. The PC can now be switched off." -ForegroundColor Green
Write-Host "Dashboard -> WhatsApp Accounts -> QR scan karke numbers link karein (agar WithSessions use nahi kiya)."
