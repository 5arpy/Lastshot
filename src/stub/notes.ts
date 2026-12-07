/**
 * Stub: Notes keeps its notes for the session (New note, typing, rename, Today's page), so the driver reaches a note body
 * (card app-keys-after-click T1). Imported after misc.ts: its `notes_list` answer is replaced here.
 * LS_STUB_MARKER
 */
import { keep, on } from "./core";
import { WELCOME_NOTE } from "./notesWelcome";

interface N {
  text: string;
  sidecar: string;
  modified: number;
}
// The notes a real first run has: the welcome note (the one that froze c8a14fe) and a session page.
const SESSION = ['# 2026-12-05 Roblox (2)', '', 'Played **Roblox** for 1 h 12 min. #session', '', '- [ ] review the **clutch**', '- [x] save a clip', ''].join(String.fromCharCode(10));
const store = keep<Record<string, N>>("notes", () => ({
  "Welcome to Lastshot Notes": { text: WELCOME_NOTE, sidecar: "", modified: Date.now() - 60_000 },
  "Sessions/2026-12-05 Roblox (2)": { text: SESSION, sidecar: "", modified: Date.now() - 120_000 },
}));
const folders = keep<string[]>("note-folders", () => ["Sessions"]);
const ROOT = "D:\\Notes";
const all = () => store.get();
const save = (id: string, n: N) => store.set({ ...all(), [id]: n });
const free = (folder: string, name: string) => {
  let id = folder ? `${folder}/${name}` : name;
  for (let k = 2; all()[id]; k++) id = `${folder ? folder + "/" : ""}${name} (${k})`;
  return id;
};
const info = (id: string, n: N) => {
  const lines = n.text.split("\n");
  return {
    id,
    name: id.split("/").pop()!,
    folder: id.includes("/") ? id.slice(0, id.lastIndexOf("/")) : "",
    title: lines.find((l) => /^# /.test(l))?.slice(2) ?? id.split("/").pop()!,
    preview: lines.filter((l) => l.trim() && !l.startsWith("#")).slice(0, 2).join(" ").slice(0, 150),
    modifiedMs: n.modified,
    bytes: n.text.length,
    done: lines.filter((l) => /^\s*[-*] \[x\]/.test(l)).length,
    total: lines.filter((l) => /^\s*[-*] \[[ x]\]/.test(l)).length,
    clips: 0,
    tags: [],
    pinned: false,
  };
};
const day = () => new Date().toISOString().slice(0, 10);

on({
  notes_list: () => ({
    root: ROOT,
    notes: Object.entries(all())
      .map(([id, n]) => info(id, n))
      .sort((a, b) => b.modifiedMs - a.modifiedMs),
    folders: [...folders.get()].sort(),
    missing: false,
    truncated: false,
  }),
  notes_search: () => [],
  note_read: ({ id }) => {
    const n = all()[String(id)];
    if (!n) throw new Error("That note is gone");
    return { text: n.text, sidecar: n.sidecar, modifiedMs: n.modified, dir: ROOT, readonly: false };
  },
  note_stat_time: ({ id }) => all()[String(id)]?.modified ?? 0,
  note_write: ({ id, text, sidecar }) => {
    const m = Date.now();
    save(String(id), { text: String(text), sidecar: sidecar == null ? (all()[String(id)]?.sidecar ?? "") : String(sidecar), modified: m });
    return m;
  },
  note_create: ({ folder, name, text }) => {
    const id = free(String(folder || ""), String(name || "Untitled"));
    save(id, { text: String(text ?? ""), sidecar: "", modified: Date.now() });
    return id;
  },
  note_today: ({ fresh }) => {
    const id = `Daily/${day()}`;
    if (!all()[id]) save(id, { text: String(fresh ?? ""), sidecar: "", modified: Date.now() });
    if (!folders.get().includes("Daily")) folders.set([...folders.get(), "Daily"]);
    return id;
  },
  note_append: ({ id, text }) => {
    const n = all()[String(id)];
    save(String(id), { text: (n?.text ?? "") + String(text), sidecar: n?.sidecar ?? "", modified: Date.now() });
    return String(id);
  },
  note_rename: ({ id, name }) => {
    const n = all()[String(id)];
    const folder = String(id).includes("/") ? String(id).slice(0, String(id).lastIndexOf("/")) : "";
    const to = free(folder, String(name));
    const next = { ...all() };
    delete next[String(id)];
    if (n) next[to] = n;
    store.set(next);
    return to;
  },
  note_versions: () => [],
});

// The UI watchdog (ui_guard.rs): what the page gets at start, and its holds, kept for the session.
// __stub.guardStart({unclean, failedStarts, safeMode}) sets the next start's answer (then reload).
interface GHeld { tab: string; address: string; why: string; detail: string; at: number }
const gStart = keep<{ unclean: boolean; failedStarts: number; safeMode: boolean }>("guard-start", () => ({ unclean: false, failedStarts: 0, safeMode: false }));
const gHeld = keep<GHeld[]>("guard-held", () => []);
on({
  ui_guard_info: () => ({ ...gStart.get(), held: gHeld.get(), incidents: [], hangSecs: 6, memCapMb: 4096 }),
  ui_beat: () => null,
  ui_guard_pause: () => null,
  ui_guard_hold: ({ tab, address, why, detail }) => {
    gHeld.set([...gHeld.get().filter((h) => h.tab !== tab), { tab: String(tab), address: String(address), why: String(why), detail: String(detail), at: Math.floor(Date.now() / 1000) }]);
    return null;
  },
  ui_guard_release: ({ tab }) => (gHeld.set(gHeld.get().filter((h) => h.tab !== tab)), null),
});
const sw = window as unknown as { __stub?: Record<string, unknown> };
sw.__stub ??= {};
Object.assign(sw.__stub, {
  guardStart: (o: { unclean?: boolean; failedStarts?: number; safeMode?: boolean; held?: GHeld[] }) => {
    gStart.set({ unclean: !!o.unclean, failedStarts: o.failedStarts ?? 0, safeMode: !!o.safeMode });
    if (o.held) gHeld.set(o.held);
  },
});
