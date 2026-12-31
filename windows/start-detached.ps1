param([switch]$IncludeTunnel)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$PsExe = (Get-Command powershell.exe -ErrorAction Stop).Source

$BridgeScript = Join-Path $PSScriptRoot 'start-bridge.ps1'
$BridgeCmd = "`"$PsExe`" -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$BridgeScript`" -LogToFile"
$r1 = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
  CommandLine = $BridgeCmd
  CurrentDirectory = $Root
}
Write-Output "DETACHED_BRIDGE ReturnValue=$($r1.ReturnValue) ProcessId=$($r1.ProcessId)"

if ($IncludeTunnel) {
  $TunnelScript = Join-Path $PSScriptRoot 'start-tunnel.ps1'
  $TunnelCmd = "`"$PsExe`" -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$TunnelScript`" -LogToFile"
  $r2 = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine = $TunnelCmd
    CurrentDirectory = $Root
  }
  Write-Output "DETACHED_TUNNEL ReturnValue=$($r2.ReturnValue) ProcessId=$($r2.ProcessId)"
}
