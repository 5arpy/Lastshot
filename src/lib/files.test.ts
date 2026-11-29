import { afterEach, describe, expect, it, vi } from "vitest";
import { dropFailText, dropMode, fileKind, itemsFromAnswer, muteIpcNoise, readDrop, splitExt } from "./files";

describe("files", () => {
  it("drops follow File Explorer's rules", () => {
    const none = { ctrlKey: false, shiftKey: false };
    expect(dropMode("C:\\a\\x.mp4", "C:\\b", none)).toBe("move");
    expect(dropMode("D:\\a\\x.mp4", "C:\\b", none)).toBe("copy");
    expect(dropMode("C:\\a\\x.mp4", "C:\\b", { ctrlKey: true, shiftKey: false })).toBe("copy");
    expect(dropMode("D:\\a\\x.mp4", "C:\\b", { ctrlKey: false, shiftKey: true })).toBe("move");
    expect(dropMode("\\\\nas\\share\\x.mp4", "\\\\nas\\share\\y", none)).toBe("move");
    expect(dropMode("\\\\nas\\share\\x.mp4", "\\\\other\\share", none)).toBe("copy");
  });

  it("names and kinds", () => {
    expect(splitExt("clip.final.mp4")).toEqual(["clip.final", ".mp4"]);
    expect(splitExt(".gitignore")).toEqual([".gitignore", ""]);
    expect(splitExt("folder.v2", true)).toEqual(["folder.v2", ""]);
    expect(fileKind("a.PNG")).toBe("picture");
    expect(fileKind("a.mkv")).toBe("video");
    expect(fileKind("a.bin")).toBe("other");
  });

  it("hides only Tauri's JSON line after a drop message", () => {
    const seen: unknown[][] = [];
    const con = { error: (...a: unknown[]) => void seen.push(a) };
    muteIpcNoise(Date.now(), con);
    con.error("JSON error: expected value at line 1 column 1");
    con.error("Real problem");
    con.error("JSON error: x", 2);
    expect(seen).toEqual([["Real problem"], ["JSON error: x", 2]]);
  });
});

describe("reading the paths of a drop", () => {
  // Node has no window: a stand-in with the timers and the two bridges.
  const win: Record<string, unknown> = {
    setTimeout: (f: () => void, ms: number) => globalThis.setTimeout(f, ms),
    clearTimeout: (n: number) => globalThis.clearTimeout(n),
  };
  vi.stubGlobal("window", win);
  afterEach(() => {
    vi.useRealTimers();
    delete win.chrome;
    delete win.__TAURI__;
  });
  const dt = { files: [{ name: "a.mp4" }] } as unknown as DataTransfer;
  function fakeShell() {
    let cb: ((e: { payload: unknown }) => void) | undefined;
    const sent: string[] = [];
    win.chrome = { webview: { postMessageWithAdditionalObjects: (m: string) => void sent.push(m) } };
    win.__TAURI__ = { event: { listen: async (_n: string, f: typeof cb) => ((cb = f), () => undefined) } };
    return { sent, answer: (payload: unknown) => cb?.({ payload }) };
  }

  it("answers with the shell's items", async () => {
    const s = fakeShell();
    const p = readDrop(dt);
    await Promise.resolve();
    await Promise.resolve();
    const id = s.sent[0].replace("lastshot-drop:", "");
    s.answer({ id, items: [{ path: "C:\v\a.mp4", dir: false }] });
    expect(await p).toEqual({ items: [{ path: "C:\v\a.mp4", dir: false }] });
  });

  it("asks the second bridge when the first is silent (a window made again after a close)", async () => {
    vi.useFakeTimers();
    const s = fakeShell();
    const p = readDrop(dt);
    await vi.advanceTimersByTimeAsync(10);
    expect(s.sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1300);
    expect(s.sent).toHaveLength(2);
    const id = JSON.parse(s.sent[1]).lastshotDrop;
    s.answer({ id, paths: ["C:\v\a.mp4", "C:\v\folder"] });
    expect((await p).items).toEqual([
      { path: "C:\v\a.mp4", dir: false },
      { path: "C:\v\folder", dir: true },
    ]);
  });

  it("says what failed instead of one vague line", async () => {
    vi.useFakeTimers();
    expect((await readDrop(null)).why).toBe("no-files");
    expect((await readDrop(dt)).why).toBe("no-bridge");
    fakeShell();
    const p = readDrop(dt);
    await vi.advanceTimersByTimeAsync(3100);
    expect((await p).why).toBe("no-answer");
    expect(dropFailText("no-answer")).toMatch(/did not answer/);
    expect(dropFailText("empty-answer")).toMatch(/not files on disk/);
    expect(itemsFromAnswer({ paths: ["x.png"] }, () => false)).toEqual([{ path: "x.png", dir: false }]);
  });
});
