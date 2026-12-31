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
  $argStr = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$ScriptPath`" -LogToFile"
  $action = New-ScheduledTaskAction -Execute $psExe -Argument $argStr -WorkingDirectory $Root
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
