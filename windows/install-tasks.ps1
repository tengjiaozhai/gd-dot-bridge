$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$User = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name

function Register-BridgeTask {
  param(
    [string]$TaskName,
    [string]$ScriptPath,
    [switch]$WithLogonTrigger
  )
  $psExe = (Get-Command powershell.exe -ErrorAction Stop).Source
  $conhostExe = Join-Path $env:WINDIR 'System32\conhost.exe'
  $psArgs = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$ScriptPath`" -LogToFile"
  if (Test-Path $conhostExe) {
    # Windows 10/11 headless console host prevents a blank Windows Terminal window (and accidental 0xC000013A close)
    $action = New-ScheduledTaskAction -Execute $conhostExe -Argument "--headless `"$psExe`" $psArgs" -WorkingDirectory $Root
  } else {
    $action = New-ScheduledTaskAction -Execute $psExe -Argument $psArgs -WorkingDirectory $Root
  }
  $principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew

  if ($WithLogonTrigger) {
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $User
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
    Write-Output "REGISTERED $TaskName (AtLogOn)"
  } else {
    Register-ScheduledTask -TaskName $TaskName -Action $action -Principal $principal -Settings $settings -Force | Out-Null
    Write-Output "REGISTERED $TaskName (OnDemand)"
  }
}

$tasks = @(
  @{ Name = 'gd-dot-bridge-server'; Script = (Join-Path $PSScriptRoot 'start-bridge.ps1') },
  @{ Name = 'gd-dot-bridge-tunnel'; Script = (Join-Path $PSScriptRoot 'start-tunnel.ps1') }
)

foreach ($t in $tasks) {
  try {
    Register-BridgeTask -TaskName $t.Name -ScriptPath $t.Script -WithLogonTrigger
  } catch {
    Write-Output "ATLOGON_FAILED $($t.Name): $($_.Exception.Message)"
    Register-BridgeTask -TaskName $t.Name -ScriptPath $t.Script
  }
}
