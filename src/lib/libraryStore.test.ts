import { describe, expect, it, vi } from "vitest";
import { FRESH_MS, keyOf, LibraryStore, type LibraryApi } from "./libraryStore";
import type { ClipMetadata, LibraryDelta, LibrarySnapshot } from "./types";

const clip = (path: string, at: number, extra: Partial<ClipMetadata> = {}): ClipMetadata => ({
  id: path,
  path,
  file_name: path.split("\\").pop() ?? path,
  title: path,
  duration_seconds: 10,
  size_bytes: 100,
  created_unix_ms: at,
  width: 1920,
  height: 1080,
  fps: 60,
  has_audio: true,
  game: null,
  thumbnail: null,
  favorite: false,
  tags: [],
  ...extra,
});

const delta = (seq: number, d: Partial<LibraryDelta>): LibraryDelta => ({
  seq,
  added: [],
  changed: [],
  removed: [],
  renamed: [],
  dirs: [],
  folders: false,
  shots: false,
  reset: false,
  ...d,
});

/** A fake backend: the list it returns, its deltas, and what was asked. */
function fake(first: LibrarySnapshot) {
  let send: (d: LibraryDelta) => void = () => undefined;
  let snap = first;
  let gate: Promise<void> = Promise.resolve();
  const api: LibraryApi & { reads: number; watched: string[][] } = {
    reads: 0,
    watched: [],
    async getLibrary() {
      api.reads += 1;
      const s = snap;
      await gate;
      return s;
    },
    async onLibraryDelta(h) {
      send = h;
      return () => undefined;
    },
    async libraryWatchDirs(dirs) {
      api.watched.push(dirs);
    },
  };
  return {
    api,
    send: (d: LibraryDelta) => send(d),
    setSnap: (s: LibrarySnapshot) => (snap = s),
    hold: () => {
      let open = () => undefined as void;
      gate = new Promise<void>((r) => (open = r));
      return () => open();
    },
  };
}

const paths = (s: LibraryStore) => s.getSnapshot().clips.map((c) => c.path);
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("the live library store", () => {
  it("shows a new clip first, at once, highlighted, without reading the list again", async () => {
    const f = fake({ seq: 4, clips: [clip("C:\\a.mp4", 1)] });
    const s = new LibraryStore(f.api);
    s.start();
    await flush();
    await flush();
    expect(s.getSnapshot().status).toBe("ready");
    f.send(delta(5, { added: [clip("C:\\new.mp4", 9)] }));
    expect(paths(s)).toEqual(["C:\\new.mp4", "C:\\a.mp4"]);
    expect(s.isFresh("c:/NEW.mp4")).toBe(true);
    expect(s.isFresh("C:\\a.mp4")).toBe(false);
    expect(f.api.reads).toBe(1);
    // An old delta (already in the list) changes nothing.
    f.send(delta(5, { removed: ["C:\\new.mp4"] }));
    expect(paths(s)).toHaveLength(2);
  });

  it("the highlight goes by itself", async () => {
    vi.useFakeTimers();
    try {
      const f = fake({ seq: 0, clips: [] });
      const s = new LibraryStore(f.api);
      s.start();
      await vi.runAllTimersAsync();
      f.send(delta(1, { added: [clip("C:\\n.mp4", 1)] }));
      expect(s.getSnapshot().fresh.size).toBe(1);
      await vi.advanceTimersByTimeAsync(FRESH_MS + 100);
      expect(s.getSnapshot().fresh.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the changes that happen while the list is being read", async () => {
    const f = fake({ seq: 2, clips: [clip("C:\\a.mp4", 1)] });
    const open = f.hold();
    const s = new LibraryStore(f.api);
    s.start();
    await flush();
    f.send(delta(2, { added: [clip("C:\\old-news.mp4", 3)] })); // in the list already
    f.send(delta(3, { added: [clip("C:\\b.mp4", 5)] }));
    expect(s.getSnapshot().status).toBe("loading");
    open();
    await flush();
    await flush();
    expect(paths(s)).toEqual(["C:\\b.mp4", "C:\\a.mp4"]);
  });

  it("a missing delta or a reset reads the list again", async () => {
    const f = fake({ seq: 1, clips: [clip("C:\\a.mp4", 1)] });
    const s = new LibraryStore(f.api);
    s.start();
    await flush();
    await flush();
    f.setSnap({ seq: 9, clips: [clip("C:\\a.mp4", 1), clip("C:\\z.mp4", 2)] });
    f.send(delta(9, {})); // 2..8 never came
    await flush();
    await flush();
    expect(f.api.reads).toBe(2);
    expect(paths(s)).toEqual(["C:\\z.mp4", "C:\\a.mp4"]);
    f.setSnap({ seq: 10, clips: [] });
    f.send(delta(10, { reset: true }));
    await flush();
    await flush();
    expect(paths(s)).toEqual([]);
  });

  it("renames and moves keep the clip in place, with its new name; deletes go", async () => {
    const f = fake({ seq: 0, clips: [clip("C:\\a.mp4", 3), clip("C:\\b.mp4", 2), clip("C:\\c.mp4", 1)] });
    const s = new LibraryStore(f.api);
    s.start();
    await flush();
    await flush();
    f.send(delta(1, { renamed: [{ from: "C:\\b.mp4", clip: clip("C:\\Best\\b.mp4", 2, { favorite: true }) }], removed: ["C:\\c.mp4"] }));
    expect(paths(s)).toEqual(["C:\\a.mp4", "C:\\Best\\b.mp4"]);
    expect(s.getSnapshot().clips[1].favorite).toBe(true);
    expect(s.getSnapshot().fresh.size).toBe(0);
  });

  it("a clip being written shows as saving and glows again when it is done", async () => {
    const f = fake({ seq: 0, clips: [] });
    const s = new LibraryStore(f.api);
    s.start();
    await flush();
    await flush();
    f.send(delta(1, { added: [clip("C:\\rec.mp4", 5, { writing: true, duration_seconds: 0 })] }));
    expect(s.getSnapshot().clips[0].writing).toBe(true);
    const before = s.getSnapshot().clips;
    f.send(delta(2, { changed: [clip("C:\\rec.mp4", 5, { writing: true, size_bytes: 5000, duration_seconds: 0 })] }));
    expect(s.getSnapshot().clips[0].size_bytes).toBe(5000);
    expect(s.getSnapshot().clips).not.toBe(before);
    f.send(delta(3, { changed: [clip("C:\\rec.mp4", 5, { duration_seconds: 61 })] }));
    expect(s.getSnapshot().clips[0].writing).toBeFalsy();
    expect(s.isFresh("C:\\rec.mp4")).toBe(true);
  });

  it("many clips at once (a linked folder) are not all highlighted", async () => {
    const f = fake({ seq: 0, clips: [] });
    const s = new LibraryStore(f.api);
    s.start();
    await flush();
    await flush();
    f.send(delta(1, { added: Array.from({ length: 40 }, (_, i) => clip(`D:\\x\\${i}.mp4`, i)) }));
    expect(s.getSnapshot().clips).toHaveLength(40);
    expect(s.getSnapshot().fresh.size).toBe(0);
  });

  it("a star changes at once (before the backend says so) and nothing else moves", async () => {
    const f = fake({ seq: 0, clips: [clip("C:\\a.mp4", 2), clip("C:\\b.mp4", 1)] });
    const s = new LibraryStore(f.api);
    s.start();
    await flush();
    await flush();
    const b0 = s.getSnapshot().clips[1];
    s.patch(["c:/A.MP4"], (c) => ({ ...c, favorite: true }));
    expect(s.getSnapshot().clips[0].favorite).toBe(true);
    expect(s.getSnapshot().clips[1]).toBe(b0);
  });

  it("an older list never replaces a newer one", async () => {
    const f = fake({ seq: 1, clips: [clip("C:\\a.mp4", 1)] });
    const s = new LibraryStore(f.api);
    s.start();
    await flush();
    await flush();
    f.send(delta(2, { added: [clip("C:\\b.mp4", 2)] }));
    f.setSnap({ seq: 1, clips: [clip("C:\\a.mp4", 1)] });
    await s.reload();
    expect(paths(s)).toEqual(["C:\\b.mp4", "C:\\a.mp4"]);
  });

  it("tells the backend which folders this window shows, each once", async () => {
    vi.useFakeTimers();
    try {
      const f = fake({ seq: 0, clips: [] });
      const s = new LibraryStore(f.api);
      const a = s.watchDir("D:\\Downloads");
      const b = s.watchDir("d:/downloads");
      const c = s.watchDir("E:\\Pics");
      await vi.advanceTimersByTimeAsync(200);
      expect(f.api.watched.at(-1)?.map(keyOf).sort()).toEqual(["d:\\downloads", "e:\\pics"]);
      a();
      c();
      await vi.advanceTimersByTimeAsync(200);
      expect(f.api.watched.at(-1)?.map(keyOf)).toEqual(["d:\\downloads"]);
      b();
      await vi.advanceTimersByTimeAsync(200);
      expect(f.api.watched.at(-1)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a first read that fails is tried again, and the backend's reset brings the list", async () => {
    vi.useFakeTimers();
    try {
      const f = fake({ seq: 3, clips: [clip("C:\\a.mp4", 1)] });
      let fails = 2;
      const real = f.api.getLibrary.bind(f.api);
      f.api.getLibrary = async (r?: boolean) => {
        if (fails-- > 0) {
          f.api.reads += 1;
          throw new Error("D: is not there yet");
        }
        return real(r);
      };
      const s = new LibraryStore(f.api);
      s.start();
      await vi.advanceTimersByTimeAsync(10);
      expect(s.getSnapshot().status).toBe("error");
      // Deltas while there is no list are not applied (folder views still hear them).
      const heard: string[][] = [];
      s.onDelta((d) => void heard.push(d.dirs));
      f.send(delta(1, { added: [clip("C:\\half.mp4", 2)], dirs: ["C:\\x"] }));
      expect(s.getSnapshot().clips).toEqual([]);
      expect(heard).toEqual([["C:\\x"]]);
      await vi.advanceTimersByTimeAsync(2100); // the first retry fails too
      expect(f.api.reads).toBe(2);
      expect(s.getSnapshot().status).toBe("error");
      f.send(delta(3, { reset: true })); // the backend found the drive
      await vi.advanceTimersByTimeAsync(10);
      expect(s.getSnapshot().status).toBe("ready");
      expect(paths(s)).toEqual(["C:\\a.mp4"]);
      const reads = f.api.reads;
      await vi.advanceTimersByTimeAsync(10_000); // no retries once it worked
      expect(f.api.reads).toBe(reads);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a window shown again reads the folders it shows again (not the library)", async () => {
    const f = fake({ seq: 0, clips: [] });
    const s = new LibraryStore(f.api);
    s.start();
    await flush();
    await flush();
    const stop = s.watchDir("D:\\Downloads");
    const heard: string[][] = [];
    s.onDelta((d) => void heard.push(d.dirs));
    s.shown();
    s.shown(); // twice in a row: once
    expect(heard).toEqual([["D:\\Downloads"]]);
    expect(f.api.reads).toBe(1);
    stop();
  });

  it("10,000 clips: a new one is in place quickly", async () => {
    const many = Array.from({ length: 10_000 }, (_, i) => clip(`C:\\c\\${i}.mp4`, i));
    const f = fake({ seq: 0, clips: many });
    const s = new LibraryStore(f.api);
    s.start();
    await flush();
    await flush();
    const t0 = performance.now();
    for (let i = 1; i <= 20; i++) f.send(delta(i, { added: [clip(`C:\\n\\${i}.mp4`, 20_000 + i)] }));
    const each = (performance.now() - t0) / 20;
    expect(s.getSnapshot().clips[0].path).toBe("C:\\n\\20.mp4");
    expect(each).toBeLessThan(40);
  });
});
