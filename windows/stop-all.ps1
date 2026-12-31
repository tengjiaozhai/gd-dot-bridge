$ErrorActionPreference = 'SilentlyContinue'
$Root = Split-Path -Parent $PSScriptRoot
$DataDir = Join-Path $Root 'data'

foreach ($name in @('tunnel', 'bridge')) {
  $pidFile = Join-Path $DataDir "$name.pid"
  if (Test-Path $pidFile) {
    $raw = (Get-Content $pidFile -Raw).Trim()
    if ($raw -match '^\d+$') {
      $procId = [int]$raw
      $p = Get-Process -Id $procId -ErrorAction SilentlyContinue
      if ($p) {
        Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
        Write-Output "STOPPED $name pid=$procId"
      }
    }
    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
  }
}
