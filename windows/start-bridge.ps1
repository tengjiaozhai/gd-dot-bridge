$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$EnvFile = Join-Path $Root '.env'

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
Write-Host "Starting gd-dot-bridge on http://127.0.0.1:$($env:BRIDGE_PORT)/mcp"
& node --use-env-proxy (Join-Path $Root 'src\bridge-server.mjs')
