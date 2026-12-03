<p align="center">
  <img src="assets/readme/hero.jpg" alt="Lastshot: clip the shot you just hit. Instant replay, recording and screenshots for Windows." width="100%">
</p>

<p align="center"><b>Free instant replay, screen recording and snipping for Windows. Press a key and the last minute is saved.</b></p>

<p align="center">
  <a href="https://github.com/5arpy/Lastshot/releases/latest"><img src="https://img.shields.io/badge/Download_for_Windows-6b80e4?style=for-the-badge&logo=windows&logoColor=white" alt="Download for Windows"></a>
  <img src="https://img.shields.io/badge/size-under_10_MB-2b3040?style=for-the-badge" alt="Under 10 MB">
  <img src="https://img.shields.io/badge/price-free-2b3040?style=for-the-badge" alt="Free">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-2b3040?style=for-the-badge" alt="MIT license"></a>
</p>

<p align="center">
  <img src="assets/readme/features.jpg" alt="Instant replay (Alt+C), Record (Alt+R), Screenshot (Alt+Shift+S), Share to Discord. Also: clips and files, video player, editor, studio." width="100%">
</p>

<p align="center">
  <img src="assets/readme/player.jpg" alt="Lastshot's video player: frame by frame, A-B loop, speed, subtitles, audio waveform" width="100%">
</p>

<p align="center">
  <a href="https://github.com/5arpy/Lastshot/releases">Try the 2.0 beta</a> · <a href="CHANGELOG.md">What's new</a>
</p>

## Shortcuts

| Keys | What it does |
| --- | --- |
| <kbd>Alt</kbd>+<kbd>C</kbd> | Save the replay |
| <kbd>Alt</kbd>+<kbd>R</kbd> | Start / stop recording |
| <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>S</kbd> | Screenshot an area |
| <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>S</kbd> | Capture hub |
| <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>C</kbd> | Instant replay on / off |

Change any of them in **Settings › Shortcuts**.

## Private by design

Everything stays on your PC: clips in `Videos\Lastshot`, settings in `%APPDATA%\Lastshot`. No account, no telemetry, no uploads. **Privacy mode** pauses recording while a chat or browser is in front. The only network requests are the optional update check and, when you click Update, the download, both from GitHub. The optional Discord status talks only to the Discord app on your PC and shows only the name of the game in front.

<details>
<summary><b>Install, and the "Windows protected your PC" message</b></summary>

From [Releases](https://github.com/5arpy/Lastshot/releases), most people want the installer, `Lastshot_…_x64-setup.exe`: it installs Lastshot in `C:\Program Files\Lastshot` and adds it to the Start menu, so Windows search finds it. If you'd rather not install anything, take `lastshot_windows_x64.exe`: one file that runs from wherever you put it (keep it somewhere you'll find again; it is not added to the Start menu). Clips go to `Videos\Lastshot` either way. You need Windows 10 or 11 (64-bit) and any NVIDIA, AMD or Intel GPU from the last ten years.

The exe isn't code-signed (signing costs money every year), so SmartScreen warns the first time. Click **More info › Run anyway**.
</details>

<details>
<summary><b>Build from source</b></summary>

You need [Node.js 20+](https://nodejs.org/), [Rust](https://rustup.rs/) and the [Tauri prerequisites for Windows](https://v2.tauri.app/start/prerequisites/).

```bash
npm ci
npm run tauri dev      # run with hot reload
npm run tauri build    # build the exe and installer
```

Tests: `npm run typecheck && npm test`, and `cargo test --lib` in `src-tauri`.

Built with Rust and Tauri 2, DXGI desktop duplication, Media Foundation hardware encoders (NVENC / AMF / Quick Sync), WASAPI audio and a React UI.
</details>

<details>
<summary><b>History and credits</b></summary>

Lastshot grew out of **[ClipFlow](https://github.com/drexjgobgt/ClipFlow-Dev)** by **jaimitus** and **drexjgobgt**, whose capture, encoding and library engine it started from. Thank you! It's a separate app now, with its own settings (`%APPDATA%\Lastshot`) and clips folder (`Videos\Lastshot`). To keep old ClipFlow clips in view, add `Videos\ClipFlow` as a folder in Clips.
</details>

## License

MIT, see [LICENSE](LICENSE).
