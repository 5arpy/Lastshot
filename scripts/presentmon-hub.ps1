<#
Does the capture layer (the hub/snip shortcut) disturb a game? Records the
game's frames with PresentMon while you press the shortcut a few times, then
says whether any frame stalled and whether the game left independent flip.

Run it only while you are at the PC and playing (it reads only the game's own
present timings; it records no picture and no sound):

  .\scripts\presentmon-hub.ps1 -PresentMon <path to PresentMon.exe> [-Process cs2.exe] [-Seconds 40]

PresentMon is Intel's MIT-licensed frame timing tool (GameTechDev/PresentMon
on GitHub); it needs an elevated console. While it records:
  1. play normally for about 5 s;
  2. press the hub shortcut, wait until the layer shows, press Esc;
  3. repeat 3-4 times, a few seconds apart;
  4. once in a while do nothing for 5 s (the baseline).
The script prints frame times (median, 99th percentile, worst), every frame
over 2x the median with its time, and the present modes it saw. A good result:
no long frames at the presses, and "Hardware: Independent Flip" (or
"Hardware Composed: Independent Flip") the whole time apart from while the
layer is on screen.
#>
param(
  [Parameter(Mandatory = $true)][string]$PresentMon,
  [string]$Process = 'cs2.exe',
  [int]$Seconds = 40,
  [string]$Csv = (Join-Path $env:TEMP 'lastshot-presentmon.csv')
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path $PresentMon)) { throw "PresentMon not found: $PresentMon" }
if (Test-Path $Csv) { Remove-Item $Csv -Force }

Write-Host "Recording $Process for $Seconds s. Press the hub shortcut a few times now (Esc closes it)." -ForegroundColor Cyan
# PresentMon 2.x flags (1.x used -process_name / -timed / -output_file too).
& $PresentMon --process_name $Process --timed $Seconds --output_file $Csv --terminate_after_timed --no_console_stats 2>$null
if (-not (Test-Path $Csv)) {
  # PresentMon 1.x spelling.
  & $PresentMon -process_name $Process -timed $Seconds -output_file $Csv -terminate_after_timed -no_top 2>$null
}
if (-not (Test-Path $Csv)) { throw "PresentMon wrote no file (is $Process running, and is the console elevated?)" }

$rows = Import-Csv $Csv
if (-not $rows.Count) { throw 'No frames were recorded.' }
$cols = $rows[0].PSObject.Properties.Name
# 2.x: FrameTime and CPUStartTime (ms); 1.x: MsBetweenPresents and TimeInSeconds.
$ftCol = @('MsBetweenPresents', 'FrameTime') | Where-Object { $cols -contains $_ } | Select-Object -First 1
$tCol = @('TimeInSeconds', 'CPUStartTime') | Where-Object { $cols -contains $_ } | Select-Object -First 1
if (-not $ftCol) { throw "Unknown CSV columns: $($cols -join ', ')" }

$frames = foreach ($r in $rows) {
  $ft = 0.0
  if ([double]::TryParse($r.$ftCol, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$ft)) {
    $t = 0.0
    if ($tCol) { [void][double]::TryParse($r.$tCol, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$t) }
    if ($tCol -eq 'CPUStartTime') { $t = $t / 1000.0 }
    [pscustomobject]@{ Ms = $ft; At = $t; Mode = $r.PresentMode }
  }
}
$sorted = $frames.Ms | Sort-Object
$n = $sorted.Count
$median = $sorted[[int]($n / 2)]
$p99 = $sorted[[math]::Min($n - 1, [int]($n * 0.99))]
$worst = $sorted[$n - 1]
$t0 = ($frames | Select-Object -First 1).At

''
'Frames: {0}   median {1:N2} ms   99th {2:N2} ms   worst {3:N2} ms' -f $n, $median, $p99, $worst
$long = $frames | Where-Object { $_.Ms -gt 2 * $median }
'Frames over 2x the median: {0}' -f @($long).Count
foreach ($f in ($long | Select-Object -First 40)) { '  at {0,7:N2} s: {1,7:N2} ms  ({2})' -f ($f.At - $t0), $f.Ms, $f.Mode }
''
'Present modes (frames):'
$frames | Group-Object Mode | Sort-Object Count -Descending | ForEach-Object { '  {0,-40} {1}' -f $_.Name, $_.Count }
''
'Mode changes:'
$prev = $null
foreach ($f in $frames) {
  if ($f.Mode -ne $prev) { '  at {0,7:N2} s -> {1}' -f ($f.At - $t0), $f.Mode; $prev = $f.Mode }
}
''
"CSV kept at $Csv (delete it when done)."
