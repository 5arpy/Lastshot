import { beforeEach, describe, expect, it, vi } from "vitest";

const recycle = vi.fn();
const ask = vi.fn();
vi.mock("../lib/bridge", () => ({
  isTauri: () => true,
  assetUrl: (p: string) => p,
  lastshot: { projectRecycle: (f: string) => recycle(f), deleteItemsPermanently: vi.fn(async () => undefined) },
}));
vi.mock("../lib/safeDelete", async (orig) => ({ ...(await orig<typeof import("../lib/safeDelete")>()), askDeleteForGood: (p: string[]) => ask(p) }));

const mem: Record<string, string> = {};
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (k: string) => mem[k] ?? null,
  setItem: (k: string, v: string) => void (mem[k] = v),
  removeItem: (k: string) => void delete mem[k],
} as Storage;

describe("deleting a project", () => {
  beforeEach(() => {
    for (const k of Object.keys(mem)) delete mem[k];
    recycle.mockReset();
    ask.mockReset();
  });
  it("reports gone once the file went to the Recycle Bin", async () => {
    const { recycleProjectFile } = await import("./store");
    mem["lastshot.editor.files"] = JSON.stringify({ p1: "D:/proj/a.lsproj" });
    recycle.mockResolvedValue(undefined);
    expect(await recycleProjectFile("p1")).toBe(true);
    expect(JSON.parse(mem["lastshot.editor.files"])).toEqual({});
  });
  it("keeps the project (false) when the user declines a permanent delete on a drive with no Recycle Bin", async () => {
    const { recycleProjectFile } = await import("./store");
    mem["lastshot.editor.files"] = JSON.stringify({ p2: "D:/proj/a.lsproj" });
    recycle.mockRejectedValue(new Error(["no-recycle-bin", "D:/proj/a.lsproj"].join("\n")));
    ask.mockResolvedValue(false);
    expect(await recycleProjectFile("p2")).toBe(false);
    expect(JSON.parse(mem["lastshot.editor.files"])).toEqual({ p2: "D:/proj/a.lsproj" });
  });
});
