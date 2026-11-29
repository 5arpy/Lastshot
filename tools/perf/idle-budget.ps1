<#
  The idle budget: starts an isolated test copy of Lastshot in four states, lets its own
  perf sampler (LASTSHOT_PERF_LOG=1) write for -Minutes each, prints one table, and quits
  the copy. NEVER run while a game or a full-screen app runs: it needs -NoGameRunning to
  say you checked. The copy has its own profile under %TEMP%\lastshot-e2e-perf-*, no tray
  icon, no global hotkeys, off-screen windows, no sound, replay off.

  States:  tray   started like Windows does (--autostart): no window, no WebView
           main   the main window open (off-screen)
           hub    the main window plus the snip hub open (start_snip 'hub'; it captures
                  the desktop into the test profile only, deleted with the profile)
           layers main window, Studio layers on "always" (the layer window is warm);
                  the other states use "off" (cold)

  Usage:   .\idle-budget.ps1 -Exe D:\path\Lastshot.exe -NoGameRunning [-Minutes 5] [-States tray,main,hub,layers]
  Output:  a table (also saved as idle-budget.txt) and the raw perf.log per state.
  Quit:    states with a window quit through the app's own quit_app command; the tray state
           has no window to ask, so the process tree of the PID this script started is closed.
  Not yet run (a game was running when it was written).
#>
param(
  [Parameter(Mandatory)][string]$Exe,
  [switch]$NoGameRunning,
  [int]$Minutes = 5,
  [string[]]$States = @('tray', 'main', 'hub', 'layers'),
  [int]$Port = 9351
)
$ErrorActionPreference = 'Stop'
if (-not $NoGameRunning) { throw 'Pass -NoGameRunning to confirm no game or full-screen app is running (test copies are forbidden then).' }
if (-not (Test-Path $Exe)) { throw "No such exe: $Exe" }
function RamPct { $o = Get-CimInstance Win32_OperatingSystem; [int](100 * (1 - $o.FreePhysicalMemory / $o.TotalVisibleMemorySize)) }
if ((RamPct) -ge 70) { throw "RAM is $(RamPct)%: start below 70%." }
$node = (Get-Command node -ErrorAction Stop).Source
$cdp = Join-Path $PSScriptRoot 'cdp.mjs'
$root = Join-Path $env:TEMP ("lastshot-e2e-perf-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Force $root | Out-Null
$invoke = "(window.__TAURI_INTERNALS__||window.__TAURI__.core).invoke"

function Start-Copy($prof, $argList, $layers) {
  New-Item -ItemType Directory -Force "$prof\AppData\Roaming\Lastshot", "$prof\AppData\Local", "$prof\Videos\Lastshot" | Out-Null
  $s = [ordered]@{
    bufferSeconds = 15; targetFps = 30; bitrateKbps = 4000; codec = 'h264'; monitorIndex = 0
    captureSystemAudio = $false; captureMicrophone = $false; outputDir = "$prof\Videos\Lastshot"; libraryFolders = @()
    hotkeySave = 'Ctrl+Alt+Shift+F9'; hotkeyToggle = 'Ctrl+Alt+Shift+F10'; hotkeySnip = 'Ctrl+Alt+Shift+F11'; hotkeyRecord = 'Ctrl+Alt+Shift+F12'
    openTrimmerAfterSave = $false; minimizeToTray = $true; autostartBuffer = $false; playSaveSound = $false
    controlBar = 'off'; studioLayers = $layers; performanceMode = $true; launchAtStartup = $false; checkUpdatesOnStartup = $false
    shortcuts = @{}; uiScale = 1.0; modules = @('snip', 'clips')
  }
  [IO.File]::WriteAllText("$prof\AppData\Roaming\Lastshot\settings.json", ($s | ConvertTo-Json -Depth 8))
  $psi = New-Object Diagnostics.ProcessStartInfo $Exe
  if ($argList) { $psi.Arguments = $argList }
  $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true
  $e = @{
    APPDATA = "$prof\AppData\Roaming"; LOCALAPPDATA = "$prof\AppData\Local"; USERPROFILE = $prof
    LASTSHOT_TEST_INSTANCE = '1'; LASTSHOT_NO_WATCHDOG = '1'; LASTSHOT_PERF_LOG = '1'
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$Port --disable-features=CalculateNativeWinOcclusion --disable-backgrounding-occluded-windows --disable-renderer-backgrounding"
  }
  foreach ($k in $e.Keys) { $psi.EnvironmentVariables[$k] = [string]$e[$k] }
  [Diagnostics.Process]::Start($psi)
}
function Cdp($expr) { & $node $cdp $Port $expr 2>&1 | Out-Null }
function Wait-Page {
  for ($i = 0; $i -lt 60; $i++) {
    try {
      $c = New-Object Net.Sockets.TcpClient
      $t = $c.ConnectAsync('127.0.0.1', $Port)
      if ($t.Wait(400) -and $c.Connected) { $c.Close(); Start-Sleep -Seconds 3; return $true }
    } catch {}
    Start-Sleep -Seconds 1
  }
  $false
}
function Field($r, $k) { if ($r -match "(?:^| )$k=([0-9.]+)") { [double]$Matches[1] } else { $null } }

function Summarise($log, $state) {
  $rows = @(Get-Content $log | Where-Object { $_ -match ' up_s=' })
  $rows = @($rows | Select-Object -Skip 1)   # the first sample still includes start-up
  if ($rows.Count -eq 0) { return [pscustomobject]@{ State = $state; Samples = 0 } }
  $pct = @($rows | ForEach-Object { Field $_ 'cpu_pct' } | Where-Object { $_ -ne $null })
  $self = @($rows | ForEach-Object { Field $_ 'self_ms' })
  $last = $rows[-1]
  [pscustomobject]@{
    State = $state; Samples = $rows.Count
    'CPU avg %' = [math]::Round(($pct | Measure-Object -Average).Average, 2)
    'CPU max %' = [math]::Round(($pct | Measure-Object -Maximum).Maximum, 2)
    'WS MB' = Field $last 'ws_mb'; 'Private MB' = Field $last 'private_mb'
    Handles = Field $last 'handles'; Threads = Field $last 'threads'; WebView2 = Field $last 'webview2'
    'Sampler ms/10s' = [math]::Round(($self | Measure-Object -Average).Average, 2)
  }
}

$table = @()
foreach ($state in $States) {
  if ((RamPct) -ge 85) { Write-Output "RAM $(RamPct)%: stopping before '$state'"; break }
  $prof = Join-Path $root $state
  $layers = if ($state -eq 'layers') { 'always' } else { 'off' }
  $a = if ($state -eq 'tray') { '--autostart' } else { '' }
  Write-Output "[$state] starting ($Minutes min)"
  $p = Start-Copy $prof $a $layers
  try {
    if ($state -ne 'tray') {
      if (-not (Wait-Page)) { throw "[$state] the copy did not open its page" }
      if ($state -eq 'hub') { Cdp "$invoke('start_snip',{mode:'hub'})" }
    }
    Start-Sleep -Seconds ($Minutes * 60)
  } finally {
    if ($state -ne 'tray' -and -not $p.HasExited) { Cdp "$invoke('quit_app')"; [void]$p.WaitForExit(8000) }
    if (-not $p.HasExited) { & taskkill /T /F /PID $p.Id 2>&1 | Out-Null }   # only the PID started above
  }
  $log = "$prof\AppData\Roaming\Lastshot\perf.log"
  if (Test-Path $log) { $table += Summarise $log $state } else { $table += [pscustomobject]@{ State = $state; Samples = 0 } }
}
$out = ($table | Format-Table -AutoSize | Out-String)
$out
$out | Set-Content -Encoding utf8 "$root\idle-budget.txt"
Write-Output "Raw perf.log per state and this table: $root"
