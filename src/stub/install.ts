/**
 * Dev-only backend stub for the UI driver (progress/tools/ui.mjs `start ... stub`).
 * Loaded by main.tsx only when `import.meta.env.DEV` and `?stub=1`; a production build drops it.
 * LS_STUB_MARKER
 */
import { emit, invoke, listen, misses } from "./core";
import "./shell";
import "./settings";
import { assetFor, makeMedia } from "./media";
import "./library";
import "./disk";
import "./live";
import "./misc";
import "./windows";
import "./notes";
import "./discord";
import "./sink";
import "./quickEdit";
import { installDropBridge } from "./drop";
import { stubDialog } from "./data";

declare global {
  interface Window {
    __stubMisses?: (clear?: boolean) => string[];
    __stub?: object;
  }
}

const w = window as unknown as Record<string, unknown>;
// The window label as the app gives it: ?win=<label>, or a pop-out's own "frame-<id>" (its sound follows "Pop-outs").
const winLabel = new URLSearchParams(location.search).get("win") ?? (new URLSearchParams(location.search).get("frame") ? "frame-" + new URLSearchParams(location.search).get("frame") : null);
w.__TAURI__ = {
  // A window of its own (`?win=w2`, the driver's `open window w2`): it knows its label, as the shell's windows do.
  dialog: stubDialog, // the file pickers (Add files, Open folder): two stub clips, src/stub/data.ts
  ...(winLabel ? { window: { getCurrentWindow: () => ({ label: winLabel }) } } : {}),
  // Channel: a stream the backend sends to (live view packets); the stub keeps it, a command may post to it.
  core: {
    invoke,
    convertFileSrc: (p: string) => assetFor(p),
    Channel: class {
      onmessage: (m: unknown) => void = () => undefined;
    },
  },
  event: {
    listen,
    emit: (e: string, p: unknown) => Promise.resolve(emit(e, p)),
    emitTo: (_t: string, e: string, p: unknown) => Promise.resolve(emit(e, p)),
  },
};
w.__lsAssetUrl = (p: string) => assetFor(p);
// The drop bridge: readDrop gets the dropped files' paths as in the shell (the driver's `drop` command).
installDropBridge();

await makeMedia();
w.__stubMisses = (clear?: boolean) => {
  const l = [...misses];
  if (clear) misses.clear();
  return l;
};
