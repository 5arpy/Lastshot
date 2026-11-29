# Runs one debug cargo command under the shared build lock, at BelowNormal, 2 jobs,
# only when RAM is below 85% (stops its own cargo tree if RAM passes 88%).
# Waits up to 40 min for the lock. Usage: cargo-locked.ps1 test --lib perf::
param([Parameter(ValueFromRemainingArguments)][string[]]$CargoArgs)
$ErrorActionPreference = 'Stop'
function RamPct { $o = Get-CimInstance Win32_OperatingSystem; [int](100 * (1 - $o.FreePhysicalMemory / $o.TotalVisibleMemorySize)) }
# The lock file comes from LASTSHOT_BUILD_LOCK, else it sits next to the repo folder.
$lockPath = if ($env:LASTSHOT_BUILD_LOCK) { $env:LASTSHOT_BUILD_LOCK } else { Join-Path $PSScriptRoot '..\..\..\.build.lock' }
$lock = $null
$until = (Get-Date).AddMinutes(40)
while (-not $lock) {
  try { $lock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None') }
  catch { if ((Get-Date) -gt $until) { Write-Output 'lock wait timed out'; exit 5 }; Start-Sleep -Seconds 20 }
}
try {
  while ((RamPct) -ge 85) { if ((Get-Date) -gt $until) { Write-Output 'RAM stayed high'; exit 3 }; Start-Sleep -Seconds 20 }
  $env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
  $env:CARGO_BUILD_JOBS = '2'
  ([Diagnostics.Process]::GetCurrentProcess()).PriorityClass = 'BelowNormal'
  Set-Location (Join-Path $PSScriptRoot '..\..\src-tauri')
  $p = Start-Process cargo -ArgumentList $CargoArgs -NoNewWindow -PassThru
  while (-not $p.HasExited) {
    if ((RamPct) -gt 88) { & taskkill /T /F /PID $p.Id | Out-Null; Write-Output 'RAM over 88%: stopped'; exit 4 }
    Start-Sleep -Seconds 10
  }
  exit $p.ExitCode
} finally { $lock.Dispose() }
