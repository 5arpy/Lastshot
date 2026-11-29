<#
The free Lastshot exe must stay at or under 10,000,000 bytes (the project's rule).
  .\scripts\size-check.ps1 [-Exe <lastshot.exe>] [-Limit 10000000] [-Warn 9900000]
Exits 1 when the exe is over the limit, so a release or a CI step fails instead of
shipping a bigger free build. Prints the headroom either way; under -Warn it says
the next feature needs a size plan (move something less used out of the free build).
#>
param(
  [string]$Exe = (Join-Path $PSScriptRoot '..\src-tauri\target\release\lastshot.exe'),
  [long]$Limit = 10000000,
  [long]$Warn = 9900000
)
if (-not (Test-Path $Exe)) { Write-Host "size-check: $Exe not found (build with: npx tauri build --no-bundle)"; exit 1 }
$n = (Get-Item $Exe).Length
$left = $Limit - $n
'{0}: {1:N0} bytes, limit {2:N0}, headroom {3:N0} bytes' -f (Split-Path $Exe -Leaf), $n, $Limit, $left
if ($n -gt $Limit) { Write-Host 'size-check: OVER the 10 MB limit for the free exe. Move a less-used feature to Pro or free bytes first.'; exit 1 }
if ($n -gt $Warn) { Write-Host 'size-check: under the limit, but close. The next feature needs a size plan.' }
exit 0
