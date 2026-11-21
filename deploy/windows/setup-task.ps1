# Register the Guoway app as a Windows scheduled task:
#   - auto-start on user logon
#   - watchdog trigger every minute: relaunch the app after it dies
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

# Trigger 1: start at logon.
$logon = New-ScheduledTaskTrigger -AtLogOn

# Trigger 2: watchdog. Task Scheduler's -RestartCount only covers a failure to
# launch the action; it does NOT fire when the app itself exits with a non-zero
# code. A once-trigger repeated every minute turns the task into a watchdog:
# while the app is alive the task is Running and -MultipleInstances IgnoreNew
# makes the extra fires no-ops; once the app dies the next fire relaunches it.
$watchdog = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
  -RepetitionInterval (New-TimeSpan -Minutes 1)
# Do not pass -RepetitionDuration: omitting it means "repeat indefinitely".
# [TimeSpan]::MaxValue / ::Zero both produce a Duration that Task Scheduler
# rejects with "the task XML contains a value which is incorrectly formatted".

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger @($logon, $watchdog) `
  -Settings $settings -Force `
  -Description 'Guoway customer service app: start on logon, watchdog relaunch every minute' | Out-Null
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
