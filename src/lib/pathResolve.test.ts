import { beforeEach, describe, expect, it } from "vitest";
import { forgetListings, folderWordsFor, looksLikePath, nameScore, resolvePath, withTimeout, type DirItem, type ResolveCtx } from "./pathResolve";

// A tiny fake disk: path -> items.
const U = "C:\\Users\\Me";
const tree: Record<string, string[]> = {
  [U]: ["Documents/", "Downloads/", "Videos/", "notes.txt"],
  [`${U}\\Documents`]: ["Lastshot/", "Last Year/", "Work/", "cv.pdf"],
  [`${U}\\Documents\\Lastshot`]: ["clips/", "readme.md", "Notes/"],
  [`${U}\\Videos`]: ["Captures/", "a.mp4"],
  "C:\\": ["Users/"],
  "C:\\Users": ["Me/"],
  "D:\\": ["Games/", "Clips/"],
  "\\\\nas\\media": ["Movies/"],
};
const ls = async (path: string): Promise<DirItem[]> => {
  const k = Object.keys(tree).find((x) => x.toLowerCase() === path.replace(/\\+$/, "").toLowerCase() || x.toLowerCase() === path.toLowerCase());
  if (!k) throw new Error("not found");
  return tree[k].map((n) => {
    const dir = n.endsWith("/");
    const name = n.replace(/\/$/, "");
    return { name, path: `${k.replace(/\\$/, "")}\\${name}`, dir };
  });
};
const ctx = (o: Partial<ResolveCtx> = {}): ResolveCtx => ({
  known: { home: U, documents: `${U}\\Documents`, downloads: `${U}\\Downloads`, videos: `${U}\\Videos`, desktop: `${U}\\Desktop` },
  env: { USERPROFILE: U, APPDATA: `${U}\\AppData\\Roaming` },
  clips: "D:\\Clips",
  drives: [{ root: "C:\\" }, { root: "D:\\" }],
  roots: [{ name: "Captures", path: `${U}\\Videos\\Captures`, why: "pinned" }],
  listDir: ls,
  ...o,
});

beforeEach(() => forgetListings());

describe("nameScore", () => {
  it("ranks exact over start over word over inside over letters", () => {
    const s = ["lastshot", "lastshot pro", "my lastshot", "ablastshot", "l-a-s-t-s-h-o-t"].map((n) => nameScore(n, "lastshot"));
    expect(s[0]).toBe(100);
    expect(s[1]).toBeGreaterThan(s[2]);
    expect(s[2]).toBeGreaterThan(s[3]);
    expect(s[3]).toBeGreaterThan(0);
    expect(nameScore("Lastshot", "LSH")).toBeGreaterThan(0);
    expect(nameScore("Work", "lastshot")).toBe(0);
  });
});

describe("looksLikePath", () => {
  it("knows paths from words", () => {
    for (const t of ["documents/lastshot", "docs\\x", "C:", "c:\\", "\\\\nas\\x", "~", "~/v", "%APPDATA%", "shell:downloads", "a/b"]) expect(looksLikePath(t), t).toBe(true);
    for (const t of ["screenshot", "take a screenshot", "settings", "lastshot://settings", ""]) expect(looksLikePath(t), t).toBe(false);
  });
  it("folder words by start", () => {
    expect(folderWordsFor("doc")).toContain("documents");
    expect(folderWordsFor("down")).toEqual(["downloads"]);
    expect(folderWordsFor("x")).toEqual([]);
  });
});

describe("resolvePath", () => {
  it("documents/lastshot is the Lastshot folder, at the top", async () => {
    const r = await resolvePath("documents/lastshot", ctx());
    expect(r.folders[0].path).toBe(`${U}\\Documents\\Lastshot`);
    expect(r.exact).toBe(`${U}\\Documents\\Lastshot`);
    expect(r.folders[0].complete).toBe(`${U}\\Documents\\Lastshot\\`);
  });
  it("any slash, any case, partial names", async () => {
    for (const t of ["DOCUMENTS\\LASTSHOT", "docs/last", "doc/lsh"]) {
      const r = await resolvePath(t, ctx());
      expect(r.folders.map((f) => f.path), t).toContain(`${U}\\Documents\\Lastshot`);
    }
    // With the closing slash it is the folder itself, and its insides follow.
    const inside = await resolvePath("Documents/lastshot/", ctx());
    expect(inside.exact).toBe(`${U}\\Documents\\Lastshot`);
    expect(inside.folders.map((f) => f.name)).toEqual(expect.arrayContaining(["clips", "Notes"]));
    const r = await resolvePath("docs/last", ctx());
    expect(r.folders.map((f) => f.name).slice(0, 2).sort()).toEqual(["Last Year", "Lastshot"]);
  });
  it("a trailing slash lists the folders and files inside", async () => {
    const r = await resolvePath("documents/", ctx());
    expect(r.exact).toBe(`${U}\\Documents`);
    // The folder itself first (Enter opens it), then what is inside, in name order.
    expect(r.folders.map((f) => f.name)).toEqual(["Documents", "Last Year", "Lastshot", "Work"]);
    expect(r.files.map((f) => f.name)).toEqual(["cv.pdf"]);
  });
  it("files in the last piece", async () => {
    const r = await resolvePath("documents/lastshot/read", ctx());
    expect(r.files[0].path).toBe(`${U}\\Documents\\Lastshot\\readme.md`);
  });
  it("a single known word is the folder itself; Tab goes on inside", async () => {
    const r = await resolvePath("downloads", ctx());
    expect(r.folders[0].path).toBe(`${U}\\Downloads`);
    expect(r.folders[0].complete).toBe(`${U}\\Downloads\\`);
    expect((await resolvePath("doc", ctx())).folders.map((f) => f.name)).toContain("Documents");
  });
  it("~, %ENV%, drives, UNC, other drives", async () => {
    expect((await resolvePath("~/vid", ctx())).folders[0].path).toBe(`${U}\\Videos`);
    expect((await resolvePath("%USERPROFILE%\\doc", ctx())).folders[0].path).toBe(`${U}\\Documents`);
    expect((await resolvePath("c:\\users\\me\\vid", ctx())).folders[0].path).toBe(`${U}\\Videos`);
    expect((await resolvePath("d:", ctx())).folders.map((f) => f.name)).toEqual(expect.arrayContaining(["Games", "Clips"]));
    expect((await resolvePath("d/gam", ctx())).folders[0].path).toBe("D:\\Games");
    expect((await resolvePath("\\\\nas\\media\\mov", ctx())).folders[0].path).toBe("\\\\nas\\media\\Movies");
    expect((await resolvePath("clips", ctx())).folders[0].path).toBe("D:\\Clips");
  });
  it("pinned and the current folder are first pieces too", async () => {
    expect((await resolvePath("captu", ctx())).folders[0].path).toBe(`${U}\\Videos\\Captures`);
    const r = await resolvePath("lastshot/clips", ctx({ cwd: `${U}\\Documents`, roots: [] }));
    expect(r.folders[0].path).toBe(`${U}\\Documents\\Lastshot\\clips`);
  });
  it("a missing folder says where it stops", async () => {
    const r = await resolvePath("documents/nothing-here", ctx());
    expect(r.missing).toMatchObject({ parent: `${U}\\Documents`, parentName: "Documents", name: "nothing-here" });
    expect(r.folders[0].path).toBe(`${U}\\Documents`);
    const deep = await resolvePath("documents/zzz/yyy", ctx());
    expect(deep.missing).toMatchObject({ name: "zzz", rest: ["yyy"] });
  });
  it("unreadable and slow places never throw or hang", async () => {
    const r = await resolvePath("c:\\nope\\x", ctx());
    expect(r.missing?.name).toBe("nope");
    const slow = ctx({ listDir: (p) => withTimeout(new Promise<DirItem[]>(() => undefined), 20, p) });
    const s = await resolvePath("\\\\ghost\\share\\a", slow);
    expect(s.unreachable).toBe("\\\\ghost\\share");
    expect((await resolvePath("\\\\ghost", ctx())).folders).toEqual([]);
  });
  it("stale answers stop reading", async () => {
    let reads = 0;
    const r = await resolvePath("documents/lastshot/x", ctx({ isStale: () => true, listDir: async (p) => (reads++, ls(p)) }));
    expect(reads).toBe(0);
    expect(r.folders).toEqual([]);
  });
  it("reads one level per piece, a bounded number of times", async () => {
    let reads = 0;
    await resolvePath("documents/lastshot/clips", ctx({ listDir: async (p) => (reads++, ls(p)) }));
    expect(reads).toBeLessThanOrEqual(3);
    reads = 0;
    forgetListings();
    await resolvePath("documents/lastshot/clips", ctx({ listDir: async (p) => (reads++, ls(p)) }));
    await resolvePath("documents/lastshot/clip", ctx({ listDir: async (p) => (reads++, ls(p)) }));
    expect(reads).toBeLessThanOrEqual(3); // the second keystroke reads from the cache
  });
  it("shell: names and quotes", async () => {
    expect((await resolvePath("shell:downloads", ctx())).folders[0].path).toBe(`${U}\\Downloads`);
    expect((await resolvePath('"documents\\lastshot"', ctx())).folders[0].path).toBe(`${U}\\Documents\\Lastshot`);
  });
});
