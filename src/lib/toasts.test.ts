import { describe, expect, it, vi } from "vitest";
import { batchEdits, editGroup, capToasts, mergeToast, MAX_TOASTS, toastMs, toastRoom, toastWords, visibleToasts } from "./toasts";

const t = (id: number, tone = "ok", action?: boolean) => ({ id, tone, action: action ? { label: "Undo" } : undefined });

describe("toast stack", () => {
  it("draws four and queues the rest, nothing dropped yet", () => {
    const list = capToasts([1, 2, 3, 4, 5, 6].map((i) => t(i)));
    expect(list.length).toBe(6);
    expect(visibleToasts(list)).toEqual({ shown: list.slice(0, MAX_TOASTS), waiting: 2 });
  });
  it("only plain ones go, oldest first, when too many wait", () => {
    const out = capToasts([t(1, "ok", true), ...[2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((i) => t(i))]);
    expect(out.map((x) => x.id)).toEqual([1, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });
  it("six quick Undo toasts all stay, even 14", () => {
    expect(capToasts([...Array(14).keys()].map((i) => t(i, "ok", true))).length).toBe(14);
  });
  it("a new toast is never the one dropped (T-01)", () => {
    const base = [...Array(10).keys()].map((i) => t(i, "ok", true));
    expect(capToasts([...base, t(99, "err")]).map((x) => x.id)).toContain(99);
    expect(capToasts([...base, t(99)]).map((x) => x.id)).toContain(99);
  });
  it("drops plain errors only after plain others", () => {
    const out = capToasts([t(1, "err"), ...[2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((i) => t(i))]);
    expect(out.map((x) => x.id)).toEqual([1, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });
  it("the same toast again collapses to a count, a button toast never does", () => {
    const a = { id: 1, tone: "ok", title: "Copied" };
    const l = mergeToast(mergeToast([a], { ...a, id: 2 }), { ...a, id: 3 });
    expect(l).toEqual([{ ...a, count: 3 }]);
    const u = { id: 4, tone: "ok", title: "Moved", action: { label: "Undo" } };
    expect(mergeToast([u], { ...u, id: 5 }).length).toBe(2);
    expect(mergeToast([a], { ...a, id: 6, tone: "err" }).length).toBe(2);
  });
});

describe("toast text and time", () => {
  it("strips Error: and keeps plain sentences", () => {
    expect(toastWords({ tone: "err", title: "Error: Error: nope" }).title).toBe("nope");
    const w = toastWords({ tone: "err", title: "Could not rename", body: "That name is taken." });
    expect(w.body).toBe("That name is taken.");
    expect(w.details).toBeUndefined();
  });
  it("a raw error body becomes the app's sentence, the raw text its details", () => {
    const w = toastWords({ tone: "err", title: "Could not delete Ace.mp4", body: "Error: The process cannot access the file because it is being used by another process. (os error 32)" });
    expect(w.title).toBe("Could not delete Ace.mp4");
    expect(w.body).toMatch(/^Another app is using the file/);
    expect(w.details).toMatch(/os error 32/);
    expect(w.fixes[0]).toBe("retry");
  });
  it("a Rust tag line is read, and a cancel is information", () => {
    const w = toastWords({ tone: "err", title: "Could not copy", body: "The drive is full. Free up space, or save to another drive.\n[disk-full] code 0x70" });
    expect(w.body).toBe("The drive is full. Free up space, or save to another drive.");
    expect(w.details).toBe("code 0x70");
    expect(w.fixes[0]).toBe("free-space");
    expect(toastWords({ tone: "err", title: "Could not move", body: "Cancelled.\n[cancelled]" }).tone).toBe("info");
  });
  it("errors stay 10 s", () => {
    expect(toastMs({ tone: "err" })).toBe(10000);
    // An error with its fix stays until it is closed.
    expect(toastMs({ tone: "err", action: {} })).toBeNull();
    expect(toastMs({ tone: "ok", action: {} })).toBe(7000);
    expect(toastMs({ tone: "ok" })).toBe(4200);
  });
});

describe("list removal toasts batch (F62)", () => {
  const rm = (id: number, name: string) => {
    const ran: string[] = [];
    return { id, tone: "info", title: `Removed ${name}`, body: "The file stays on disk.", action: { label: "Undo", run: () => void ran.push(name) }, ran };
  };
  it("17 deletes are one toast that counts them", () => {
    let list: ReturnType<typeof rm>[] = [];
    for (let i = 1; i <= 17; i++) list = batchEdits(list, rm(i, `f${i}.mp4`)) as typeof list;
    expect(list).toHaveLength(1);
    expect(list[0].title).toBe("Removed 17 files");
    expect(visibleToasts(list).waiting).toBe(0);
  });
  it("a many-file removal adds its count; other toasts and other buttons are left alone", () => {
    const other = { id: 1, tone: "ok", title: "Copied", action: undefined as undefined | { label: string; run: () => void } };
    let list: { title: string }[] = batchEdits([other as never], rm(2, "a.mp4") as never);
    list = batchEdits(list as never[], { ...rm(3, "x"), title: "Removed 4 files" } as never);
    expect(list).toHaveLength(2);
    expect(list[1].title).toBe("Removed 5 files");
    expect(editGroup({ title: "Removed a.mp4" })).toBeNull();
    expect(editGroup({ title: "Cleared 4 items; the one on show stays", action: { label: "Undo" } })).toBeNull();
  });
  it("Undo takes every step back, newest first", () => {
    vi.useFakeTimers();
    const a = rm(1, "a");
    const b = rm(2, "b");
    const list = batchEdits(batchEdits([], a), b);
    list[0].action!.run();
    vi.advanceTimersByTime(500);
    vi.useRealTimers();
    expect(a.ran).toEqual(["a"]);
    expect(b.ran).toEqual(["b"]);
  });
});

describe("toasts beside an error card", () => {
  it("fewer toasts show when the room is small, the rest wait", () => {
    const list = [1, 2, 3, 4, 5];
    expect(visibleToasts(list, 2)).toEqual({ shown: [1, 2], waiting: 3 });
    expect(visibleToasts(list, 0).shown).toEqual([1]);
    expect(visibleToasts(list, 99).shown.length).toBe(MAX_TOASTS);
  });
  it("toastRoom counts whole toasts and always keeps one", () => {
    expect(toastRoom(300, 94)).toBe(2);
    expect(toastRoom(10, 94)).toBe(1);
    expect(toastRoom(2000, 94)).toBe(MAX_TOASTS);
  });
});
