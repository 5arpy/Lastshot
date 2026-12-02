# Distribution manifests

Ready to submit, **not submitted**. Do this when a release is public:

1. Take the real file names and the SHA-256 of each release asset (`Get-FileHash <file>`), and replace `REPLACE_WITH_SHA256_OF_THE_RELEASE_FILE` and the version in every file here.
2. **winget:** copy `winget/` to `manifests/5/5arpy/Lastshot/<version>/` in a fork of `microsoft/winget-pkgs`, run `winget validate --manifest <folder>`, then open the pull request (or use `wingetcreate`).
3. **Scoop:** put `scoop/lastshot.json` in a bucket (`scoop bucket add` on your own repo, or submit it to `ScoopInstaller/Extras`). `checkver` and `autoupdate` keep it current after that.

The short description in all three is the app's one pitch (`src/lib/pitch.ts`); a test fails if they drift.
