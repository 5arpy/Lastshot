<#
.SYNOPSIS
  One place for the app version. The version lives in package.json,
  src-tauri/tauri.conf.json and src-tauri/Cargo.toml; nobody edits them by hand.

  VERSION (repo root) holds the NEXT release, e.g. 2.0.0.
  version.ps1 -Print            show the dev stamp, e.g. 2.0.0-dev.37+ab12cd3 (N = commits since the last v* tag)
  version.ps1 -Set              write the dev stamp into the three files (run before every build; build-pro.ps1 does it)
  version.ps1 -Reset            write 2.0.0-dev back (what gets committed, so merges never fight over the stamp)
  version.ps1 -Release auto     bump (auto|major|minor|patch), write VERSION + files, add a CHANGELOG section drafted
                                from the commits since the last tag, commit and tag vX.Y.Z. Never pushes.
  -Root = folder whose files are written (default: this repo); -GitDir / -Ref = where git history comes from.
#>
param([switch]$Print, [switch]$Set, [switch]$Reset, [ValidateSet('', 'auto', 'major', 'minor', 'patch')][string]$Release = '',
      [string]$Root = (Split-Path $PSScriptRoot), [string]$GitDir = (Split-Path $PSScriptRoot), [string]$Ref = 'HEAD')
$ErrorActionPreference = 'Stop'
function G { $o = & git -C $GitDir @args 2>$null; if ($LASTEXITCODE -ne 0) { return $null }; $o }
$base = (Get-Content (Join-Path $Root 'VERSION') -Raw).Trim()
if ($base -notmatch '^\d+\.\d+\.\d+$') { throw "VERSION must be X.Y.Z, got '$base'" }
$tag = G describe --tags --abbrev=0 --match 'v*' $Ref
$n = if ($tag) { [int](G rev-list --count "$tag..$Ref") } else { [int](G rev-list --count $Ref) }
$sha = G rev-parse --short=7 $Ref
$dirty = [bool](G status --porcelain --untracked-files=no -- . ':!package.json' ':!src-tauri/tauri.conf.json' ':!src-tauri/Cargo.toml' ':!src-tauri/Cargo.lock' ':!VERSION' ':!CHANGELOG.md')
$stamp = "$base-dev.$n+$sha" + $(if ($dirty -and $Ref -eq 'HEAD') { '.dirty' } else { '' })

function Write-Version([string]$v) {
  $pj = Join-Path $Root 'package.json'; $tc = Join-Path $Root 'src-tauri\tauri.conf.json'; $ct = Join-Path $Root 'src-tauri\Cargo.toml'
  foreach ($p in $pj, $tc) {
    $s = [IO.File]::ReadAllText($p)
    $s = [regex]::Replace($s, '(?m)^(\s*"version":\s*")[^"]*(")', "`${1}$v`$2", 1)
    [IO.File]::WriteAllText($p, $s)
  }
  $s = [IO.File]::ReadAllText($ct)
  $s = ([regex]'(?m)^version = "[^"]*"').Replace($s, "version = `"$v`"", 1)
  [IO.File]::WriteAllText($ct, $s)
  Write-Host "version -> $v"
}

if ($Print) { $stamp; return }
if ($Set) { Write-Version $stamp; return }
if ($Reset) { Write-Version "$base-dev"; return }
if ($Release) {
  if (-not $tag) { throw 'No v* tag to count from.' }
  $subjects = @(G log --no-merges --format=%s "$tag..$Ref")
  if (-not $subjects.Count) { throw "No commits since $tag." }
  $kind = $Release
  if ($kind -eq 'auto') {
    $kind = if ($subjects -match '(?i)BREAKING|^\w+(\(.+\))?!:') { 'major' } elseif ($subjects -match '(?i)^(feat|add|new|redesign)') { 'minor' } else { 'patch' }
  }
  $cur = [version](($tag -replace '^v', ''))
  $new = switch ($kind) { 'major' { "$($cur.Major + 1).0.0" } 'minor' { "$($cur.Major).$($cur.Minor + 1).0" } default { "$($cur.Major).$($cur.Minor).$($cur.Build + 1)" } }
  # A VERSION that already looks ahead (2.0.0 while the tag is 1.9.1) is the user's choice: keep it if higher.
  if ([version]$base -gt [version]$new) { $new = $base }
  Write-Version $new
  Set-Content (Join-Path $Root 'VERSION') $new -Encoding ascii
  $cl = Join-Path $Root 'CHANGELOG.md'
  $lines = $subjects | ForEach-Object { "- $_" }
  $sec = "## [$new] - $(Get-Date -Format 'yyyy-MM-dd')`n`n### Changes (drafted from commits; edit before publishing)`n`n" + ($lines -join "`n") + "`n`n"
  $txt = [IO.File]::ReadAllText($cl)
  $txt = $txt -replace '(?m)^## \[Unreleased\]', ("## [Unreleased]`n`n" + $sec.TrimEnd() + "`n`n_(previous Unreleased notes follow)_") 
  [IO.File]::WriteAllText($cl, $txt)
  & git -C $GitDir add VERSION package.json src-tauri/tauri.conf.json src-tauri/Cargo.toml CHANGELOG.md
  & git -C $GitDir commit -m "Release $new" | Out-Null
  & git -C $GitDir tag "v$new"
  Write-Host "Released $new ($kind) and tagged v$new. Review CHANGELOG.md, then push when ready."
  return
}
Write-Host $stamp
