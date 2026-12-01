[CmdletBinding()]
param(
  [string]$Config = 'config/live-rotation.toml',
  [switch]$NoScanner,
  [switch]$Foreground,
  [int]$WaitForExitSeconds = 180
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Split-Path -Parent $PSScriptRoot)).Path
$data = Join-Path $root 'data'
New-Item -ItemType Directory -Force -Path $data | Out-Null
$stopPath = Join-Path $data 'rotation.stop'
$watch = Join-Path $PSScriptRoot 'watch-rotation.ps1'
if (-not [IO.Path]::IsPathRooted($Config)) { $Config = Join-Path $root $Config }

function Get-RotationProcesses {
  $items = [System.Collections.Generic.List[object]]::new()
  foreach ($entry in @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)) {
    $command = [string]$entry.CommandLine
    if (-not $command -or $command.IndexOf($root, [StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
    $role = $null
    if ($entry.Name -eq 'powershell.exe' -and $command.IndexOf('watch-rotation.ps1', [StringComparison]::OrdinalIgnoreCase) -ge 0) {
      $role = 'watchdog'
    } elseif ($entry.Name -eq 'node.exe' -and $command.IndexOf('apps/executor/src/main.ts', [StringComparison]::OrdinalIgnoreCase) -ge 0) {
      $role = 'executor'
    } elseif ($entry.Name -eq 'node.exe' -and $command.IndexOf('apps/scanner/src/main.ts', [StringComparison]::OrdinalIgnoreCase) -ge 0) {
      $role = 'scanner'
    }
    if ($role) { $items.Add([pscustomobject]@{ Role = $role; ProcessId = [int]$entry.ProcessId }) }
  }
  return $items.ToArray()
}

function Wait-ForRotationExit {
  param([int]$TimeoutSeconds)
  $deadline = (Get-Date).AddSeconds([Math]::Max(10, $TimeoutSeconds))
  while ((Get-Date) -lt $deadline) {
    $remaining = @(Get-RotationProcesses)
    if ($remaining.Count -eq 0) { return $true }
    Start-Sleep -Seconds 1
  }
  $ids = (@(Get-RotationProcesses) | ForEach-Object { '{0}:{1}' -f $_.Role, $_.ProcessId }) -join ', '
  throw ('Previous rotation did not exit within {0}s ({1}).' -f $TimeoutSeconds, $ids)
}

$existing = @(Get-RotationProcesses)
if ($existing.Count -gt 0) {
  if (-not (Test-Path -LiteralPath $stopPath)) {
    $ids = ($existing | ForEach-Object { '{0}:{1}' -f $_.Role, $_.ProcessId }) -join ', '
    Write-Host ('Rotation is already running ({0}). Run npm run rotation:stop before starting again.' -f $ids)
    exit 0
  }
  Write-Host 'Waiting for the previous rotation to finish its stop sequence...'
  [void](Wait-ForRotationExit -TimeoutSeconds $WaitForExitSeconds)
}

Remove-Item -LiteralPath $stopPath -Force -ErrorAction SilentlyContinue

if ($Foreground) {
  & $watch -Config $Config -NoScanner:$NoScanner
  exit
}

$statusPath = Join-Path $data 'rotation-watchdog.status.json'
$arguments = @(
  '-NoProfile',
  '-ExecutionPolicy', 'Bypass',
  '-File', $watch,
  '-Config', $Config
)
if ($NoScanner) { $arguments += '-NoScanner' }
$process = Start-Process -FilePath 'powershell.exe' `
  -ArgumentList $arguments `
  -WorkingDirectory $root `
  -WindowStyle Hidden `
  -PassThru
Start-Sleep -Seconds 3
Write-Host ('Watchdog launcher started (pid {0}).' -f $process.Id)

# Wait for a *fresh* definitive state instead of echoing whatever was already on
# disk. A stale status file is how a kill-switch block looked like a successful
# start on 2026-12-01: two starts printed an old RUNNING/BLOCKED blob and exited
# 16 seconds later, so the bot sat idle for 12 days without anyone noticing.
$deadline = (Get-Date).AddSeconds(90)
$final = $null
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Seconds 2
  if (-not (Test-Path -LiteralPath $statusPath -PathType Leaf)) { continue }
  try { $status = Get-Content -LiteralPath $statusPath -Raw | ConvertFrom-Json } catch { continue }
  $age = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - [int64]$status.updatedAt
  if ($age -gt 15000) { continue }
  if ($status.state -eq 'RUNNING' -or $status.state -eq 'BLOCKED' -or $status.state -eq 'STOPPED') {
    $final = $status
    break
  }
}
if (-not $final) {
  Write-Host ''
  Write-Host 'Watchdog did not report a fresh state within 90s. Inspect:'
  Write-Host '  data/logs/rotation-watchdog-*.jsonl'
  Write-Host '  data/logs/executor-*.err.log'
  exit 1
}
$final | ConvertTo-Json -Depth 6
if ($final.state -ne 'RUNNING') {
  Write-Host ''
  Write-Host ('Rotation did NOT start: state={0} reason={1}' -f $final.state, $final.reason)
  $reason = [string]$final.reason
  if ($reason -match 'kill_switch') {
    Write-Host 'The persisted kill switch is still latched. Release it first:'
    Write-Host '  npm run rotation:release -- --confirm RELEASE-KILL-SWITCH'
    Write-Host '  npm run rotation:start'
  } elseif ($reason -match 'naked_inventory') {
    Write-Host 'A position is still open. Flatten it before restarting:'
    Write-Host '  npm run hedge:residual -- --batch <batchId> --confirm <batchId>'
  } elseif ($reason -match 'executor_startup_blocked') {
    # Read the executor's own stderr so the operator gets the real latch name
    # instead of "go look in the logs".
    $stderrPath = [string]$final.executor.stderr
    $detail = ''
    if ($stderrPath -and (Test-Path -LiteralPath $stderrPath)) {
      $detail = (Get-Content -LiteralPath $stderrPath -Tail 20 -ErrorAction SilentlyContinue) -join "`n"
    }
    if ($detail -match 'persisted_kill_switch_on') {
      Write-Host 'The persisted kill switch is still latched. Release it first:'
      Write-Host '  npm run rotation:release -- --confirm RELEASE-KILL-SWITCH'
      Write-Host '  npm run rotation:start'
    } elseif ($detail -match 'persisted_balance_mismatch') {
      Write-Host 'A persisted balance mismatch is latched. Reconcile before restarting:'
      Write-Host '  npm run execution:reconcile'
    } else {
      Write-Host 'The executor refused to start. Last stderr lines:'
      if ($detail) { Write-Host $detail } else { Write-Host '  (no stderr output captured)' }
    }
  }
  exit 1
}
Write-Host 'Rotation is RUNNING.'
