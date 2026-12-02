# Releasing Lastshot

Lastshot tells its users about new versions and updates itself in one click
(Settings › App › Updates). It reads the public release list of this
repository, so a release has to follow the few rules below.

## Versions and tracks

- Tags are versions: `v2.0.0`, `v2.0.1`, `v2.1.0-beta.1`, `v2.1.0-rc.1`.
  Other tags are ignored by the app.
- **Stable** = a normal GitHub release. **Beta** = a release marked
  *pre-release*, with a pre-release version (`-beta.N`, `-rc.N`).
- Order is semver: `2.0.0-beta.3` < `2.0.0-rc.1` < `2.0.0` < `2.0.1`.
- Stable users hear about stable releases; beta users (or anyone who turned
  on "Tell me about betas too") hear about both.
- Drafts are never seen by the app.

## Files (assets)

| File | For |
|---|---|
| `lastshot_windows_x64.exe` | the portable exe (the app swaps itself with it) |
| `Lastshot_<version>_x64-setup.exe` | the installer (installed copies run it passively) |
| `SHA256SUMS.txt` | checksums of both, `sha256sum` format |

The app checks every download against GitHub's own SHA-256 of the file (the
asset `digest`), and against `SHA256SUMS.txt` when GitHub gives none. A file
it cannot check is never installed: the user gets the release page instead.

## Release notes format

The app shows the notes in its "What's new" for every version between the
user's and the new one. Keep this shape:

```markdown
# Lastshot 2.0.1

One or two sentences: what this release is about. (The notice shows this.)

## Important fixes
- **Replays could lose their sound.** A replay saved right after start had no audio. (since 2.0.0-beta.2)

## New
- **Short title.** One or two sentences in plain words.

## Fixed
- **Short title.** What was wrong, now right.

## Changed
- ...

## Known limits
- ...

## Download
- `lastshot_windows_x64.exe`: portable. `Lastshot_2.0.1_x64-setup.exe`: installer.
```

- Headings the app knows (first word, any case): **Important** (fixes for
  serious problems: crashes, lost recordings, broken saves), **New** /
  Added, **Fixed**, **Changed** / Improved, **Known** limits. Download /
  Install / Assets are left out of the app. Other headings are shown under
  their own name.
- An important fix makes the update **Recommended** for users whose version
  has the problem. `(since x)` at the end says from which version the
  problem exists; without it, every older version counts.
- A bullet starting with `**Important:**` counts as an important fix in any
  section.
- Notes that don't follow the format are still shown, as plain lines.
- Public: no personal names, paths, screenshots of a PC or private plans.

## Steps

1. Build: `npx tauri build` (the installer) and keep the exe under 10 MB
   (`scripts/size-check.ps1`).
2. Prepare: `scripts/release-assets.ps1 -Version 2.0.1 -Exe <lastshot.exe> -Setup <setup.exe> -Notes notes.md`
   copies the files under their release names, writes `SHA256SUMS.txt` and
   checks the notes (format, nothing private). Add `-Publish` to create the
   GitHub release with `gh` (`-Prerelease` for a beta).
3. A beta that should reach users of the previous beta needs nothing else:
   the app asks for both tracks.
