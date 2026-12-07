import { describe, expect, it } from "vitest";
import { CANON, CLIP_ACTIONS, SURFACES, buildClipMenu, subjectOf, type ClipActionId, type ClipHandlers, type Row } from "./clipActions";

const all = Object.fromEntries(CANON.map((id) => [id, () => undefined])) as ClipHandlers;

describe("clip action registry", () => {
  it("every surface lists only registry verbs, and its menu follows the canonical order", () => {
    for (const [name, s] of Object.entries(SURFACES)) {
      for (const id of s.ids) expect(CLIP_ACTIONS[id], `${name}:${id}`).toBeDefined();
      const rows = buildClipMenu(name as never, subjectOf(["/a/clip.mp4"], { library: () => true }), all).filter((r): r is Row => r !== "-");
      const idx = rows.map((r) => CANON.indexOf(r.id as ClipActionId));
      expect(idx).toEqual([...idx].sort((a, b) => a - b));
    }
  });
  it("gives reasons instead of hiding when a pick cannot be done", () => {
    const rows = buildClipMenu("files", subjectOf(["/a/1.mp4", "/a/2.mp4"], { library: () => true }), all).filter((r): r is Row => r !== "-");
    expect(rows.find((r) => r.id === "open")?.why).toBe("Pick one item");
  });
  it("Delete says permanently when Shift is held", () => {
    const rows = buildClipMenu("files", subjectOf(["/a/1.mp4"], { shift: true }), all).filter((r): r is Row => r !== "-");
    expect(rows.find((r) => r.id === "delete")?.label).toBe("Delete permanently");
  });
});

describe("share and compare verbs", () => {
  const rowsOf = (surface: string, paths: string[]) => buildClipMenu(surface as never, subjectOf(paths, { library: () => true }), all).filter((r): r is Row => r !== "-");
  it("Compare takes exactly two clips and says why not", () => {
    expect(rowsOf("files", ["/a/1.mp4", "/a/2.mp4"]).find((r) => r.id === "compare")).toMatchObject({ off: false, label: "Compare side by side" });
    expect(rowsOf("files", ["/a/1.mp4", "/a/2.mp4", "/a/3.mp4"]).find((r) => r.id === "compare")?.why).toMatch(/two clips/);
    expect(rowsOf("viewer", ["/a/1.mp4"]).find((r) => r.id === "compare")?.label).toBe("Compare with…");
  });
  it("vertical, GIF and caption are one verb with one name on every surface that carries them", () => {
    for (const s of ["files", "viewer", "home"]) {
      const labels = rowsOf(s, ["/a/1.mp4"]).filter((r) => ["make-vertical", "make-gif", "copy-caption"].includes(r.id)).map((r) => r.label);
      expect(labels, s).toEqual(["Make vertical short", "Make a GIF…", "Copy caption"]);
    }
    // Pictures never get video verbs.
    expect(rowsOf("files", ["/a/1.png"]).some((r) => r.id === "make-gif")).toBe(false);
  });
});

describe("grouped menu", () => {
  const ids = ["open", "open-editor", "copy", "copy-discord", "star", "open-default", "pin", "make-vertical", "make-gif", "copy-caption", "tag", "save-as", "show-folder", "copy-path", "rename", "delete"] as const;
  const handlers = Object.fromEntries(ids.map((i) => [i, () => undefined])) as ClipHandlers;
  it("a long menu puts the least used verbs in side panels and keeps the common ones on top", async () => {
    const { buildClipMenuTree } = await import("./clipActions");
    const tree = buildClipMenuTree("home", subjectOf(["C:/c/a.mp4"], { library: () => true }), handlers);
    const labels = tree.map((n) => (n === "-" ? "-" : n.label));
    expect(labels.slice(0, 4)).toEqual(["Open", "Open in editor", "Copy", "Copy for Discord"]);
    expect(labels).toContain("Share");
    expect(labels).toContain("File");
    expect(labels[labels.length - 1]).toBe("Delete");
    expect(tree.length).toBeLessThan(16);
  });
  it("a short menu stays flat", async () => {
    const { buildClipMenuTree } = await import("./clipActions");
    const tree = buildClipMenuTree("saved", subjectOf(["C:/c/a.mp4"], { library: () => true }), handlers);
    expect(tree.every((n) => n === "-" || !n.sub)).toBe(true);
  });
});

describe("play as a playlist", () => {
  const h = { "play-together": () => undefined } as ClipHandlers;
  const rowsOf = (paths: string[]) => buildClipMenu("files", subjectOf(paths, { library: () => true }), h).filter((r): r is Row => r !== "-");
  it("is in the Files menu only with two or more items, and names the count", () => {
    expect(rowsOf(["/a/1.mp4"]).some((r) => r.id === "play-together")).toBe(false);
    expect(rowsOf(["/a/1.mp4", "/a/2.mp4"]).find((r) => r.id === "play-together")?.label).toBe("Play 2 as a playlist");
  });
});
