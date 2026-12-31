param([switch]$LogToFile)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$EnvFile = Join-Path $Root '.env'
$DataDir = Join-Path $Root 'data'

if (-not (Test-Path $EnvFile)) {
  throw ".env not found at $EnvFile"
}

Get-Content $EnvFile | ForEach-Object {
  $line = $_.Trim()
  if (-not $line -or $line.StartsWith('#')) { return }
  $idx = $line.IndexOf('=')
  if ($idx -le 0) { return }
  $k = $line.Substring(0, $idx).Trim()
  $v = $line.Substring($idx + 1).Trim().Trim('"').Trim("'")
  [Environment]::SetEnvironmentVariable($k, $v, 'Process')
}

if (-not $env:CONTROL_PLANE_TUNNEL_ID -or $env:CONTROL_PLANE_TUNNEL_ID -eq 'tunnel_replace_me') {
  throw 'CONTROL_PLANE_TUNNEL_ID is missing or placeholder.'
}
if (-not $env:CONTROL_PLANE_API_KEY -or $env:CONTROL_PLANE_API_KEY -eq 'sk-replace-me') {
  throw 'CONTROL_PLANE_API_KEY is missing or placeholder.'
}

$Bin = Join-Path $Root 'bin\tunnel-client-runtime.exe'
if (-not (Test-Path $Bin)) {
  throw "tunnel-client-runtime.exe not found at $Bin"
}

if (-not $env:BRIDGE_PORT) { $env:BRIDGE_PORT = '8790' }
if (-not $env:TUNNEL_HEALTH_ADDR) { $env:TUNNEL_HEALTH_ADDR = '127.0.0.1:8791' }

$env:MCP_SERVER_URL = "http://127.0.0.1:$($env:BRIDGE_PORT)/mcp"
$env:MCP_OAUTH_DISCOVERY = 'disabled'
$env:HEALTH_LISTEN_ADDR = $env:TUNNEL_HEALTH_ADDR
$env:ADMIN_UI_ENABLED = 'false'

if ($env:MCP_LOOPBACK_TOKEN) {
  $env:MCP_EXTRA_HEADERS = 'Authorization: env:GD_TUNNEL_AUTH'
  $env:GD_TUNNEL_AUTH = "Bearer $($env:MCP_LOOPBACK_TOKEN)"
}

New-Item -ItemType Directory -Force -Path $DataDir | Out-Null

if ($LogToFile) {
  $LogFile = Join-Path $DataDir 'tunnel.log'
  "$(Get-Date -Format o) [start-tunnel] Starting tunnel-client-runtime for $($env:CONTROL_PLANE_TUNNEL_ID) -> $($env:MCP_SERVER_URL)" | Out-File -FilePath $LogFile -Append -Encoding utf8
  $ErrorActionPreference = 'Continue'
  & $Bin run *>> $LogFile
  exit $LASTEXITCODE
} else {
  Write-Host "Starting tunnel-client-runtime for $($env:CONTROL_PLANE_TUNNEL_ID) -> $($env:MCP_SERVER_URL)"
  & $Bin run
  exit $LASTEXITCODE
}
