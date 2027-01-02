$ErrorActionPreference = 'Continue'
$BridgeStatus = 'down'
$Subs = -1
$ExpH = 'n/a'
$Stuck = -1
$Pending = -1
$TunnelStatus = 'down'

try {
  $hz = Invoke-RestMethod -Uri 'http://127.0.0.1:8790/healthz' -TimeoutSec 3
  if ($hz.ok) {
    $BridgeStatus = 'ok'
    $Subs = $hz.active_subscriptions
    $ExpH = if ($null -ne $hz.soonest_subscription_expiry_hours) { "$($hz.soonest_subscription_expiry_hours)h" } else { 'none' }
    $Stuck = if ($null -ne $hz.stuck_claimed_tasks) { $hz.stuck_claimed_tasks } else { 0 }
    $Pending = $hz.counts.pending
  }
} catch {}

try {
  $th = Invoke-RestMethod -Uri 'http://127.0.0.1:8791/health?details=true' -TimeoutSec 3
  $cp = $th.components.'control-plane'.status
  $probe = $th.components.mcp.details.startup_probe.state
  if ($th.ready -and $cp -eq 'ok') {
    $TunnelStatus = "ready(cp=$cp,probe=$probe)"
  } else {
    $TunnelStatus = "degraded(ready=$($th.ready),cp=$cp,probe=$probe)"
  }
} catch {}

$Alerts = @()
if ($BridgeStatus -ne 'ok') { $Alerts += 'BRIDGE_DOWN' }
if ($TunnelStatus -notlike 'ready*') { $Alerts += 'TUNNEL_ISSUE' }
if ($Subs -eq 0) { $Alerts += 'SUBSCRIPTION_EXPIRED' }
if ($Stuck -gt 0) { $Alerts += "STUCK_CLAIMED=$Stuck" }

$Line = "gd-dot-bridge: 8790=$BridgeStatus | 8791=$TunnelStatus | subs=$Subs(exp=$ExpH) | pending=$Pending | stuck_claimed=$Stuck"
if ($Alerts.Count -gt 0) {
  Write-Output "$Line | ALERT=$($Alerts -join ',')"
  exit 1
}
Write-Output "$Line | OK"
exit 0
