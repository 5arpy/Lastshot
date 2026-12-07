/**
 * Where Lastshot's own sound plays: one store for every window.
 *
 * Every Lastshot window plays its own sound (a clip, a song, the editor, a pop-out),
 * and Windows names that sound after the browser engine under it, so a Windows
 * per-app output on "Lastshot" never reaches it. The output is therefore chosen here,
 * inside the windows: "Windows default" (follows Windows live) or one device, for all
 * of Lastshot, with an own choice and volume per kind of window ("Same as Lastshot" by
 * default). `installSink` applies it to every media element when it starts playing
 * (also ones made later, also ones that are never put on the page) and to every
 * audio context; a change is heard by every window at once (the browser store's
 * change event). The choice is remembered by name, so a driver renaming the device
 * or the device going away and coming back is handled without a word to the user.
 */
import { useSyncExternalStore } from "react";
import { currentWindowLabel, isTauri } from "./bridge";
import { recordNotice } from "./notices";
import { audio } from "./audio";
import { getOwnSound, onOwnSound, setOwnSound } from "./ownSound";

/** An output the user picked: the name Windows shows, and the id the page used (a hint; names are what lasts). */
export interface SinkDevice {
  id: string;
  name: string;
  /** Windows' own endpoint id when the picker knew it (for Lastshot's own chimes). */
  win?: string;
}
/** "default" follows Windows; a device is a fixed pick; "same" (windows only) follows Lastshot's pick. */
export type SinkPick = "default" | SinkDevice;
export type WinPick = "same" | SinkPick;
export interface WinPref {
  out: WinPick;
  /** 0..1 of what the window would play. */
  vol: number;
}
export interface SinkState {
  out: SinkPick;
  wins: Record<string, WinPref>;
}
/** One output the page can play on. */
export interface Output {
  id: string;
  name: string;
}

export const SINK_KEY = "lastshot.sink";
const EMPTY: SinkState = { out: "default", wins: {} };

const isDevice = (v: unknown): v is SinkDevice => !!v && typeof v === "object" && typeof (v as SinkDevice).name === "string" && typeof (v as SinkDevice).id === "string";

/** Reads the saved state; anything broken is the default (never throws). */
export function parseSink(raw: string | null): SinkState {
  try {
    const o = JSON.parse(raw ?? "null") as { out?: unknown; wins?: Record<string, { out?: unknown; vol?: unknown }> } | null;
    if (!o || typeof o !== "object") return { out: "default", wins: {} };
    const wins: Record<string, WinPref> = {};
    for (const [k, w] of Object.entries(o.wins ?? {})) {
      if (!w || typeof w !== "object") continue;
      const out: WinPick = w.out === "default" ? "default" : isDevice(w.out) ? w.out : "same";
      const vol = typeof w.vol === "number" && isFinite(w.vol) ? Math.min(1, Math.max(0, w.vol)) : 1;
      wins[k] = { out, vol };
    }
    return { out: isDevice(o.out) ? o.out : "default", wins };
  } catch {
    return { out: "default", wins: {} };
  }
}

/** A name without the driver's brand in brackets ("Speakers (Realtek Audio)" -> "speakers"), for a match after a rename. */
export function bareName(n: string): string {
  return n.replace(/\s*\(.*\)\s*$/, "").replace(/^default\s*-\s*/i, "").trim().toLowerCase();
}

/** The output a saved pick means among the ones present now: same id, then the same name, then the same name without its brand. */
export function matchOutput(want: SinkDevice, list: Output[]): Output | null {
  const real = list.filter((o) => o.id && o.id !== "default" && o.id !== "communications");
  const b = bareName(want.name);
  return (
    real.find((o) => want.id && o.id === want.id) ??
    real.find((o) => o.name === want.name) ??
    (b ? real.find((o) => bareName(o.name) === b) : undefined) ??
    null
  );
}

/** What a window plays on: the browser id ("" = Windows' default), and whether the wanted device is missing. */
export function resolveSink(st: SinkState, kind: string, list: Output[]): { id: string; gone: boolean; pick: SinkPick } {
  const w = st.wins[kind]?.out ?? "same";
  const pick: SinkPick = w === "same" ? st.out : w;
  if (pick === "default") return { id: "", gone: false, pick };
  const o = matchOutput(pick, list);
  return o ? { id: o.id, gone: false, pick } : { id: "", gone: true, pick };
}

// ---------------------------------------------------------------- windows

/** The kinds of window with a choice of their own: the label ("main", "w2", "frame-x", "live") as a kind. */
export function windowKind(label: string | null): string {
  if (!label || label === "main") return "main";
  if (label.startsWith("frame-") || label.startsWith("framebar-")) return "popout";
  if (label === "live" || label === "hub") return "hub";
  return "other";
}
export const WINDOW_KINDS: readonly { kind: string; name: string }[] = [
  { kind: "main", name: "Main window" },
  { kind: "other", name: "Separate windows" },
  { kind: "popout", name: "Pop-outs" },
  { kind: "hub", name: "Hub over a game" },
];

// ---------------------------------------------------------------- the store

let state: SinkState = EMPTY;
let outputs: Output[] = [];
/** Windows' own list of outputs (its names, its ids): what the pickers show. */
let winOutputs: WinOutput[] = [];
let listening = false;
const subs = new Set<() => void>();
let version = 0;
let snapshot: { v: number; state: SinkState; outputs: Output[]; win: WinOutput[] } = { v: 0, state, outputs, win: winOutputs };

const changed = () => {
  version++;
  snapshot = { v: version, state, outputs, win: winOutputs };
  subs.forEach((f) => f());
  applyAll();
  noteGone();
};
export const subscribeSink = (f: () => void) => {
  subs.add(f);
  return () => void subs.delete(f);
};
export const getSink = () => snapshot;
export function useSink() {
  return useSyncExternalStore(subscribeSink, getSink, getSink);
}
export const thisKind = () => windowKind(currentWindowLabel());

function save(next: SinkState) {
  state = next;
  try {
    localStorage.setItem(SINK_KEY, JSON.stringify(next));
  } catch {
    /* kept for this run */
  }
  changed();
}
/** Lastshot's own output: every window that follows it, and Lastshot's own sounds (the save chime) in the app. */
export function setLastshotOutput(p: SinkPick) {
  save({ ...state, out: p });
  void setOwnSound({ output: p === "default" ? "" : (p.win ?? ""), outputName: p === "default" ? "" : p.name });
}
export function setWindowOutput(kind: string, p: WinPick) {
  const cur = state.wins[kind] ?? { out: "same", vol: 1 };
  save({ ...state, wins: { ...state.wins, [kind]: { ...cur, out: p } } });
}
export function setWindowVolume(kind: string, v: number) {
  const cur = state.wins[kind] ?? { out: "same", vol: 1 };
  save({ ...state, wins: { ...state.wins, [kind]: { ...cur, vol: Math.min(1, Math.max(0, v)) } } });
}
export const forgetWindows = () => save({ ...state, wins: {} });

/** Reads Windows' list of outputs (names as Windows shows them, the current default marked). */
export async function refreshWinOutputs(): Promise<WinOutput[]> {
  try {
    const l = await audio.listRenderDevices();
    const next = l.filter((d) => d && d.id && d.name).map((d) => ({ win: d.id, name: d.name, isDefault: !!d.isDefault }));
    if (JSON.stringify(next) !== JSON.stringify(winOutputs)) {
      winOutputs = next;
      changed();
    }
  } catch {
    /* the list stays */
  }
  return winOutputs;
}

/** Reads the outputs the page can play on (names only show once the page may see them). */
export async function refreshOutputs(): Promise<Output[]> {
  try {
    const all = (await navigator.mediaDevices?.enumerateDevices?.()) ?? [];
    const next = all
      .filter((d) => d.kind === "audiooutput" && d.deviceId && d.label && d.deviceId !== "default" && d.deviceId !== "communications")
      .map((d) => ({ id: d.deviceId, name: d.label }));
    if (JSON.stringify(next) !== JSON.stringify(outputs)) {
      outputs = next;
      changed();
    }
  } catch {
    /* the list stays */
  }
  return outputs;
}

const target = () => resolveSink(state, thisKind(), outputs);

// ---------------------------------------------------------------- what the pickers offer

/** One output in Windows' list. */
export interface WinOutput {
  win: string;
  name: string;
  isDefault: boolean;
}
/** One line of a "Sound plays on" picker. */
export interface SinkChoice {
  key: string;
  label: string;
  on: boolean;
  pick: WinPick;
  /** A picked device that is not plugged in now. */
  gone?: boolean;
}

/** Two picks name the same device (Windows' id when both know it, else the name, else the name without its brand). */
export function sameDevice(a: SinkDevice, b: { win?: string; name: string }): boolean {
  if (a.win && b.win) return a.win === b.win;
  return a.name === b.name || (!!bareName(a.name) && bareName(a.name) === bareName(b.name));
}

/** A device name without the driver's brand in brackets, as people say it ("Headphones"). */
export const shortName = (n: string) => n.replace(/\s*\(.*\)\s*$/, "").trim() || n;

/** The default output's name, when known. */
export function defaultName(win: WinOutput[]): string {
  return win.find((w) => w.isDefault)?.name ?? "";
}

/** How a pick reads in a picker or a sentence. */
export function pickLabel(p: SinkPick, win: WinOutput[]): string {
  if (p === "default") {
    const d = defaultName(win);
    return d ? `Windows default (${shortName(d)})` : "Windows default";
  }
  return p.name;
}

/**
 * The lines of a picker: for Lastshot (kind null) "Windows default" and every output; for a kind of window
 * "Same as Lastshot" first. Windows' list when it is known (its names and ids), else the page's own.
 * A picked device that is unplugged stays in the list, marked, so the choice is never silently lost.
 */
export function sinkChoices(st: SinkState, kind: string | null, win: WinOutput[], page: Output[]): SinkChoice[] {
  const devs: SinkDevice[] = win.length
    ? win.map((w) => ({ id: page.find((o) => o.name === w.name || bareName(o.name) === bareName(w.name))?.id ?? "", name: w.name, win: w.win }))
    : page.map((o) => ({ id: o.id, name: o.name }));
  const cur: WinPick = kind === null ? st.out : (st.wins[kind]?.out ?? "same");
  const out: SinkChoice[] = [];
  if (kind !== null) out.push({ key: "same", label: `Same as Lastshot (${st.out === "default" ? "Windows default" : shortName(st.out.name)})`, on: cur === "same", pick: "same" });
  out.push({ key: "default", label: pickLabel("default", win), on: cur === "default", pick: "default" });
  let found = false;
  for (const d of devs) {
    const on = typeof cur === "object" && sameDevice(cur, d);
    found ||= on;
    out.push({ key: "d:" + (d.win || d.id || d.name), label: d.name, on, pick: d });
  }
  if (typeof cur === "object" && !found && (devs.length > 0 || win.length > 0)) out.push({ key: "gone", label: `${cur.name} (not connected)`, on: true, pick: cur, gone: true });
  else if (typeof cur === "object" && !found) out.push({ key: "cur", label: cur.name, on: true, pick: cur });
  return out;
}

/** Lastshot's own pick is a device that is not plugged in now (Windows' list when known, else the page's). */
export function lastshotGone(st: SinkState, win: WinOutput[], page: Output[]): boolean {
  const p = st.out;
  if (p === "default") return false;
  if (win.length) return !win.some((w) => sameDevice(p, w));
  return page.length > 0 && !matchOutput(p, page);
}

/** The kind of window a choice is for, in words ("this window" for the one asking). */
export function kindName(kind: string): string {
  return WINDOW_KINDS.find((k) => k.kind === kind)?.name ?? "Separate windows";
}
/** The volume of this kind of window. */
export const windowGain = () => state.wins[thisKind()]?.vol ?? 1;

// One calm note when the picked output is not connected (the main window says it; every window plays on Windows' default meanwhile).
let wasGone = false;
function noteGone() {
  const gone = lastshotGone(state, winOutputs, outputs);
  if (gone && !wasGone && thisKind() === "main" && state.out !== "default") {
    recordNotice({ tone: "info", title: "Lastshot's sound output is not connected", body: `Lastshot plays on Windows' default until ${state.out.name} is back.` });
  }
  wasGone = gone;
}

// ---------------------------------------------------------------- applying it

/** The engine has WeakRef; the build's ES2020 library does not name it. */
interface WeakRef<T extends object> {
  deref(): T | undefined;
}
declare const WeakRef: { new <T extends object>(v: T): WeakRef<T> };

type SinkEl = HTMLMediaElement & { sinkId?: string; setSinkId?: (id: string) => Promise<void> };
type SinkCtx = AudioContext & { sinkId?: string | { type: string }; setSinkId?: (id: string) => Promise<void> };
const els = new Set<WeakRef<SinkEl>>();
const ctxs = new Set<WeakRef<SinkCtx>>();
const raw = new WeakMap<HTMLMediaElement, number>();
let origVolume: PropertyDescriptor | undefined;

async function applyEl(el: SinkEl): Promise<void> {
  const want = target().id;
  if (typeof el.setSinkId !== "function" || (el.sinkId ?? "") === want) return;
  try {
    await el.setSinkId(want);
  } catch {
    // The engine refused that device: play on Windows' default rather than nowhere.
    if ((el.sinkId ?? "") !== "") await el.setSinkId("").catch(() => undefined);
  }
}
async function applyCtx(c: SinkCtx): Promise<void> {
  const want = target().id;
  const have = typeof c.sinkId === "string" ? c.sinkId : "";
  if (typeof c.setSinkId !== "function" || have === want || c.state === "closed") return;
  try {
    await c.setSinkId(want);
  } catch {
    if (have !== "") await c.setSinkId("").catch(() => undefined);
  }
}
function applyGain(el: HTMLMediaElement) {
  const set = origVolume?.set;
  if (!set) return;
  const g = windowGain();
  const r = raw.get(el);
  if (r === undefined && g === 1) return;
  set.call(el, (r ?? 1) * g);
}
function live<T extends object>(set: Set<WeakRef<T>>): T[] {
  const out: T[] = [];
  for (const r of set) {
    const v = r.deref();
    if (v) out.push(v);
    else set.delete(r);
  }
  return out;
}
function applyAll() {
  for (const el of live(els)) {
    void applyEl(el);
    applyGain(el);
  }
  for (const c of live(ctxs)) void applyCtx(c);
}

const withTimeout = (p: Promise<void>, ms: number) => Promise.race([p, new Promise<void>((r) => setTimeout(r, ms))]);

/** Registers an element for the sink and the window volume (a no-op when it is known). */
export function useSinkOn(el: HTMLMediaElement): void {
  for (const r of els) if (r.deref() === el) return;
  els.add(new WeakRef(el as SinkEl));
  applyGain(el);
}

let installed = false;
/** Called once per window, first thing: hooks every element's play() and every audio context. */
export function installSink(): void {
  if (installed || typeof window === "undefined" || typeof HTMLMediaElement === "undefined") return;
  installed = true;
  const saved = typeof localStorage !== "undefined" ? localStorage.getItem(SINK_KEY) : null;
  state = parseSink(saved);
  snapshot = { v: ++version, state, outputs, win: winOutputs };

  const proto = HTMLMediaElement.prototype;
  const play = proto.play;
  proto.play = function (this: SinkEl) {
    useSinkOn(this);
    // A device other than Windows' default: it is set before the first sound, so nothing is heard on the wrong output.
    const wait = (this.sinkId ?? "") !== target().id ? withTimeout(applyEl(this), 400) : null;
    return wait ? wait.then(() => play.call(this)) : play.call(this);
  };
  origVolume = Object.getOwnPropertyDescriptor(proto, "volume");
  if (origVolume?.get && origVolume.set) {
    const { get, set } = origVolume;
    Object.defineProperty(proto, "volume", {
      configurable: true,
      enumerable: origVolume.enumerable,
      // The page sees (and keeps) the volume it set; the window's own volume is applied on top.
      get(this: HTMLMediaElement) {
        return raw.get(this) ?? get.call(this);
      },
      set(this: HTMLMediaElement, v: number) {
        const n = Number(v);
        if (!(n >= 0 && n <= 1)) return void set.call(this, v); // the engine's own error for a bad value
        raw.set(this, n);
        set.call(this, n * windowGain());
      },
    });
  }

  const Native = window.AudioContext;
  if (Native) {
    const Hooked = class extends Native {
      constructor(o?: AudioContextOptions) {
        super(o);
        ctxs.add(new WeakRef(this as unknown as SinkCtx));
        void applyCtx(this as unknown as SinkCtx);
      }
    };
    window.AudioContext = Hooked as typeof AudioContext;
  }

  window.addEventListener("storage", (e) => {
    if (e.key !== SINK_KEY && e.key !== null) return;
    state = parseSink(localStorage.getItem(SINK_KEY));
    changed();
  });
  try {
    navigator.mediaDevices?.addEventListener?.("devicechange", () => {
      void refreshOutputs();
      void refreshWinOutputs();
    });
  } catch {
    /* no device list here */
  }
  void refreshOutputs();
  void refreshWinOutputs();
  if (isTauri()) {
    // The app keeps Lastshot's output too (its own sounds play there, the tray can change it): one truth both ways.
    onOwnSound((s) => adoptOwn(s.output, s.outputName));
    if (thisKind() === "main")
      void getOwnSound().then((s) => {
        if (!s || s.output === undefined) return;
        if (saved === null) adoptOwn(s.output, s.outputName);
        else if ((s.output ?? "") !== winOf(state.out)) setLastshotOutput(state.out);
      });
  }
  // Names show once the engine lets the page see them (the app grants that when its window loads).
  if (isTauri()) for (const ms of [1500, 6000]) setTimeout(() => void refreshOutputs(), ms);
  listening = true;
}
export const sinkInstalled = () => listening;

const winOf = (p: SinkPick) => (p === "default" ? "" : (p.win ?? ""));
/** Lastshot's output as the app has it (changed from the tray, another window or at start): taken without sending it back. */
export function adoptOwn(output: string | undefined, name: string | undefined) {
  if (output === undefined) return;
  const o = output.trim();
  // The same output (a pick the app has no Windows id for reads "" here too: it is kept).
  if (o === winOf(state.out)) return;
  const next: SinkPick = o === "" ? "default" : { id: "", name: (name ?? "").trim() || winOutputs.find((w) => w.win === o)?.name || "An output", win: o };
  state = { ...state, out: next };
  if (thisKind() === "main") {
    try {
      localStorage.setItem(SINK_KEY, JSON.stringify(state));
    } catch {
      /* kept for this run */
    }
  }
  changed();
}

/** Test hook: a clean slate. */
export function resetSinkForTest(next?: SinkState, list?: Output[]) {
  state = next ?? EMPTY;
  outputs = list ?? [];
  winOutputs = [];
  wasGone = false;
  els.clear();
  ctxs.clear();
  snapshot = { v: ++version, state, outputs, win: winOutputs };
}
/** Test hook: Windows' list. */
export function setWinOutputsForTest(l: WinOutput[]) {
  winOutputs = l;
  changed();
}
export const currentTarget = target;
