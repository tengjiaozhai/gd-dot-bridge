$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$EnvFile = Join-Path $Root '.env'
$DataDir = Join-Path $Root 'data'

if (-not (Test-Path $EnvFile)) {
  throw ".env not found at $EnvFile"
}

New-Item -ItemType Directory -Force -Path $DataDir | Out-Null

# Load .env into current process (children spawned by Start-Process inherit them)
Get-Content $EnvFile | ForEach-Object {
  $line = $_.Trim()
  if (-not $line -or $line.StartsWith('#')) { return }
  $idx = $line.IndexOf('=')
  if ($idx -le 0) { return }
  $k = $line.Substring(0, $idx).Trim()
  $v = $line.Substring($idx + 1).Trim().Trim('"').Trim("'")
  [Environment]::SetEnvironmentVariable($k, $v, 'Process')
}

if (-not $env:BRIDGE_PORT) { $env:BRIDGE_PORT = '8790' }
if (-not $env:TUNNEL_HEALTH_ADDR) { $env:TUNNEL_HEALTH_ADDR = '127.0.0.1:8791' }

$StopScript = Join-Path $PSScriptRoot 'stop-all.ps1'
if (Test-Path $StopScript) {
  & $StopScript
}

# Start bridge-server.mjs detached
$NodeCmd = (Get-Command node.exe -ErrorAction Stop).Source
$BridgeScript = Join-Path $Root 'src\bridge-server.mjs'
$BridgeOut = Join-Path $DataDir 'bridge.out.log'
$BridgeErr = Join-Path $DataDir 'bridge.err.log'
$BridgeProc = Start-Process -FilePath $NodeCmd `
  -ArgumentList @('--use-env-proxy', $BridgeScript) `
  -WorkingDirectory $Root `
  -WindowStyle Hidden `
  -RedirectStandardOutput $BridgeOut `
  -RedirectStandardError $BridgeErr `
  -PassThru
Set-Content -Path (Join-Path $DataDir 'bridge.pid') -Value $BridgeProc.Id -NoNewline

# Wait briefly for /healthz
$Healthy = $false
for ($i = 0; $i -lt 15; $i++) {
  Start-Sleep -Milliseconds 500
  try {
    $null = Invoke-RestMethod -Uri "http://127.0.0.1:$($env:BRIDGE_PORT)/healthz" -TimeoutSec 2 -ErrorAction Stop
    $Healthy = $true
    break
  } catch {}
}
if (-not $Healthy) {
  throw "gd-dot-bridge failed to become healthy on 127.0.0.1:$($env:BRIDGE_PORT)"
}

# Start tunnel-client-runtime.exe detached
if (-not $env:CONTROL_PLANE_TUNNEL_ID -or $env:CONTROL_PLANE_TUNNEL_ID -eq 'tunnel_replace_me') {
  throw 'CONTROL_PLANE_TUNNEL_ID is missing or placeholder.'
}
if (-not $env:CONTROL_PLANE_API_KEY -or $env:CONTROL_PLANE_API_KEY -eq 'sk-replace-me') {
  throw 'CONTROL_PLANE_API_KEY is missing or placeholder.'
}

$TunnelBin = Join-Path $Root 'bin\tunnel-client-runtime.exe'
if (-not (Test-Path $TunnelBin)) {
  throw "tunnel-client-runtime.exe not found at $TunnelBin"
}

$env:MCP_SERVER_URL = "http://127.0.0.1:$($env:BRIDGE_PORT)/mcp"
$env:MCP_OAUTH_DISCOVERY = 'disabled'
$env:HEALTH_LISTEN_ADDR = $env:TUNNEL_HEALTH_ADDR
$env:ADMIN_UI_ENABLED = 'false'

if ($env:MCP_LOOPBACK_TOKEN) {
  $env:MCP_EXTRA_HEADERS = 'Authorization: env:GD_TUNNEL_AUTH'
  $env:GD_TUNNEL_AUTH = "Bearer $($env:MCP_LOOPBACK_TOKEN)"
}

$TunnelOut = Join-Path $DataDir 'tunnel.out.log'
$TunnelErr = Join-Path $DataDir 'tunnel.err.log'
$TunnelProc = Start-Process -FilePath $TunnelBin `
  -ArgumentList @('run') `
  -WorkingDirectory $Root `
  -WindowStyle Hidden `
  -RedirectStandardOutput $TunnelOut `
  -RedirectStandardError $TunnelErr `
  -PassThru
Set-Content -Path (Join-Path $DataDir 'tunnel.pid') -Value $TunnelProc.Id -NoNewline

Write-Output "STARTED bridge_pid=$($BridgeProc.Id) tunnel_pid=$($TunnelProc.Id)"
