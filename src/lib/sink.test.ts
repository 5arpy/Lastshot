import { beforeEach, describe, expect, it, vi } from "vitest";

// A tiny stand-in for the page: a media element with play, volume and setSinkId, an audio context, a store.
class FakeMedia {
  sinkId = "";
  _v = 1;
  plays = 0;
  calls: string[] = [];
  get volume() {
    return this._v;
  }
  set volume(v: number) {
    this._v = v;
  }
  play() {
    this.plays++;
    this.calls.push("play");
    return Promise.resolve();
  }
  setSinkId(id: string) {
    this.calls.push("sink:" + id);
    this.sinkId = id;
    return Promise.resolve();
  }
}
class FakeCtx {
  sinkId: string | { type: string } = "";
  state = "running";
  constructor(public opts?: unknown) {}
  setSinkId(id: string) {
    this.sinkId = id;
    return Promise.resolve();
  }
}
const store = new Map<string, string>();
const listeners: Record<string, ((e: unknown) => void)[]> = {};
let devices: { kind: string; deviceId: string; label: string }[] = [];
vi.stubGlobal("HTMLMediaElement", FakeMedia);
vi.stubGlobal("window", { AudioContext: FakeCtx, addEventListener: (t: string, f: (e: unknown) => void) => (listeners[t] ??= []).push(f) });
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) });
vi.stubGlobal("navigator", { mediaDevices: { enumerateDevices: async () => devices, addEventListener: () => undefined } });

const sink = await import("./sink");
const { matchOutput, resolveSink, parseSink, bareName, windowKind } = sink;

const A = { id: "a1", name: "Speakers (Realtek Audio)" };
const B = { id: "b1", name: "Headphones (Arctis)" };

describe("which output a pick means", () => {
  it("follows Windows when nothing is picked", () => {
    expect(resolveSink({ out: "default", wins: {} }, "main", [A, B])).toMatchObject({ id: "", gone: false });
  });
  it("finds a device by id, by name, and by name after a driver rename", () => {
    expect(matchOutput({ id: "a1", name: "old name" }, [A, B])).toEqual(A);
    expect(matchOutput({ id: "zz", name: B.name }, [A, B])).toEqual(B);
    expect(matchOutput({ id: "zz", name: "Speakers (Realtek High Definition Audio)" }, [A, B])).toEqual(A);
    expect(matchOutput({ id: "zz", name: "Monitor (NVIDIA)" }, [A, B])).toBeNull();
    expect(bareName("Default - Speakers (Realtek Audio)")).toBe("speakers");
  });
  it("never answers with the engine's default and communications entries", () => {
    expect(matchOutput({ id: "default", name: "Default" }, [{ id: "default", name: "Default - X" }])).toBeNull();
  });
  it("is gone, and plays on the default, when the device is missing; back when it returns", () => {
    const st = { out: B, wins: {} };
    expect(resolveSink(st, "main", [A])).toMatchObject({ id: "", gone: true });
    expect(resolveSink(st, "main", [A, B])).toMatchObject({ id: "b1", gone: false });
  });
  it("lets a window's own pick win over Lastshot's, and 'same' follow it", () => {
    const st = { out: A, wins: { popout: { out: B as never, vol: 1 }, other: { out: "default" as const, vol: 1 } } };
    expect(resolveSink(st, "main", [A, B]).id).toBe("a1");
    expect(resolveSink(st, "popout", [A, B]).id).toBe("b1");
    expect(resolveSink(st, "other", [A, B]).id).toBe("");
  });
  it("reads broken saved state as the default", () => {
    expect(parseSink("{nope")).toEqual({ out: "default", wins: {} });
    expect(parseSink(JSON.stringify({ out: 5, wins: { main: { out: "x", vol: 9 } } }))).toEqual({ out: "default", wins: { main: { out: "same", vol: 1 } } });
  });
  it("names the window kinds", () => {
    expect(windowKind(null)).toBe("main");
    expect(windowKind("main")).toBe("main");
    expect(windowKind("w2")).toBe("other");
    expect(windowKind("frame-ab")).toBe("popout");
    expect(windowKind("live")).toBe("hub");
  });
});

describe("applied to what plays", () => {
  beforeEach(() => {
    devices = [
      { kind: "audiooutput", deviceId: "default", label: "Default - Speakers" },
      { kind: "audiooutput", deviceId: "a1", label: A.name },
      { kind: "audiooutput", deviceId: "b1", label: B.name },
    ];
    store.clear();
  });

  it("an element made later gets the output before it plays, and the play position is not touched", async () => {
    sink.installSink();
    await sink.refreshOutputs();
    sink.setLastshotOutput(B);
    const late = new FakeMedia();
    await late.play();
    expect(late.calls).toEqual(["sink:b1", "play"]);
    expect(sink.currentTarget().id).toBe("b1");
  });
  it("changing the output moves an element that is playing, and the default puts it back", async () => {
    const el = new FakeMedia();
    await el.play();
    sink.setLastshotOutput(A);
    await Promise.resolve();
    expect(el.sinkId).toBe("a1");
    sink.setLastshotOutput("default");
    await Promise.resolve();
    expect(el.sinkId).toBe("");
  });
  it("an audio context follows too, also one made after the choice", async () => {
    sink.setLastshotOutput(B);
    const c = new window.AudioContext() as unknown as FakeCtx;
    await Promise.resolve();
    expect(c.sinkId).toBe("b1");
  });
  it("a window's own volume scales what the page sets, and the page still reads its own value", async () => {
    const el = new FakeMedia();
    sink.setLastshotOutput("default");
    sink.setWindowVolume("main", 0.5);
    el.volume = 0.8;
    expect(el.volume).toBe(0.8);
    expect(el._v).toBeCloseTo(0.4);
    sink.setWindowVolume("main", 1);
    await el.play();
    expect(el._v).toBeCloseTo(0.8);
  });
  it("another window's change is heard through the shared store", async () => {
    const el = new FakeMedia();
    await el.play();
    store.set(sink.SINK_KEY, JSON.stringify({ out: B, wins: {} }));
    for (const f of listeners.storage ?? []) f({ key: sink.SINK_KEY });
    await Promise.resolve();
    expect(el.sinkId).toBe("b1");
  });
  it("a device that is refused falls back to the default instead of silence", async () => {
    const el = new FakeMedia();
    el.setSinkId = vi.fn().mockRejectedValueOnce(new Error("no")).mockResolvedValue(undefined);
    el.sinkId = "x";
    sink.setLastshotOutput(A);
    await el.play();
    expect(el.plays).toBe(1);
  });
});

describe("what the pickers offer", () => {
  const W = [
    { win: "{w-head}", name: "Headphones (Arctis)", isDefault: true },
    { win: "{w-spk}", name: "Speakers (Realtek Audio)", isDefault: false },
  ];
  it("Lastshot: Windows default with its device name, then every output, the current one checked", () => {
    const l = sink.sinkChoices({ out: "default", wins: {} }, null, W, [A, B]);
    expect(l.map((c) => c.label)).toEqual(["Windows default (Headphones)", "Headphones (Arctis)", "Speakers (Realtek Audio)"]);
    expect(l[0].on).toBe(true);
    // Windows' ids ride along (for the save chime), the page's id is found by name.
    expect(l[2].pick).toEqual({ id: "a1", name: "Speakers (Realtek Audio)", win: "{w-spk}" });
  });
  it("a window: Same as Lastshot first, naming where Lastshot plays", () => {
    const st = { out: { id: "a1", name: "Speakers (Realtek Audio)", win: "{w-spk}" }, wins: { popout: { out: { id: "", name: "Headphones (Arctis)", win: "{w-head}" }, vol: 1 } } };
    const main = sink.sinkChoices(st, "main", W, []);
    expect(main[0]).toMatchObject({ key: "same", label: "Same as Lastshot (Speakers)", on: true });
    const pop = sink.sinkChoices(st, "popout", W, []);
    expect(pop.find((c) => c.on)?.label).toBe("Headphones (Arctis)");
  });
  it("an unplugged pick stays in the list, marked, and is never silently swapped", () => {
    const st = { out: { id: "", name: "LG TV (NVIDIA)", win: "{w-tv}" }, wins: {} };
    const l = sink.sinkChoices(st, null, W, []);
    expect(l.at(-1)).toMatchObject({ label: "LG TV (NVIDIA) (not connected)", on: true, gone: true });
    expect(l.filter((c) => c.on)).toHaveLength(1);
  });
  it("matches a device after a driver rename when Windows' id is unknown", () => {
    expect(sink.sameDevice({ id: "", name: "Speakers (Realtek High Definition Audio)" }, { name: "Speakers (Realtek Audio)" })).toBe(true);
    expect(sink.sameDevice({ id: "", name: "x", win: "{a}" }, { name: "x", win: "{b}" })).toBe(false);
  });
});

describe("one truth with the app", () => {
  beforeEach(() => sink.resetSinkForTest());
  it("takes Lastshot's output from the app (the tray, another window) without a loop", () => {
    sink.setWinOutputsForTest([{ win: "{w-spk}", name: "Speakers (Realtek Audio)", isDefault: false }]);
    sink.adoptOwn("{w-spk}", "");
    expect(sink.getSink().state.out).toEqual({ id: "", name: "Speakers (Realtek Audio)", win: "{w-spk}" });
    sink.adoptOwn("", "");
    expect(sink.getSink().state.out).toBe("default");
  });
  it("keeps a pick the app has no Windows id for when the app echoes an empty output", () => {
    sink.setLastshotOutput(A);
    sink.adoptOwn("", "");
    expect(sink.getSink().state.out).toEqual(A);
  });
});

describe("Lastshot's own output unplugged", () => {
  const W = [{ win: "{w-head}", name: "Headphones (Arctis)", isDefault: true }];
  it("is gone when Windows no longer lists it, whatever the window's own pick", () => {
    const st = { out: { id: "", name: "Speakers (Realtek Audio)", win: "{w-spk}" }, wins: { main: { out: { id: "", name: "Headphones (Arctis)", win: "{w-head}" }, vol: 1 } } };
    expect(sink.lastshotGone(st, W, [])).toBe(true);
    expect(sink.lastshotGone(st, [...W, { win: "{w-spk}", name: "Speakers (Realtek Audio)", isDefault: false }], [])).toBe(false);
    expect(sink.lastshotGone({ out: "default", wins: {} }, W, [])).toBe(false);
  });
  it("falls back to the page's list when Windows' is unknown", () => {
    expect(sink.lastshotGone({ out: A, wins: {} }, [], [B])).toBe(true);
    expect(sink.lastshotGone({ out: A, wins: {} }, [], [])).toBe(false);
  });
});
