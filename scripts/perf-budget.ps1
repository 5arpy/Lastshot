<#
Perf budget check for the free (Lite) app. Fails (exit 1) when a budget is passed.
  .\scripts\perf-budget.ps1 [-Exe <lastshot.exe>] [-Dist <dist folder>] [-IdleRamMb <measured private MB, optional>]
Budgets live in scripts\perf-budget.json. The exe and dist are checked on any machine;
idle RAM is checked only when -IdleRamMb is given (measure it in the sandbox: tray idle, replay off).
Run `npm run build` first so dist\ is current.
#>
param(
  [string]$Exe = (Join-Path $PSScriptRoot '..\..\target\release\lastshot.exe'),
  [string]$Dist = (Join-Path $PSScriptRoot '..\dist'),
  [double]$IdleRamMb = -1
)
$b = Get-Content (Join-Path $PSScriptRoot 'perf-budget.json') -Raw | ConvertFrom-Json
$fail = 0
function Check($name, $value, $max, $unit) {
  $ok = $value -le $max
  '{0,-34} {1,10:N0} {2}  (budget {3:N0})  {4}' -f $name, $value, $unit, $max, $(if ($ok) { 'ok' } else { 'OVER' })
  if (-not $ok) { $script:fail++ }
}
if (Test-Path $Exe) { Check 'exe size' (Get-Item $Exe).Length $b.exeBytes 'B' } else { "exe not found: $Exe (skipped)" }
$assets = Join-Path $Dist 'assets'
if (-not (Test-Path $assets)) { throw "dist\assets missing: build with the single-file plugin removed (npm run build)" }
$index = Get-ChildItem $assets -Filter 'index-*.js' | Sort-Object Length -Descending | Select-Object -First 1
Check 'startup chunk (index)' $index.Length $b.startupChunkBytes 'B'
$html = Get-Content (Join-Path $Dist 'index.html') -Raw
Check 'index.html' $html.Length $b.indexHtmlBytes 'B'
$biggest = Get-ChildItem $assets -Filter '*.js' | Where-Object { $_.Name -notlike 'index-*' -and $_.Name -notlike 'App-*' } | Sort-Object Length -Descending | Select-Object -First 1
Check ("largest lazy chunk ($($biggest.Name))") $biggest.Length $b.lazyChunkBytes 'B'
$app = Get-ChildItem $assets -Filter 'App-*.js' | Select-Object -First 1
if ($app) { Check 'App chunk (main window)' $app.Length $b.appChunkBytes 'B' }
if ($IdleRamMb -ge 0) { Check 'tray idle RAM' $IdleRamMb $b.idleRamMb 'MB' }
if ($fail) { "FAILED: $fail budget(s) over"; exit 1 } else { 'perf budget ok' }
