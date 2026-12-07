// The stub's live parts (live clip add/remove, mixed folder, clipboard files, viewer_write_text).
import { beforeAll, describe, expect, it } from "vitest";

type Api = Record<string, (...a: unknown[]) => unknown>;
type Core = typeof import("./core");
let core: Core;
let stub: Api;
const H = "C:\\Users\\You";
const files = async (dir: string) => (await core.invoke("fs_list_dir", { path: dir })) as { name: string; path: string }[];

beforeAll(async () => {
  const store = new Map<string, string>();
  const g = globalThis as unknown as Record<string, unknown>;
  g.sessionStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  g.window = g;
  
  core = await import("./core");
  await import("./library");
  await import("./disk");
  await import("./live");
  stub = g.__stub as Api;
});

describe("stub live helpers", () => {
  it("addClip and removeClip change the listing and emit a library delta", async () => {
    const got: { added: unknown[]; removed: string[]; dirs: string[]; seq: number }[] = [];
    await core.listen("lastshot://library-delta", (e) => void got.push(e.payload as never));
    const p = stub.addClip({ folder: "cs2", name: "Live add.mp4" }) as string;
    const dir = p.replace(/\\[^\\]+$/, "");
    expect((await files(dir)).map((e) => e.name)).toContain("Live add.mp4");
    expect(((await core.invoke("get_library")) as { clips: { path: string }[] }).clips.some((c) => c.path === p)).toBe(true);
    stub.removeClip(p.replace(/\\/g, "/"));
    expect((await files(dir)).map((e) => e.name)).not.toContain("Live add.mp4");
    expect(got.length).toBe(2);
    expect(got[0].added.length).toBe(1);
    expect(got[0].dirs).toEqual([dir]);
    expect(got[1].removed).toEqual([p]);
    expect(got[1].seq).toBeGreaterThan(got[0].seq);
  });
  it("a picture goes to the folder listing and sets the shots flag", async () => {
    let shots = false;
    await core.listen("lastshot://library-delta", (e) => void (shots ||= (e.payload as { shots: boolean }).shots));
    const p = stub.addClip({ folder: H + "\\Pictures", name: "New.png" }) as string;
    expect((await files(H + "\\Pictures")).some((e) => e.path === p)).toBe(true);
    expect(shots).toBe(true);
  });
  it("the mixed folder interleaves videos and pictures", async () => {
    const l = await files(H + "\\Videos\\Lastshot\\Mixed");
    expect(l.map((e) => (/\.mp4$/.test(e.name) ? "v" : "i")).join("")).toBe("vivivivi");
  });
  it("clipboard files are settable and filled by the copy commands", async () => {
    expect(await core.invoke("fs_clipboard_files")).toEqual({ paths: [], cut: false });
    stub.setClipboardFiles(["C:\\a.mp4"], true);
    expect(await core.invoke("fs_clipboard_files")).toEqual({ paths: ["C:\\a.mp4"], cut: true });
    await core.invoke("fs_set_clipboard", { paths: ["C:\\b.png"], cut: false });
    expect(await core.invoke("fs_clipboard_files")).toEqual({ paths: ["C:\\b.png"], cut: false });
    await core.invoke("copy_clips_to_clipboard", { paths: ["C:\\c.mp4"] });
    expect(((await core.invoke("fs_clipboard_files")) as { paths: string[] }).paths).toEqual(["C:\\c.mp4"]);
  });
  it("viewer_write_text stores the text and a read returns it", async () => {
    const p = H + "\\Videos\\list.m3u8";
    await core.invoke("viewer_write_text", { path: p, text: "#EXTM3U\na.mp4" });
    expect(await core.invoke("viewer_read_text", { path: p })).toBe("#EXTM3U\na.mp4");
    expect(stub.writtenText(p)).toBe("#EXTM3U\na.mp4");
    expect((await files(H + "\\Videos")).some((e) => e.path === p)).toBe(true);
    await expect(core.invoke("viewer_write_text", { path: "C:\\x.exe", text: "" })).rejects.toThrow();
  });
});
