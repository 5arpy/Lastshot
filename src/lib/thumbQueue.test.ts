import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: Array<{ path: string; at: number; done: (t: string | null) => void }> = [];
vi.mock("./bridge", () => ({
  lastshot: {
    getClipThumbnail: (path: string, at: number) => new Promise<string | null>((done) => calls.push({ path, at, done })),
  },
}));

import { MAX_PARALLEL, _resetThumbQueue, _thumbQueueState, thumbFor } from "./thumbQueue";
import { getCachedThumbnail } from "./thumbCache";

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("the shared thumbnail queue", () => {
  beforeEach(() => {
    calls.length = 0;
    _resetThumbQueue();
  });

  it("runs at most MAX_PARALLEL decodes and starts the rest in order", async () => {
    const ps = ["a", "b", "c", "d"].map((p) => thumbFor(`q/${p}`));
    expect(calls.map((c) => c.path)).toEqual(["q/a", "q/b"]);
    expect(MAX_PARALLEL).toBe(2);
    calls[0].done("A");
    await ps[0];
    await tick();
    expect(calls.map((c) => c.path)).toEqual(["q/a", "q/b", "q/c"]);
    calls[1].done("B");
    calls[2].done("C");
    await tick();
    expect(calls.map((c) => c.path)).toEqual(["q/a", "q/b", "q/c", "q/d"]);
    calls[3].done(null);
    expect(await Promise.all(ps)).toEqual(["A", "B", "C", null]);
    expect(_thumbQueueState().running).toBe(0);
  });

  it("a cached picture never enters the queue, and a second ask joins the first", async () => {
    const p1 = thumbFor("q/x");
    const p2 = thumbFor("q/x");
    expect(calls.length).toBe(1);
    calls[0].done("X");
    expect(await Promise.all([p1, p2])).toEqual(["X", "X"]);
    expect(getCachedThumbnail("q/x")).toBe("X");
    expect(await thumbFor("q/x")).toBe("X");
    expect(calls.length).toBe(1);
  });

  it("a tile that scrolls away takes its ask back before it starts", async () => {
    const hold = [thumbFor("q/1"), thumbFor("q/2")];
    const ctl = new AbortController();
    const waiting = thumbFor("q/3", { signal: ctl.signal });
    const keep = thumbFor("q/4");
    ctl.abort();
    expect(await waiting).toBeNull();
    calls[0].done("1");
    calls[1].done("2");
    await Promise.all(hold);
    await tick();
    expect(calls.map((c) => c.path)).toEqual(["q/1", "q/2", "q/4"]);
    calls[2].done("4");
    expect(await keep).toBe("4");
  });

  it("a shared ask survives one subscriber leaving, and an aborted signal asks for nothing", async () => {
    const hold = [thumbFor("r/1"), thumbFor("r/2")];
    const ctl = new AbortController();
    const a = thumbFor("r/3", { signal: ctl.signal });
    const b = thumbFor("r/3");
    ctl.abort();
    expect(await a).toBeNull();
    const dead = new AbortController();
    dead.abort();
    expect(await thumbFor("r/5", { signal: dead.signal })).toBeNull();
    calls[0].done("1");
    calls[1].done("2");
    await Promise.all(hold);
    await tick();
    expect(calls.map((c) => c.path)).toEqual(["r/1", "r/2", "r/3"]);
    calls[2].done("3");
    expect(await b).toBe("3");
  });

  it("a failed decode frees its slot", async () => {
    const ps = [thumbFor("s/1"), thumbFor("s/2"), thumbFor("s/3")];
    calls[0].done(null);
    await ps[0];
    await tick();
    expect(calls.length).toBe(3);
    calls[1].done("2");
    calls[2].done("3");
    await Promise.all(ps);
  });
});
