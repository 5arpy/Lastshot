/**
 * Pins and sections: the user's own places, one model for the whole app.
 * The Clips sidebar shows every section; the bookmarks bar under the address
 * bar shows the sections marked "on the bar"; Home shows them too.
 *
 * A pin is an address: a folder or file path, or a `lastshot://` page (a
 * library view, a tag, Settings...). A section is a named, ordered group of
 * pins. The sidebar's own sections (Places, Clips, Linked folders, Tags,
 * This PC) take part in the same order and can be hidden.
 *
 * Kept per PC in localStorage and shared live between all Lastshot windows
 * (the `storage` event fires in the other windows).
 */
import { useEffect, useState } from "react";
import { baseName, samePath } from "./explorer";
import { recordFiles } from "./history/ops";

const KEY = "lastshot.pins.v2";
const OLD_KEY = "lastshot.explorer.pins";
const listeners = new Set<() => void>();

export interface Pin {
  /** A folder or file path, or a `lastshot://` address. */
  path: string;
  name: string;
}
export interface Section {
  id: string;
  name: string;
  pins: Pin[];
  /** Shown on the bookmarks bar. */
  bar?: boolean;
}
/** The sidebar's own sections, in the same order as the user's. */
export const BUILT_IN = ["places", "clips", "linked", "tags", "pc"] as const;
export type BuiltIn = (typeof BUILT_IN)[number];
export const BUILT_IN_NAMES: Record<BuiltIn, string> = { places: "Places", clips: "Clips", linked: "Linked folders", tags: "Tags", pc: "This PC" };

export interface PinStore {
  sections: Section[];
  /** Every section id (user and built-in) in sidebar order. */
  order: string[];
  /** Sections the user hid (built-in) or folded (any): id -> "hidden" | "folded". */
  state: Record<string, "hidden" | "folded">;
  /** The bookmarks bar under the address bar. */
  showBar: boolean;
}

export const FIRST = "pinned";

function fresh(): PinStore {
  return { sections: [{ id: FIRST, name: "Pinned", pins: [], bar: true }], order: ["places", FIRST, "clips", "linked", "tags", "pc"], state: {}, showBar: true };
}

const asPin = (p: unknown): Pin | null => {
  const o = p as { path?: unknown; name?: unknown } | null;
  return o && typeof o.path === "string" && o.path ? { path: o.path, name: typeof o.name === "string" && o.name ? o.name : pinLabel(o.path) } : null;
};

/** A pin's default name: the folder or file name, or the page's name. */
export function pinLabel(path: string): string {
  const m = /^lastshot:\/\/(.*)$/i.exec(path);
  if (!m) return baseName(path) || path;
  const rest = m[1].replace(/\/+$/, "");
  const last = decodeURIComponent(rest.split("/").pop() ?? rest);
  return last ? last[0].toUpperCase() + last.slice(1) : "Lastshot";
}

/** Reads the store; repairs anything odd (missing built-ins, unknown ids). */
export function normalize(raw: unknown): PinStore {
  const base = fresh();
  const o = raw as Partial<PinStore> | null;
  if (!o || typeof o !== "object") return base;
  const sections: Section[] = [];
  for (const s of Array.isArray(o.sections) ? o.sections : []) {
    if (!s || typeof s.id !== "string" || !s.id || sections.some((x) => x.id === s.id) || (BUILT_IN as readonly string[]).includes(s.id)) continue;
    sections.push({ id: s.id, name: typeof s.name === "string" && s.name.trim() ? s.name : "Pinned", pins: (Array.isArray(s.pins) ? s.pins : []).map(asPin).filter((p): p is Pin => !!p), bar: !!s.bar });
  }
  if (!sections.length) sections.push(base.sections[0]);
  const ids = new Set([...BUILT_IN, ...sections.map((s) => s.id)]);
  const order = (Array.isArray(o.order) ? o.order : []).filter((id): id is string => typeof id === "string" && ids.has(id));
  const seen = new Set(order);
  // Anything missing goes where a new install has it (built-ins) or after the last user section.
  for (const id of base.order.filter((x) => ids.has(x)).concat(sections.map((s) => s.id))) {
    if (seen.has(id)) continue;
    const at = base.order.indexOf(id);
    if (at > 0 && seen.has(base.order[at - 1])) order.splice(order.indexOf(base.order[at - 1]) + 1, 0, id);
    else order.push(id);
    seen.add(id);
  }
  const state: PinStore["state"] = {};
  for (const [k, v] of Object.entries(o.state ?? {})) if (ids.has(k) && (v === "hidden" || v === "folded")) state[k] = v;
  return { sections, order, state, showBar: o.showBar !== false };
}

export function loadStore(): PinStore {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return normalize(JSON.parse(raw));
    // The first version kept one list of pinned folders.
    const old = JSON.parse(localStorage.getItem(OLD_KEY) ?? "[]");
    const s = fresh();
    if (Array.isArray(old)) s.sections[0].pins = old.map(asPin).filter((p): p is Pin => !!p);
    return s;
  } catch {
    return fresh();
  }
}

function save(s: PinStore) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* private mode: pins live for this session only */
  }
  listeners.forEach((f) => f());
}

/** One change to the pins; `label` names its undo step (null = a side effect of another step, such as a rename: no step of its own). */
function edit(f: (s: PinStore) => void, label: string | null = "Change the pins"): PinStore {
  const s = loadStore();
  const before = JSON.parse(JSON.stringify(s)) as PinStore;
  f(s);
  const n = normalize(s);
  save(n);
  if (label && JSON.stringify(before) !== JSON.stringify(n)) recordFiles(label, { kind: "pins.store", data: { before, after: n } });
  return n;
}

/** Puts a whole pin store back (Undo / Redo of a pins step). */
export function applyStore(s: PinStore): void {
  save(normalize(s));
}

/** Every pin, in sidebar order. */
export function loadPins(store = loadStore()): Pin[] {
  return store.order.flatMap((id) => store.sections.find((s) => s.id === id)?.pins ?? []);
}

export const isPinned = (path: string, pins = loadPins()) => pins.some((p) => samePath(p.path, path));

/** Pins `path` (at the end of `section`, the first one by default), or unpins it everywhere. */
export function togglePin(path: string, section?: string): boolean {
  const on = !isPinned(path);
  if (on) addPin(path, section);
  else removePin(path);
  return on;
}

export function addPin(path: string, section?: string, before?: string) {
  edit((s) => {
    for (const x of s.sections) x.pins = x.pins.filter((p) => !samePath(p.path, path));
    const target = s.sections.find((x) => x.id === section) ?? s.sections.find((x) => x.id === s.order.find((id) => s.sections.some((y) => y.id === id))) ?? s.sections[0];
    const pin = { path, name: pinLabel(path) };
    const at = before ? target.pins.findIndex((p) => samePath(p.path, before)) : -1;
    if (at >= 0) target.pins.splice(at, 0, pin);
    else target.pins.push(pin);
    if (s.state[target.id] === "folded") delete s.state[target.id];
  }, `Pin “${pinLabel(path)}”`);
}

/** Moves a pin into `section`, before `before` (or to its end), keeping its name. */
export function movePin(path: string, section: string, before?: string) {
  edit((s) => {
    const pin = s.sections.flatMap((x) => x.pins).find((p) => samePath(p.path, path));
    const target = s.sections.find((x) => x.id === section);
    if (!pin || !target || (before && samePath(before, path))) return;
    for (const x of s.sections) x.pins = x.pins.filter((p) => !samePath(p.path, path));
    const at = before ? target.pins.findIndex((p) => samePath(p.path, before)) : -1;
    if (at >= 0) target.pins.splice(at, 0, pin);
    else target.pins.push(pin);
  }, "Move a pin");
}

export function removePin(path: string) {
  edit((s) => {
    for (const x of s.sections) x.pins = x.pins.filter((p) => !samePath(p.path, path));
  }, `Unpin “${pinLabel(path)}”`);
}

export function renamePin(path: string, name: string) {
  const n = name.trim();
  edit((s) => {
    for (const x of s.sections) for (const p of x.pins) if (samePath(p.path, path)) p.name = n || pinLabel(p.path);
  }, "Rename a pin");
}

/** After a pinned folder was renamed or moved. */
export function repointPin(from: string, to: string) {
  if (!isPinned(from)) return;
  edit((s) => {
    for (const x of s.sections)
      for (const p of x.pins)
        if (samePath(p.path, from)) {
          if (p.name === pinLabel(p.path)) p.name = pinLabel(to);
          p.path = to;
        }
  }, null);
}

/** A new, empty section after `after` (or at the end); returns its id. */
export function addSection(name: string, after?: string): string {
  const id = `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  edit((s) => {
    s.sections.push({ id, name: name.trim() || "New section", pins: [] });
    const at = after ? s.order.indexOf(after) : -1;
    if (at >= 0) s.order.splice(at + 1, 0, id);
    else s.order.push(id);
  }, "New pin section");
  return id;
}

export function renameSection(id: string, name: string) {
  edit((s) => {
    const x = s.sections.find((y) => y.id === id);
    if (x && name.trim()) x.name = name.trim();
  }, "Rename a pin section");
}

/** Deletes a user section; its pins move to the section above it (nothing is lost). */
export function deleteSection(id: string) {
  edit((s) => {
    const x = s.sections.find((y) => y.id === id);
    if (!x || s.sections.length < 2) return;
    const users = s.order.filter((o) => s.sections.some((y) => y.id === o) && o !== id);
    const before = s.order.slice(0, s.order.indexOf(id)).reverse().find((o) => users.includes(o)) ?? users[0];
    const into = s.sections.find((y) => y.id === before)!;
    into.pins.push(...x.pins.filter((p) => !into.pins.some((q) => samePath(q.path, p.path))));
    s.sections = s.sections.filter((y) => y.id !== id);
    s.order = s.order.filter((o) => o !== id);
  }, "Delete a pin section");
}

/** Moves a section (user or built-in) before `before`, or to the end. */
export function moveSection(id: string, before?: string) {
  edit((s) => {
    if (id === before) return;
    s.order = s.order.filter((o) => o !== id);
    const at = before ? s.order.indexOf(before) : -1;
    if (at >= 0) s.order.splice(at, 0, id);
    else s.order.push(id);
  }, "Move a pin section");
}

/** One step up (-1) or down (+1) among the visible sections. */
export function stepSection(id: string, dir: -1 | 1) {
  const s = loadStore();
  const vis = s.order.filter((o) => s.state[o] !== "hidden");
  const i = vis.indexOf(id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= vis.length) return;
  moveSection(id, dir < 0 ? vis[j] : vis[j + 1]);
}

export function setSectionState(id: string, st: "hidden" | "folded" | null) {
  edit((s) => {
    if (st) s.state[id] = st;
    else delete s.state[id];
  }, null);
}

export function setOnBar(id: string, on: boolean) {
  edit((s) => {
    const x = s.sections.find((y) => y.id === id);
    if (x) x.bar = on;
  }, "Show a section on the bookmarks bar");
}

export function setShowBar(on: boolean) {
  edit((s) => {
    s.showBar = on;
  }, "Show or hide the bookmarks bar");
}

/** The pins on the bookmarks bar (sections marked for it, in order). */
export function barPins(store: PinStore): Pin[] {
  return store.order.flatMap((id) => {
    const s = store.sections.find((x) => x.id === id);
    return s?.bar ? s.pins : [];
  });
}

export function usePinStore(): PinStore {
  const [store, setStore] = useState(loadStore);
  useEffect(() => {
    const f = () => setStore(loadStore());
    const onStorage = (e: StorageEvent) => (e.key === KEY || e.key === OLD_KEY) && f();
    listeners.add(f);
    window.addEventListener("storage", onStorage);
    return () => {
      listeners.delete(f);
      window.removeEventListener("storage", onStorage);
    };
  }, []);
  return store;
}

export function usePins(): Pin[] {
  return loadPins(usePinStore());
}
