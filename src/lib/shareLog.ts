/**
 * "Not shared yet": a local note of which clips left Lastshot (copied to paste, shrunk for Discord,
 * dragged out, made into a GIF, exported from). It lets the library show the clips you never sent
 * anywhere. It stays on this PC, is never sent, can be turned off and cleared in Settings, and
 * records only a file path and a time. On by default.
 */
const KEY = "lastshot.shareLog";
const OFF_KEY = "lastshot.shareLog.off";
const MAX = 5000;
const norm = (p: string) => p.replace(/\//g, "\\").toLowerCase();

let map: Map<string, number> | null = null;
const subs = new Set<() => void>();
let version = 0;
const emit = () => {
  version++;
  subs.forEach((f) => f());
};

function read(): Map<string, number> {
  if (map) return map;
  map = new Map();
  try {
    const o = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, unknown>;
    for (const [k, v] of Object.entries(o)) if (typeof v === "number") map.set(k, v);
  } catch {
    /* no storage */
  }
  return map;
}
function save() {
  try {
    const m = read();
    while (m.size > MAX) m.delete(m.keys().next().value as string);
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(m)));
  } catch {
    /* no storage */
  }
}

export function sharingLogOn(): boolean {
  try {
    return localStorage.getItem(OFF_KEY) !== "1";
  } catch {
    return true;
  }
}
export function setSharingLog(on: boolean): void {
  try {
    if (on) localStorage.removeItem(OFF_KEY);
    else {
      localStorage.setItem(OFF_KEY, "1");
    }
  } catch {
    /* no storage */
  }
  emit();
}

/** These files just left Lastshot. */
export function recordShared(paths: string[], now = Date.now()): void {
  if (!sharingLogOn() || !paths.length) return;
  // The hub, the viewer and the main window each hold a copy: read the saved note again so one never overwrites another's entries.
  map = null;
  const m = read();
  for (const p of paths) if (p) m.set(norm(p), now);
  save();
  emit();
}

export const sharedAt = (path: string): number | undefined => read().get(norm(path));
export const sharedCount = (): number => read().size;

export function clearSharingLog(): void {
  map = null;
  read().clear();
  save();
  emit();
}

// Another window wrote the note: take its version (and tell the lists to redraw).
try {
  if (typeof window !== "undefined") {
    window.addEventListener("storage", (e) => {
      if (e.key === KEY || e.key === OFF_KEY || e.key === null) {
        map = null;
        emit();
      }
    });
  }
} catch {
  /* no window */
}

/** For useSyncExternalStore. */
export const sharingLog = {
  subscribe: (f: () => void) => {
    subs.add(f);
    return () => void subs.delete(f);
  },
  version: () => version,
};

/** For tests. */
export const _resetSharingLog = () => {
  map = null;
  version = 0;
};
