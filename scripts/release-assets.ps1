<#
Prepares a GitHub release the way the app's updater expects (docs/RELEASING.md):
  .\scripts\release-assets.ps1 -Version 2.0.1 -Exe <lastshot.exe> [-Setup <setup.exe>] -Notes notes.md [-Prerelease] [-Publish]
- copies the files under their release names into dist-release\<version>\
  (lastshot_windows_x64.exe, Lastshot_<version>_x64-setup.exe);
- writes SHA256SUMS.txt (sha256sum format);
- checks the notes: the known headings, a summary line, nothing private
  (user folders, drive paths, e-mail addresses);
- with -Publish, creates the release with gh (a pre-release with -Prerelease).
Exits 1 when a check fails, so nothing half-ready is published.
#>
param(
  [Parameter(Mandatory)][string]$Version,
  [Parameter(Mandatory)][string]$Exe,
  [string]$Setup = '',
  [Parameter(Mandatory)][string]$Notes,
  [switch]$Prerelease,
  [switch]$Publish,
  [string]$Repo = '5arpy/Lastshot'
)
$ErrorActionPreference = 'Stop'
$v = $Version.TrimStart('v')
if ($v -notmatch '^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$') { Write-Host "Not a version: $Version"; exit 1 }
$isPre = $v.Contains('-')
if ($isPre -ne [bool]$Prerelease) { Write-Host "A version with '-' is a beta: pass -Prerelease for it (and only for it)."; exit 1 }

$fail = @()
$body = Get-Content $Notes -Raw
$heads = [regex]::Matches($body, '(?m)^#{2,3}\s+(\S+)') | ForEach-Object { $_.Groups[1].Value.ToLower() }
$known = 'important','new','added','fixed','fixes','changed','improved','known','download','downloads','install','assets','security'
if (-not ($heads | Where-Object { $known -contains $_ })) { $fail += 'The notes have none of the headings the app knows (## New, ## Fixed, ## Important fixes ...).' }
$unknown = $heads | Where-Object { $known -notcontains $_ }
if ($unknown) { Write-Host "Note: headings the app shows under their own name: $($unknown -join ', ')" }
$summary = ($body -split "`n" | Where-Object { $_.Trim() -and $_ -notmatch '^\s*#' } | Select-Object -First 1)
if (-not $summary -or $summary -match '^\s*[-*]') { $fail += 'Start with one or two sentences (the summary the notice shows) before the first heading.' }
if ($body -match '(?i)[a-z]:\\users\\|\\Users\\|/Users/|[A-Z]:\\[A-Za-z]') { $fail += 'The notes contain a local path.' }
if ($body -match '[\w.+-]+@[\w-]+\.[\w.]+' -and $body -notmatch 'noreply') { $fail += 'The notes contain an e-mail address.' }
if ($fail) { $fail | ForEach-Object { Write-Host "release-assets: $_" }; exit 1 }

$out = Join-Path $PSScriptRoot "..\dist-release\$v"
New-Item -ItemType Directory -Force $out | Out-Null
$files = @()
$portable = Join-Path $out 'lastshot_windows_x64.exe'
Copy-Item $Exe $portable -Force; $files += $portable
if ($Setup) { $s = Join-Path $out "Lastshot_${v}_x64-setup.exe"; Copy-Item $Setup $s -Force; $files += $s }
$size = (Get-Item $portable).Length
if ($size -gt 10485760) { Write-Host "release-assets: the exe is $size bytes, over 10 MB."; exit 1 }
$sums = $files | ForEach-Object { '{0}  {1}' -f (Get-FileHash $_ -Algorithm SHA256).Hash.ToLower(), (Split-Path $_ -Leaf) }
$sumsPath = Join-Path $out 'SHA256SUMS.txt'
[IO.File]::WriteAllText($sumsPath, (($sums -join "`n") + "`n"))
$files += $sumsPath
Write-Host "Ready in $out"
$sums | ForEach-Object { Write-Host "  $_" }

if ($Publish) {
  $ghArgs = @('release', 'create', "v$v", '--repo', $Repo, '--title', "Lastshot v$v$(if ($isPre) { ' (beta)' })", '--notes-file', $Notes)
  if ($isPre) { $ghArgs += '--prerelease' }
  $ghArgs += $files
  & gh @ghArgs
  if ($LASTEXITCODE -ne 0) { exit 1 }
}
exit 0
