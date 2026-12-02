/**
 * The Notes side of the bridge (src-tauri/src/notes.rs). In a browser (the
 * vite dev server, tests) a small in-memory store answers instead, with a few
 * real-looking notes, so the page can be built and looked at without the app.
 */
import { isTauri } from "../lib/bridge";

export interface NoteInfo {
  id: string;
  name: string;
  folder: string;
  title: string;
  preview: string;
  modifiedMs: number;
  bytes: number;
  done: number;
  total: number;
  clips: number;
  tags: string[];
  pinned: boolean;
}
export interface NoteList {
  root: string;
  notes: NoteInfo[];
  folders: string[];
  missing: boolean;
  truncated: boolean;
}
export interface NoteFile {
  text: string;
  sidecar: string;
  modifiedMs: number;
  dir: string;
  readonly: boolean;
}
export interface Hit {
  id: string;
  name: string;
  line: number;
  snippet: string;
  score: number;
}
export interface Version {
  ms: number;
  bytes: number;
}
export interface StatQ {
  path: string;
  fileId?: string | null;
}
export interface StatA {
  exists: boolean;
  dir: boolean;
  size: number;
  modifiedMs: number;
  fileId: string | null;
  movedTo: string | null;
  driveGone: boolean;
}
export interface NotePrefs {
  dir: string;
  defaultDir: string;
  session: boolean;
}

function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const t = window.__TAURI__;
  if (!t) return Promise.reject(new Error("Tauri API unavailable"));
  return t.core.invoke<T>(cmd, args);
}

// ------------------------------------------------------------ the simulation

interface SimNote {
  text: string;
  sidecar: string;
  modified: number;
}
const sim = {
  notes: new Map<string, SimNote>(),
  folders: new Set<string>(["Games", "Games/Valorant", "Work", "Sessions", "Daily"]),
  versions: new Map<string, { ms: number; text: string }[]>(),
  seeded: false,
  session: true,
  dir: "D:\\Notes",
};
const DAY = 86_400_000;
function seed() {
  if (sim.seeded) return;
  sim.seeded = true;
  const now = Date.now();
  const put = (id: string, text: string, ago: number, pinned = false) => sim.notes.set(id, { text, sidecar: pinned ? '{"pinned":true}' : "", modified: now - ago });
  put(
    "Sessions/2026-12-01 Valorant",
    `Monday 1 December 2026, started 21:14

## From last time

- [ ] Crosshair placement on Ascent A long
- [ ] Review the Haven C retake

## Notes

Warm-up felt slow, first ten minutes of the deathmatch were bad. Better after switching to the 0.38 sensitivity again. #aim

- [x] Warm up 10 min
- [ ] Watch the retake at [0:41] and write down what I missed

## Moments

- 21:36 marked a moment
- 21:52 saved a clip (28 s)

\`\`\`lsclip
path: D:\\Clips\\Valorant\\Valorant 2026-12-01 21-52-08.mp4
title: Valorant 2026-12-01 21-52-08
len: 28.0
size: 41300000
made: 1764622328000
\`\`\`

- 22:07 saved a clip (19 s)

\`\`\`lsclip
path: D:\\Clips\\Valorant\\Valorant 2026-12-01 22-07-41.mp4
title: Valorant 2026-12-01 22-07-41
len: 19.0
size: 27100000
made: 1764623261000
at: 0:06
\`\`\`
`,
    now - 3 * 3_600_000,
  );
  put(
    "Games/Valorant/Crosshair and sensitivity",
    `# Crosshair and sensitivity

Settings that work for me right now.

- Sensitivity **0.38**, eDPI 304
- Crosshair: green, outline off, centre dot off
- Keep the head line at the top of the screen

> Aim at where the head will be, not at the wall.

| Map | Angle | Note |
| --- | --- | --- |
| Ascent | A long | hold wide, shoulder peek |
| Haven | C link | jiggle, then swing |

#aim #valorant
`,
    now - 2 * DAY,
    true,
  );
  put(
    "Games/Valorant/Retake review",
    `# Retake review

Clip of the lost retake with my notes.

\`\`\`lsclip
path: D:\\Clips\\Valorant\\Valorant 2026-11-30 20-15-33.mp4
title: Haven C retake
len: 34.0
size: 52000000
made: 1764529333000
\`\`\`

- [0:12] Dry peek, no utility used
- [0:21] Should have waited for the teammate flash
- [0:30] Died to the same angle again

Next: practice the jiggle peek in the range for 5 minutes. #valorant
`,
    now - 1 * DAY,
  );
  put(
    "Work/Bug report template",
    `# Bug: title here

## Steps

1. Open the app
2. Click the thing
3. See the problem

## Expected

## Actual

\`\`\`lsfolder
path: D:\\Clips\\Valorant
sort: date
\`\`\`
`,
    now - 6 * DAY,
  );
  put("Daily/2026-12-02", "# Tuesday 2 December\n\n- [ ] Edit the Haven clip\n- [ ] Reply to the coach\n", now - 20 * 60_000);
  put("Shopping and ideas", "Ideas for the channel:\n\n- Ace compilation\n- A tutorial about the jiggle peek\n- [ ] Pick the thumbnail frame\n", now - 9 * DAY);
}
const simInfo = (id: string, n: SimNote): NoteInfo => {
  const lines = n.text.split("\n");
  const title = lines.find((l) => /^# /.test(l))?.slice(2) ?? id.split("/").pop()!;
  const total = lines.filter((l) => /^\s*[-*] \[[ x]\]/.test(l)).length;
  const done = lines.filter((l) => /^\s*[-*] \[x\]/.test(l)).length;
  const tags = [...new Set([...n.text.matchAll(/(?:^|\s)#([a-z][\w-]*)/g)].map((m) => m[1]))];
  const preview = lines.filter((l) => l.trim() && !/^(#|```|[a-z]+: )/.test(l)).slice(0, 2).map((l) => l.trim().replace(/^[-*>]+\s*(\[[ xX]\]\s*)?/, "")).join(" ").replace(/\*\*|`/g, "").slice(0, 150);
  return {
    id,
    name: id.split("/").pop()!,
    folder: id.includes("/") ? id.slice(0, id.lastIndexOf("/")) : "",
    title,
    preview,
    modifiedMs: n.modified,
    bytes: n.text.length,
    done,
    total,
    clips: (n.text.match(/```lsclip/g) ?? []).length,
    tags,
    pinned: n.sidecar.includes('"pinned":true'),
  };
};
const simOnly = <T>(f: () => T): Promise<T> => {
  seed();
  return Promise.resolve(f());
};

// ------------------------------------------------------------ the API

export const notesApi = {
  prefs: (): Promise<NotePrefs> => (isTauri() ? invoke("notes_prefs") : simOnly(() => ({ dir: sim.dir, defaultDir: "D:\\Notes", session: sim.session }))),
  setPrefs: (p: { dir?: string; session?: boolean }): Promise<void> =>
    isTauri()
      ? invoke("notes_set_prefs", p)
      : simOnly(() => {
          if (p.dir !== undefined) sim.dir = p.dir || "D:\\Notes";
          if (p.session !== undefined) sim.session = p.session;
        }),
  list: (): Promise<NoteList> =>
    isTauri()
      ? invoke("notes_list")
      : simOnly(() => ({
          root: sim.dir,
          notes: [...sim.notes].map(([id, n]) => simInfo(id, n)).sort((a, b) => b.modifiedMs - a.modifiedMs),
          folders: [...sim.folders].sort(),
          missing: false,
          truncated: false,
        })),
  search: (query: string, limit = 60): Promise<Hit[]> =>
    isTauri()
      ? invoke("notes_search", { query, limit })
      : simOnly(() => {
          const w = query.toLowerCase().split(/\s+/).filter(Boolean);
          const out: Hit[] = [];
          for (const [id, n] of sim.notes) {
            const low = (id + "\n" + n.text).toLowerCase();
            if (!w.length || !w.every((x) => low.includes(x))) continue;
            const li = n.text.split("\n").findIndex((l) => l.toLowerCase().includes(w[0]));
            out.push({ id, name: id.split("/").pop()!, line: li + 1, snippet: li >= 0 ? n.text.split("\n")[li].trim().slice(0, 160) : "", score: id.toLowerCase().includes(w[0]) ? 100 : 1 });
          }
          return out.sort((a, b) => b.score - a.score).slice(0, limit);
        }),
  read: (id: string): Promise<NoteFile> =>
    isTauri()
      ? invoke("note_read", { id })
      : simOnly(() => {
          const n = sim.notes.get(id);
          if (!n) throw new Error("This note is not there any more.");
          return { text: n.text, sidecar: n.sidecar, modifiedMs: n.modified, dir: `${sim.dir}\\${id.replace(/\//g, "\\")}.lsnote`, readonly: false };
        }),
  statTime: (id: string): Promise<number> => (isTauri() ? invoke("note_stat_time", { id }) : simOnly(() => sim.notes.get(id)?.modified ?? 0)),
  /** Rejects with "CHANGED" when the file changed on disk since `baseMs`. */
  write: (id: string, text: string, sidecar: string | undefined, baseMs: number | undefined, force = false): Promise<number> =>
    isTauri()
      ? invoke("note_write", { id, text, sidecar: sidecar ?? null, baseMs: baseMs ?? null, force })
      : simOnly(() => {
          const n = sim.notes.get(id);
          if (n && !force && baseMs !== undefined && n.modified !== baseMs) throw new Error("CHANGED");
          const v = sim.versions.get(id) ?? [];
          if (n && n.text.trim()) v.unshift({ ms: Date.now(), text: n.text });
          sim.versions.set(id, v.slice(0, 20));
          const modified = Date.now();
          sim.notes.set(id, { text, sidecar: sidecar ?? n?.sidecar ?? "", modified });
          return modified;
        }),
  create: (folder: string, name: string, text: string): Promise<string> =>
    isTauri()
      ? invoke("note_create", { folder, name, text })
      : simOnly(() => {
          let id = folder ? `${folder}/${name}` : name;
          for (let n = 2; sim.notes.has(id); n++) id = `${folder ? folder + "/" : ""}${name} (${n})`;
          sim.notes.set(id, { text, sidecar: "", modified: Date.now() });
          return id;
        }),
  today: (fresh: string): Promise<string> =>
    isTauri()
      ? invoke("note_today", { fresh })
      : simOnly(() => {
          const id = `Daily/${new Date().toISOString().slice(0, 10)}`;
          if (!sim.notes.has(id)) sim.notes.set(id, { text: fresh, sidecar: "", modified: Date.now() });
          return id;
        }),
  append: (id: string, fresh: string, text: string): Promise<string> =>
    isTauri()
      ? invoke("note_append", { id, fresh, text })
      : simOnly(() => {
          const n = sim.notes.get(id);
          const base = n ? n.text : fresh;
          sim.notes.set(id, { text: base.replace(/\n*$/, "\n") + text.replace(/\n*$/, "\n"), sidecar: n?.sidecar ?? "", modified: Date.now() });
          return id;
        }),
  rename: (id: string, name: string): Promise<string> =>
    isTauri()
      ? invoke("note_rename", { id, name })
      : simOnly(() => {
          const folder = id.includes("/") ? id.slice(0, id.lastIndexOf("/") + 1) : "";
          const to = folder + name;
          const n = sim.notes.get(id);
          if (n && to !== id) {
            sim.notes.delete(id);
            sim.notes.set(to, n);
          }
          return to;
        }),
  move: (id: string, folder: string): Promise<string> =>
    isTauri()
      ? invoke("note_move", { id, folder })
      : simOnly(() => {
          const to = (folder ? folder + "/" : "") + id.split("/").pop();
          const n = sim.notes.get(id);
          if (n) {
            sim.notes.delete(id);
            sim.notes.set(to, n);
          }
          return to;
        }),
  recycle: (id: string): Promise<void> => (isTauri() ? invoke("note_recycle", { id }) : simOnly(() => void sim.notes.delete(id))),
  folderNew: (parent: string, name: string): Promise<string> =>
    isTauri()
      ? invoke("note_folder_new", { parent, name })
      : simOnly(() => {
          const id = parent ? `${parent}/${name}` : name;
          sim.folders.add(id);
          return id;
        }),
  folderRename: (folder: string, name: string): Promise<string> =>
    isTauri()
      ? invoke("note_folder_rename", { folder, name })
      : simOnly(() => {
          const to = (folder.includes("/") ? folder.slice(0, folder.lastIndexOf("/") + 1) : "") + name;
          for (const [id, n] of [...sim.notes]) if (id.startsWith(folder + "/")) (sim.notes.delete(id), sim.notes.set(to + id.slice(folder.length), n));
          for (const f of [...sim.folders]) if (f === folder || f.startsWith(folder + "/")) (sim.folders.delete(f), sim.folders.add(to + f.slice(folder.length)));
          return to;
        }),
  folderRecycle: (folder: string): Promise<void> =>
    isTauri()
      ? invoke("note_folder_recycle", { folder })
      : simOnly(() => {
          for (const id of [...sim.notes.keys()]) if (id.startsWith(folder + "/")) sim.notes.delete(id);
          for (const f of [...sim.folders]) if (f === folder || f.startsWith(folder + "/")) sim.folders.delete(f);
        }),
  /** A pasted or dropped picture, as base64; the path below the note's folder. */
  asset: (id: string, hint: string, base64: string): Promise<string> =>
    isTauri() ? invoke("note_asset", { id, hint, data: base64 }) : simOnly(() => `assets/${hint || "pasted.png"}`),
  versions: (id: string): Promise<Version[]> =>
    isTauri() ? invoke("note_versions", { id }) : simOnly(() => (sim.versions.get(id) ?? []).map((v) => ({ ms: v.ms, bytes: v.text.length }))),
  versionText: (id: string, ms: number): Promise<string> =>
    isTauri() ? invoke("note_version_text", { id, ms }) : simOnly(() => sim.versions.get(id)?.find((v) => v.ms === ms)?.text ?? ""),
  stat: (items: StatQ[]): Promise<StatA[]> =>
    isTauri()
      ? invoke("notes_stat", { items: items.map((i) => ({ path: i.path, fileId: i.fileId ?? null })) })
      : Promise.resolve(items.map((i) => ({ exists: !/missing/i.test(i.path), dir: !/\.[a-z0-9]{2,4}$/i.test(i.path), size: 8_400_000, modifiedMs: Date.now() - 3 * DAY, fileId: null, movedTo: null, driveGone: false }))),
  openUrl: (url: string): Promise<void> => (isTauri() ? invoke("note_open_url", { url }) : Promise.resolve(void window.open(url, "_blank"))),
};

// ------------------------------------------------------------ addresses

const NOTES = "lastshot://notes";

/** `lastshot://notes/Games/Retake review` for a note id; the bare page for none. */
export function noteAddress(id?: string | null, line?: number): string {
  if (!id) return NOTES;
  return `${NOTES}/${id.split("/").map(encodeURIComponent).join("/")}${line ? `#L${line}` : ""}`;
}

/** The note id an address names (null: the list). */
export function noteIdOf(sub: string | undefined): string | null {
  if (!sub) return null;
  try {
    return sub.split("/").map(decodeURIComponent).join("/") || null;
  } catch {
    return null;
  }
}
