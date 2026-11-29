import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: { recycle: string[][]; perm: string[][] } = { recycle: [], perm: [] };
let noBin: string[] = [];
let lateNoBin: string[] = [];
vi.mock("./bridge", () => ({
  lastshot: {
    withoutRecycleBin: async (paths: string[]) => paths.filter((p) => noBin.includes(p)),
    recycleItems: async (paths: string[]) => {
      calls.recycle.push(paths);
      const late = paths.filter((p) => lateNoBin.includes(p));
      if (late.length) throw new Error(`no-recycle-bin\n${late.join("\n")}`);
      return paths.length;
    },
    deleteItemsPermanently: async (paths: string[]) => {
      calls.perm.push(paths);
      return { deleted: paths.length, failed: [] };
    },
  },
}));

import { askDeleteForGood, deleteAsk, describeRecycle, noBinPaths, recycleSafely } from "./safeDelete";

beforeEach(() => {
  calls.recycle = [];
  calls.perm = [];
  noBin = [];
  lateNoBin = [];
});

describe("one safe delete path", () => {
  it("sends items with a Recycle Bin there and never asks", async () => {
    const ask = vi.fn(async () => true);
    const r = await recycleSafely(["C:\\a.mp4", "C:\\b.mp4"], ask);
    expect(r.recycled).toEqual(["C:\\a.mp4", "C:\\b.mp4"]);
    expect(ask).not.toHaveBeenCalled();
    expect(calls.perm).toEqual([]);
  });

  it("asks before deleting for good on a drive without a bin, and a No keeps the file", async () => {
    noBin = ["E:\\usb.mp4"];
    const r = await recycleSafely(["C:\\a.mp4", "E:\\usb.mp4"], async () => false);
    expect(calls.recycle).toEqual([["C:\\a.mp4"]]);
    expect(calls.perm).toEqual([]);
    expect(r.kept).toEqual(["E:\\usb.mp4"]);
    expect(describeRecycle(r).body).toMatch(/1 item kept/);
  });

  it("a Yes deletes only the no-bin items for good", async () => {
    noBin = ["\\\\nas\\share\\x.mp4"];
    const r = await recycleSafely(["\\\\nas\\share\\x.mp4"], async () => true);
    expect(calls.recycle).toEqual([]);
    expect(calls.perm).toEqual([["\\\\nas\\share\\x.mp4"]]);
    expect(r.deleted).toEqual(["\\\\nas\\share\\x.mp4"]);
    expect(describeRecycle(r).title).toMatch(/permanently/);
  });

  it("the backend's own refusal also turns into the question", async () => {
    lateNoBin = ["D:\\bin-off.mp4"];
    const ask = vi.fn(async () => false);
    const r = await recycleSafely(["C:\\a.mp4", "D:\\bin-off.mp4"], ask);
    expect(ask).toHaveBeenCalledWith(["D:\\bin-off.mp4"]);
    expect(r.recycled).toEqual(["C:\\a.mp4"]);
    expect(r.kept).toEqual(["D:\\bin-off.mp4"]);
  });

  it("reads the marker error and the popup store answers once", async () => {
    expect(noBinPaths("Error: no-recycle-bin\nE:\\a\nE:\\b")).toEqual(["E:\\a", "E:\\b"]);
    expect(noBinPaths("access denied")).toEqual([]);
    const p = askDeleteForGood(["E:\\a"]);
    expect(deleteAsk.get()?.paths).toEqual(["E:\\a"]);
    deleteAsk.answer(true);
    await expect(p).resolves.toBe(true);
    expect(deleteAsk.get()).toBeNull();
  });
});
