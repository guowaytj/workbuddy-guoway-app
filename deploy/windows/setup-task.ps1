# Register the Guoway app as a Windows scheduled task:
#   - auto-start on user logon
#   - restart every minute after a crash (up to 999 times)
#   - no execution time limit, single instance only
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File deploy\windows\setup-task.ps1 [-TaskName GuowayApp] [-Port 8787]
param(
  [string]$TaskName = 'GuowayApp',
  [int]$Port = 8787
)

$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$appDir = Split-Path -Parent (Split-Path -Parent $here)
$cmdPath = Join-Path $here 'start-app.cmd'

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Warning 'node is not on PATH; set NODE_EXE in start-app.cmd to the absolute node.exe path'
}

$action = New-ScheduledTaskAction -Execute $cmdPath -WorkingDirectory $appDir
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
  -Settings $settings -Force `
  -Description 'Guoway customer service app: auto-start on logon, restart on failure' | Out-Null
Write-Output "task registered: $TaskName"

$state = (Get-ScheduledTask -TaskName $TaskName).State
if ($state -ne 'Running') {
  Start-ScheduledTask -TaskName $TaskName
} else {
  Write-Output "task already running: $TaskName"
}

# First start reads .env and opens the WebSocket; poll instead of a fixed sleep.
$health = $null
$deadline = (Get-Date).AddSeconds(20)
while (-not $health -and (Get-Date) -lt $deadline) {
  try {
    $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/healthz" -TimeoutSec 2
  } catch {
    Start-Sleep -Seconds 1
  }
}
if ($health) {
  Write-Output ("healthz: " + ($health | ConvertTo-Json -Compress))
} else {
  Write-Output 'healthz failed: no response within 20s'
}

try {
  $s = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/status" -TimeoutSec 5
  Write-Output ("status: lifecycle=" + $s.lifecycle + " connected=" + $s.connected)
} catch {
  Write-Output ("status failed: " + $_.Exception.Message)
}
