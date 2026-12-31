param([switch]$LogToFile)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$EnvFile = Join-Path $Root '.env'
$DataDir = Join-Path $Root 'data'

if (Test-Path $EnvFile) {
  Get-Content $EnvFile | ForEach-Object {
    $line = $_.Trim()
    if (-not $line -or $line.StartsWith('#')) { return }
    $idx = $line.IndexOf('=')
    if ($idx -le 0) { return }
    $k = $line.Substring(0, $idx).Trim()
    $v = $line.Substring($idx + 1).Trim().Trim('"').Trim("'")
    [Environment]::SetEnvironmentVariable($k, $v, 'Process')
  }
}

if (-not $env:BRIDGE_PORT) { $env:BRIDGE_PORT = '8790' }
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null

$BridgeScript = Join-Path $Root 'src\bridge-server.mjs'
if ($LogToFile) {
  $LogFile = Join-Path $DataDir 'bridge.log'
  "$(Get-Date -Format o) [start-bridge] Starting gd-dot-bridge on http://127.0.0.1:$($env:BRIDGE_PORT)/mcp" | Out-File -FilePath $LogFile -Append -Encoding utf8
  $ErrorActionPreference = 'Continue'
  & node --use-env-proxy $BridgeScript *>> $LogFile
  exit $LASTEXITCODE
} else {
  Write-Host "Starting gd-dot-bridge on http://127.0.0.1:$($env:BRIDGE_PORT)/mcp"
  & node --use-env-proxy $BridgeScript
  exit $LASTEXITCODE
}
