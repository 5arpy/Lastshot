/**
 * The drop bridge for the UI driver (dev only, loaded by install.ts).
 * In the shell a window asks the webview (`chrome.webview.postMessageWithAdditionalObjects`) where dropped files
 * are and the shell answers with the `lastshot://drop-paths` event (src/lib/files.ts readDrop). Here the stub answers it
 * the same way, with the dropped files' NAMES: a name that is one of the stub clips gets that clip's path, any other
 * name a path in a stub "Dropped" folder (a name with no ending is a folder).
 */
import { emit } from "./core";
import { CLIPS, CLIPS_ROOT } from "./library";

const DROP_MESSAGE = "lastshot-drop:";
const EVT_DROP_PATHS = "lastshot://drop-paths";

/** Every unknown name dropped so far: the stub's Dropped folder lists them (with dates), as a real folder would. */
export const droppedNames: string[] = [];

/** The path the stub says a dropped file has. */
export function droppedPathFor(name: string): { path: string; dir: boolean } {
  // A stub clip by its file name, or by its title (no ending): `Clutch 1v3 on Mirage` finds the clip, not a folder (T34).
  const known = CLIPS.find((c) => c.file_name === name) ?? CLIPS.find((c) => c.title.toLowerCase() === name.toLowerCase());
  if (known) return { path: known.path, dir: false };
  if (!droppedNames.includes(name) && /\.[a-z0-9]{1,6}$/i.test(name)) droppedNames.push(name);
  return { path: `${CLIPS_ROOT}\\Dropped\\${name}`, dir: !/\.[a-z0-9]{1,6}$/i.test(name) };
}

export function installDropBridge(): void {
  const answer = (msg: string, objs: unknown) => {
    let id = "";
    if (msg.startsWith(DROP_MESSAGE)) id = msg.slice(DROP_MESSAGE.length);
    else
      try {
        id = String((JSON.parse(msg) as { lastshotDrop?: string }).lastshotDrop ?? "");
      } catch {
        return;
      }
    if (!id) return;
    const files = Array.from((objs ?? []) as ArrayLike<File>);
    // Asynchronous, like the shell: the page registers its listener first.
    window.setTimeout(() => emit(EVT_DROP_PATHS, { id, items: files.map((f) => droppedPathFor(f.name)) }), 20);
  };
  const w = window as unknown as { chrome?: { webview?: unknown } };
  w.chrome ??= {};
  w.chrome.webview = { postMessageWithAdditionalObjects: answer, postMessage: (m: unknown) => typeof m === "string" && answer(m, []) };
}
