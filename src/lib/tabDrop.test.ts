import { describe, expect, it } from "vitest";
import { dropSlot, planDrop, rejectedMessage, whyNot } from "./tabDrop";
import { pageIcon, pageTitle } from "./pages";

const f = (path: string, dir = false) => ({ path, dir });

describe("planDrop", () => {
  it("sorts videos, songs, pictures, folders and projects", () => {
    const p = planDrop([f("C:\\v\\a.mp4"), f("C:\\v\\b.PNG"), f("C:\\v\\c.flac"), f("C:\\v\\dir", true), f("C:\\p\\x.lsproj")]);
    expect(p.media).toEqual(["C:\\v\\a.mp4", "C:\\v\\b.PNG", "C:\\v\\c.flac"]);
    expect(p.folders).toEqual(["C:\\v\\dir"]);
    expect(p.projects).toEqual(["C:\\p\\x.lsproj"]);
    expect(p.rejected).toEqual([]);
  });
  it("names what it cannot open and why", () => {
    const p = planDrop([f("C:\\a\\report.docx"), f("C:\\a\\old.avi"), f("C:\\a\\pack.zip"), f("C:\\a\\mystery"), f("C:\\a\\scan.tif")]);
    expect(p.media).toEqual([]);
    expect(p.rejected.map((r) => r.name)).toEqual(["report.docx", "old.avi", "pack.zip", "mystery", "scan.tif"]);
    expect(p.rejected[0].why).toMatch(/document/);
    expect(p.rejected[1].why).toMatch(/AVI videos can't be played/);
    expect(p.rejected[4].why).toMatch(/TIF pictures/);
  });
  it("Markdown, text and PDF files are tabs of their own, not rejected", () => {
    const p = planDrop([f("C:\\a\\notes.md"), f("C:\\a\\run.log"), f("C:\\a\\report.pdf"), f("C:\\a\\x.mp4")]);
    expect(p.docs).toEqual(["C:\\a\\notes.md", "C:\\a\\run.log", "C:\\a\\report.pdf"]);
    expect(p.media).toEqual(["C:\\a\\x.mp4"]);
    expect(p.rejected).toEqual([]);
  });
  it("drops duplicates (same file twice, other case) and keeps the order", () => {
    const p = planDrop([f("C:\\a\\x.mp4"), f("c:\\A\\X.MP4"), f("C:\\a\\y.mp4")]);
    expect(p.media).toEqual(["C:\\a\\x.mp4", "C:\\a\\y.mp4"]);
  });
  it("whyNot never says nothing", () => {
    for (const n of ["a.exe", "b", "c.mkv", "d.wma", "e.7z", "f.docx"]) expect(whyNot(n).length).toBeGreaterThan(10);
  });
});

describe("rejectedMessage", () => {
  it("is quiet when everything opens", () => expect(rejectedMessage([], 3)).toBeNull());
  it("a single dropped file gets its own title", () => {
    const m = rejectedMessage(planDrop([f("C:\\a\\report.docx")]).rejected, 1);
    expect(m?.title).toBe("Can't open report.docx");
  });
  it("counts a mixed drop", () => {
    const m = rejectedMessage(planDrop([f("C:\\a\\x.mp4"), f("C:\\a\\b.docx")]).rejected, 2);
    expect(m?.title).toBe("Can't open 1 of the 2 files");
    expect(m?.body).toMatch(/b\.docx/);
  });
});

describe("dropSlot", () => {
  const rects: [number, number][] = [[0, 100], [100, 200], [200, 300]];
  it("goes by the tab halves", () => {
    expect(dropSlot(10, rects)).toBe(0);
    expect(dropSlot(60, rects)).toBe(1);
    expect(dropSlot(160, rects)).toBe(2);
    expect(dropSlot(290, rects)).toBe(3);
    expect(dropSlot(900, rects)).toBe(3);
  });
  it("never lands among the pinned tabs", () => {
    expect(dropSlot(10, rects, 2)).toBe(2);
  });
});

describe("tab names and icons", () => {
  it("a Files tab is named after its folder, not the whole path", () => {
    expect(pageTitle("C:\\Users\\someone\\Documents")).toBe("Documents");
    expect(pageTitle("C:\\Users\\someone\\Documents\\")).toBe("Documents");
    expect(pageTitle("D:\\")).toBe("Drive D:");
  });
  it("folders, pictures, songs and videos each get their own icon", () => {
    const icons = new Set([pageIcon("C:\\x\\Folder"), pageIcon("C:\\x\\a.png"), pageIcon("C:\\x\\a.mp3"), pageIcon("C:\\x\\a.mp4"), pageIcon("lastshot://clips")]);
    expect(icons.size).toBe(5);
  });
});

describe("playlist order of a drop", () => {
  it("runs in name order even when Explorer hands the dragged file first", () => {
    const plan = planDrop([{ path: "C:\v\clip2.mp4" }, { path: "C:\v\clip10.mp4" }, { path: "C:\v\clip1.mp4" }] as never);
    expect(plan.media).toEqual(["C:\v\clip1.mp4", "C:\v\clip2.mp4", "C:\v\clip10.mp4"]);
  });
});
