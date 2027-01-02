param([switch]$IncludeTunnel)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$PsExe = (Get-Command powershell.exe -ErrorAction Stop).Source
$ConhostExe = Join-Path $env:WINDIR 'System32\conhost.exe'

$BridgeScript = Join-Path $PSScriptRoot 'start-bridge.ps1'
$BridgePsArgs = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$BridgeScript`" -LogToFile"
$BridgeCmd = if (Test-Path $ConhostExe) { "`"$ConhostExe`" --headless `"$PsExe`" $BridgePsArgs" } else { "`"$PsExe`" $BridgePsArgs" }
$r1 = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
  CommandLine = $BridgeCmd
  CurrentDirectory = $Root
}
Write-Output "DETACHED_BRIDGE ReturnValue=$($r1.ReturnValue) ProcessId=$($r1.ProcessId)"

if ($IncludeTunnel) {
  $TunnelScript = Join-Path $PSScriptRoot 'start-tunnel.ps1'
  $TunnelPsArgs = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$TunnelScript`" -LogToFile"
  $TunnelCmd = if (Test-Path $ConhostExe) { "`"$ConhostExe`" --headless `"$PsExe`" $TunnelPsArgs" } else { "`"$PsExe`" $TunnelPsArgs" }
  $r2 = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine = $TunnelCmd
    CurrentDirectory = $Root
  }
  Write-Output "DETACHED_TUNNEL ReturnValue=$($r2.ReturnValue) ProcessId=$($r2.ProcessId)"
}
