# Contributing to Lastshot

Thanks for wanting to help. Bug fixes, small improvements, tests, docs and new features are all welcome, and so are questions. Please follow the [code of conduct](CODE_OF_CONDUCT.md).

## Picking something to work on

- Browse the [issues](https://github.com/5arpy/Lastshot/issues). Ones labelled [`good first issue`](https://github.com/5arpy/Lastshot/labels/good%20first%20issue) are small and well described, a good place to start.
- Say in the issue that you're working on it, so two people don't build the same thing.
- For anything bigger than a small fix (a new feature, a new dependency, a change to how capture, encoding or audio works), open an issue first and describe your plan. It saves you building something that can't be merged.
- Found a security problem? Don't open an issue; see [SECURITY.md](SECURITY.md).

## Setup (Windows 10 or 11)

Lastshot only builds on Windows: it talks to DXGI, Media Foundation and WASAPI through windows-rs. You need:

- **Rust** (stable) from [rustup](https://rustup.rs/)
- **Node.js** 20 or newer (the current LTS is fine; CI uses 20)
- **Microsoft C++ Build Tools** with the "Desktop development with C++" workload
- **WebView2**, which Windows 10 and 11 already have

The [Tauri prerequisites page](https://v2.tauri.app/start/prerequisites/) walks through all of these.

```powershell
npm ci                        # install the frontend dependencies
npm run tauri dev             # run the app with hot reload (the first build takes a while)
npx tauri build --no-bundle   # release exe: src-tauri\target\release\lastshot.exe
```

Build without extra cargo features. The `pro*` features in `src-tauri/Cargo.toml` switch on code that is not in this repository, so they won't compile here.

### Tests

CI runs these on every pull request, so run them before you push:

```powershell
npm run typecheck             # tsc --noEmit
npm test                      # vitest run
npm run build                 # cargo needs the built frontend (dist) to compile
cd src-tauri; cargo test
```

### Running beside an installed Lastshot

Only one Lastshot runs at a time, so a dev build would hand over to an installed copy that's already running, and the two would clash over the global shortcuts. Set `LASTSHOT_TEST_INSTANCE=1` to run a separate test copy instead: no tray icon, no global shortcuts (use the buttons), and it never touches the start-with-Windows setting. Its windows open far off screen unless you also set `LASTSHOT_TEST_ONSCREEN=1`. Point `APPDATA` and `LOCALAPPDATA` at an empty folder too, so it keeps its own settings:

```powershell
$d = "$env:TEMP\lastshot-dev"; New-Item -ItemType Directory -Force "$d\Roaming", "$d\Local" | Out-Null
$env:APPDATA = "$d\Roaming"; $env:LOCALAPPDATA = "$d\Local"
$env:LASTSHOT_TEST_INSTANCE = "1"; $env:LASTSHOT_TEST_ONSCREEN = "1"
npm run tauri dev             # or run a built lastshot.exe from this terminal
```

## Making a change

1. Fork the repository and clone your fork.
2. Make a branch off `main`: `git switch -c fix/short-description`.
3. Make your change, add tests where it makes sense, and run the checks above.
4. Commit with a sign-off: `git commit -s` (see [Sign your commits](#sign-your-commits-dco)).
5. Push to your fork and open a pull request against `main`. The template asks what you changed, why, and how you tested it.

Keep each pull request to one fix or one feature; small PRs get reviewed sooner. Say what you tested and on what: your Windows version, plus your GPU for anything that touches capture, encoding or audio. Add screenshots or a short clip for UI changes. Commit messages are a short summary, often with the area first (`Snip: ...`, `Editor: ...`).

## Project rules

These keep Lastshot what it promises to be. A PR that breaks one usually can't be merged as is, so ask early if one gets in your way.

- **The free exe stays at or under 10 MB** (10,000,000 bytes; check the size of `src-tauri\target\release\lastshot.exe`). Why: a small, portable download that starts fast is part of the point. Prefer what Windows already has (Media Foundation, WIC, WASAPI) over bundling a library, and compare the size before and after adding a crate.
- **Latency comes first.** Many users are in the middle of a competitive game.
  - No low-level keyboard or mouse hooks (`WH_KEYBOARD_LL`, `WH_MOUSE_LL`). Why: they put Lastshot in the path of every key press and mouse move, in every game.
  - Never knock a game out of independent flip, and add no input or display latency. Why: a window over a full-screen game can make Windows composite it, which adds about a frame of delay.
  - Audio paths the user hears add at most 20 ms. Why: more than that is noticeable in games and calls.
- **Privacy: nothing leaves the PC unless the user turns it on.** No telemetry, no analytics, no automatic uploads; network features are opt-in, like the update check. Why: clips and screenshots can contain anything that was on screen.
- **Licences: only MIT, BSD, Apache-2.0, zlib, ISC, MPL-2.0, or LGPL (dynamically linked)**, for code, crates and npm packages alike. No GPL code: GPL projects may inspire ideas, never code, so don't copy or translate it. Why: Lastshot is MIT and ships as a single exe, and GPL code would change the licence of the whole app. If a dependency's licence is unusual, ask in the PR.
- **Every key action has a mouse path, and tooltips read keys from the registry.** Each shortcut needs a button, menu row or right-click menu, and its tooltip shows the key from the shortcut registry (`src/lib/shortcuts.ts`), never a hard-coded key. Why: not everyone uses shortcuts, and users can rebind every key. `src/lib/mousePaths.test.ts` checks this.

## Code style

- **TypeScript** is strict (`strict`, `noUnusedLocals`, `noUnusedParameters`). There's no formatter config yet, so match the file you're in: 2-space indent, double quotes, semicolons, wide lines (up to about 160 characters).
- Put logic in small, pure helpers (most live in `src/lib/`) with a unit test next to them (`foo.ts` and `foo.test.ts`), and keep components thin.
- **Rust:** keep `cargo clippy` free of new warnings and use rustfmt defaults for new code. Some older files aren't formatted yet, so don't reformat lines you didn't change; a formatting-only PR is welcome on its own.
- **UI text** is plain and short, in British-leaning English like the rest of the app ("colour", "favour"), in sentence case, and says what happens rather than how it works inside. Menu paths look like **Settings › Clips & storage**.

## Sign your commits (DCO)

Every commit needs a `Signed-off-by:` line. `git commit -s` adds it, using the name and email from your git config:

```text
Signed-off-by: Your Name <you@example.com>
```

By adding it you agree to the [Developer Certificate of Origin](https://developercertificate.org/): you wrote the change, or otherwise have the right to submit it, under this project's licence (MIT). It isn't a copyright transfer or a CLA. Forgot? `git commit --amend -s` fixes the last commit and `git rebase --signoff main` fixes every commit on your branch; then force-push the branch.

## Free core and Lastshot Pro

Lastshot is open core. This repository is the free app, it is MIT, and everything contributed here stays MIT and free for everyone. Lastshot Pro is a separate paid product by the maintainer, built on top of this core in its own repository, so improvements to the core reach Pro users too. Fixes and improvements to anything in this repository are always welcome. If a pull request adds a feature that overlaps with Pro, we may want to talk it through with you rather than merge it straight away, which is one more reason to open an issue before starting a new feature.

## Translations

The UI has no translation system (i18n) yet, so all text is in English for now. Translations are a welcome future area: if you'd like to help set it up, open an issue first so we can agree on the approach before you start.

## Pull request checklist

The [pull request template](.github/pull_request_template.md) has the same list:

- [ ] `npm run typecheck`, `npm test` and `cargo test` (in `src-tauri`, after `npm run build`) pass
- [ ] The release exe is still at or under 10 MB (`src-tauri\target\release\lastshot.exe`)
- [ ] No new latency: no low-level input hooks, nothing that knocks games out of independent flip, audio the user hears adds at most 20 ms
- [ ] Nothing leaves the PC unless the user turns it on
- [ ] New code and dependencies are MIT, BSD, Apache-2.0, zlib, ISC, MPL-2.0 or LGPL (dynamically linked); no GPL
- [ ] Every new key has a mouse path, and tooltips read keys from the shortcut registry
- [ ] Every commit is signed off (`git commit -s`)
- [ ] Screenshots or a short clip for UI changes

Questions about any of this? Open an issue and ask.
