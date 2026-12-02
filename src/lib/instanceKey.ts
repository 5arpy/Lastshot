/**
 * Which tab already shows an address: the TypeScript twin of
 * `instance_key` / `showing` in src-tauri/src/shell.rs (same rule, so a
 * background open knows, before asking, that it would only find an old tab).
 * Settings, Studio, Audio and the Editor exist once; a file or folder is
 * shown by one tab; Home and a search's own tab open as often as asked.
 */
import type { ShellLayout, TabId } from "./shell";

export function instanceKey(address: string): string | null {
  const a = (address ?? "").trim();
  const m = /^lastshot:\/\/(.*)$/i.exec(a);
  if (m) {
    const rest = m[1];
    if (rest.toLowerCase().startsWith("clips/find/")) return null;
    const page = rest.split(/[/#?]/)[0].toLowerCase();
    if (page === "" || page === "home") return null;
    if (["settings", "studio", "audio", "editor"].includes(page)) return page;
    return `lastshot://${rest.replace(/\/+$/, "").toLowerCase()}`;
  }
  if (/\.lsproj$/i.test(a)) return "editor";
  return a.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

/** Pages whose state exists once: a second tab on them is never made. */
export const ONCE_ONLY = new Set(["editor", "studio", "audio"]);

export const isClips = (k: string) => k === "lastshot://clips" || k.startsWith("lastshot://clips/");

/** The tab whose address is this very place (not just another place of the same page). */
export function tabShowingExact(layout: ShellLayout, address: string): TabId | null {
  const key = instanceKey(address);
  if (!key) return null;
  return Object.entries(layout.tabs ?? {}).find(([, t]) => instanceKey(t.address) === key)?.[0] ?? null;
}

/** The tab that shows `address` now, if any (any window). */
export function tabShowing(layout: ShellLayout, address: string): TabId | null {
  const key = instanceKey(address);
  if (!key) return null;
  const all = Object.entries(layout.tabs ?? {});
  const hit = tabShowingExact(layout, address);
  if (hit) return hit;
  if (isClips(key)) {
    const lib = all.find(([, t]) => {
      const k = instanceKey(t.address);
      return !!k && isClips(k);
    });
    if (lib) return lib[0];
  }
  return null;
}
