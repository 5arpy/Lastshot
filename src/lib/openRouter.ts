/**
 * The ONE open router. Every place in Lastshot that opens a file or folder
 * (Files, Notes cards, toasts and the notification list, the viewer's lists,
 * a drop, "Open with") asks here, so what Lastshot can show opens inside
 * Lastshot, in the same way everywhere, and the rest goes to Windows' default
 * app. A new kind of file is one line in fileKinds.ts; no caller has its own
 * list of what is "viewable".
 *
 * Route table (fileKinds.ts):
 *   folder            -> Files (a tab)
 *   .lsproj           -> the Editor
 *   .md .markdown     -> the Notes editor, editing THAT file in place
 *   .pdf              -> a PDF tab (WebView2's own viewer)
 *   video/sound/pic   -> the viewer
 *   .txt .log .json .csv .ini .xml .yaml .srt ... code -> the text tab
 *   anything else     -> Windows' default app
 *
 * The setting "Open files from Lastshot in" (modulePrefs.openOthers):
 * "viewer" (Lastshot when it can, the default) or "app" (Windows' apps for
 * everything but recordings, projects and folders).
 */
import { isClipVideo } from "./files";
import { fileRoute, type Route } from "./fileKinds";

export type OpenIn = "viewer" | "app";

export type Plan = { route: Route | "folder"; address: string };

/** Where `path` opens, by the table and the setting (pure). */
export function planOpen(path: string, o: { dir?: boolean; openIn?: OpenIn } = {}): Plan {
  if (o.dir) return { route: "folder", address: path };
  const base = fileRoute(path);
  // Recordings (clips), projects and webm always open in Lastshot: they are Lastshot's own files.
  const ours = base === "editor" || (base === "viewer" && (isClipVideo(path) || /[.]webm$/i.test(path)));
  const route: Route = o.openIn === "app" && !ours ? "windows" : base;
  return { route, address: path };
}

/** What the router needs from the window it runs in (App.tsx builds it once). */
export interface OpenHost {
  /** A video, song or picture in a viewer tab. */
  viewer: (path: string, o: { newTab?: boolean }) => void;
  /** A page address in this tab (`newTab` false) or a new tab: a folder, a document. */
  page: (address: string, o: { newTab?: boolean }) => void;
  /** A saved editor project. */
  editor?: (path: string) => void;
  /** Windows' default app (the host asks first for a program or script: LESSONS, the viewer's rule). */
  windows: (path: string) => void;
}

/** Opens `path` where the table says. Returns where it went. */
export function openPath(path: string, host: OpenHost, o: { dir?: boolean; newTab?: boolean; openIn?: OpenIn } = {}): Route | "folder" {
  const plan = planOpen(path, o);
  const newTab = !!o.newTab;
  switch (plan.route) {
    case "folder":
    case "notes":
    case "text":
    case "pdf":
      host.page(plan.address, { newTab });
      break;
    case "viewer":
      host.viewer(path, { newTab });
      break;
    case "editor":
      if (host.editor) host.editor(path);
      else host.page(path, { newTab });
      break;
    case "windows":
      host.windows(path);
      break;
  }
  return plan.route;
}
