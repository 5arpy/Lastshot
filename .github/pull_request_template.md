## What and why

<!-- What does this change, and why? Link the issue it fixes, for example "Fixes #123". -->

## How I tested it

<!-- What you ran and what you tried in the app. For capture, encoding or audio changes, say which Windows version and GPU. -->

## Checklist

See [CONTRIBUTING.md](https://github.com/5arpy/Lastshot/blob/main/CONTRIBUTING.md#project-rules) for why these matter.

- [ ] `npm run typecheck`, `npm test` and `cargo test` (in `src-tauri`, after `npm run build`) pass
- [ ] The release exe is still at or under 10 MB (`src-tauri\target\release\lastshot.exe`)
- [ ] No new latency: no low-level input hooks, nothing that knocks games out of independent flip, audio the user hears adds at most 20 ms
- [ ] Nothing leaves the PC unless the user turns it on
- [ ] New code and dependencies are MIT, BSD, Apache-2.0, zlib, ISC, MPL-2.0 or LGPL (dynamically linked); no GPL
- [ ] Every new key has a mouse path, and tooltips read keys from the shortcut registry
- [ ] Every commit is signed off (`git commit -s`, [DCO](https://developercertificate.org/))
- [ ] Screenshots or a short clip for UI changes
