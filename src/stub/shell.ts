/**
 * Stub of the tabs (src-tauri/src/shell.rs): in memory, kept for the session. One page plays one window: `main`, or the window
 * named by `?win=<label>` (the driver: `open window <label>`, reached after "Move to new window" / "New window", which add a
 * window to the kept layout; the page keeps its sessionStorage across the goto, so every view reads the same layout).
 */
import { HOME, pageOf } from "../lib/pages";
import type { ShellLayout } from "../lib/shell";
import { emit, keep, on } from "./core";

const store = keep<{ layout: ShellLayout; n: number; wins: number; closed: string[] }>("shell", () => ({
  layout: { windows: [{ label: "main", tabs: ["t1"], active: "t1" }], pinned: [], tabs: { t1: { address: HOME, history: [HOME], at: 0 } } },
  n: 1,
  wins: 1,
  closed: [],
}));

const L = () => store.get().layout;
const snap = () => structuredClone(L()); // a new object each time, or React sees no change
const save = () => {
  store.set(store.get());
  emit("lastshot://shell", snap());
};
/** The window this page plays (the label in `?win=`; `main` otherwise). */
export const windowLabel = (): string => new URLSearchParams(location.search).get("win") || "main";
const win = () => L().windows.find((x) => x.label === windowLabel()) ?? L().windows[0];
/** Takes `tab` out of its window (a window left empty is closed unless it is the main one). */
const detach = (tab: string) => {
  const w = L().windows.find((x) => x.tabs.includes(tab));
  if (!w) return;
  const i = w.tabs.indexOf(tab);
  w.tabs = w.tabs.filter((x) => x !== tab);
  if (w.active === tab) w.active = w.tabs[Math.max(0, i - 1)] ?? "";
  if (!w.tabs.length && w.label !== "main") L().windows = L().windows.filter((x) => x !== w);
};
/** A window of its own holding `tab`: the label it gets (w2, w3 ...). */
const openWindow = (tab: string): string => {
  const label = "w" + ++store.get().wins;
  L().windows.push({ label, tabs: [tab], active: tab });
  return label;
};
const once = new Set(["settings", "editor", "audio", "notes", "studio"]);

on({
  shell_layout: () => snap(),
  shell_restore: () => snap(),
  shell_set_active: ({ tab }) => {
    if (L().tabs[tab]) win().active = tab;
    save();
  },
  shell_open: ({ address, at, from, after, dup }) => {
    const s = store.get();
    const l = L();
    const p = pageOf(address);
    // A page that exists once, or a file already open, goes to the tab that has it.
    // Like the shell: any library place (lastshot://clips, /all, /starred...) goes to the Clips tab that has one.
    const isClips = (x: string) => /^lastshot:\/\/clips(\/(?!find\/)|$)/i.test(x.trim());
    const same = Object.entries(l.tabs).find(([, t]) => t.address === address || (once.has(p.kind) && pageOf(t.address).kind === p.kind) || (isClips(address) && isClips(t.address)));
    if (same && !dup && (once.has(p.kind) || p.path || isClips(address))) {
      same[1].address = address;
      win().active = same[0];
      save();
      return same[0];
    }
    if (at === "here" && from && l.tabs[from]) {
      const t = l.tabs[from];
      t.history = [...t.history.slice(0, t.at + 1), address];
      t.at = t.history.length - 1;
      t.address = address;
      win().active = from;
      save();
      return from;
    }
    const id = "t" + ++s.n;
    l.tabs[id] = { address, history: [address], at: 0 };
    if (at === "window") {
      openWindow(id);
      save();
      return id;
    }
    const anchor = after ?? from ?? win().active;
    const i = win().tabs.indexOf(anchor);
    win().tabs.splice(i < 0 ? win().tabs.length : i + 1, 0, id);
    if (at !== "background") win().active = id;
    save();
    return id;
  },
  shell_navigate: ({ tab, address, replace }) => {
    const t = L().tabs[tab];
    if (!t) return;
    if (replace) t.history[t.at] = address;
    else {
      t.history = [...t.history.slice(0, t.at + 1), address];
      t.at = t.history.length - 1;
    }
    t.address = address;
    save();
  },
  shell_go: ({ tab, delta }) => {
    const t = L().tabs[tab];
    if (!t) return false;
    const at = Math.max(0, Math.min(t.history.length - 1, t.at + delta));
    if (at === t.at) return false;
    t.at = at;
    t.address = t.history[at];
    save();
    return true;
  },
  shell_close_tab: ({ tab }) => {
    const l = L();
    const w = win();
    if (w.tabs.length > 1) {
      const i = w.tabs.indexOf(tab);
      w.tabs = w.tabs.filter((x) => x !== tab);
      if (w.active === tab) w.active = w.tabs[Math.max(0, i - 1)];
      store.get().closed.push(l.tabs[tab]?.address ?? HOME);
      delete l.tabs[tab];
    } else l.tabs[tab] = { address: HOME, history: [HOME], at: 0 };
    save();
    return snap();
  },
  shell_duplicate: ({ tab }) => {
    const s = store.get();
    const id = "t" + ++s.n;
    const t = L().tabs[tab];
    L().tabs[id] = { ...t, history: [...t.history] };
    win().tabs.splice(win().tabs.indexOf(tab) + 1, 0, id);
    win().active = id;
    save();
    return id;
  },
  shell_show_tab: ({ tab }) => {
    if (L().tabs[tab]) win().active = tab;
    save();
  },
  shell_pin_tab: ({ tab, on: pin }) => {
    const l = L();
    l.pinned = (l.pinned ?? []).filter((x) => x !== tab);
    if (pin) l.pinned.push(tab);
    save();
  },
  shell_closed_list: () => [...store.get().closed].reverse(),
  shell_reopen_closed: ({ index }: { index?: number | null } = {}) => {
    const c = store.get().closed;
    const a = c.splice(c.length - 1 - (index ?? 0), 1)[0];
    if (!a) return null;
    const s = store.get();
    const id = "t" + ++s.n;
    L().tabs[id] = { address: a, history: [a], at: 0 };
    win().tabs.push(id);
    win().active = id;
    save();
    return id;
  },
  shell_reorder: ({ tabs }) => {
    win().tabs = tabs;
    save();
  },
  // "Move to new window" (to: "new") and "Move to main window" or another window (a label): answers the label the tab went to.
  shell_move_tab: ({ tab, to, index }) => {
    if (!L().tabs[tab]) return win().label;
    let label = String(to);
    if (label !== "new" && !L().windows.some((x) => x.label === label)) label = "new";
    detach(tab);
    if (label === "new") label = openWindow(tab);
    else {
      const w = L().windows.find((x) => x.label === label)!;
      w.tabs.splice(typeof index === "number" ? Math.min(index, w.tabs.length) : w.tabs.length, 0, tab);
      w.active = tab;
    }
    save();
    return label;
  },
  shell_report_strip: () => undefined,
  module_asks: () => [],
  module_need: () => true,
});
