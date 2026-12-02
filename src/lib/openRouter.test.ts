import { describe, expect, it, vi } from "vitest";
import { openPath, planOpen, type OpenHost } from "./openRouter";
import { fileRoute, externalNoteId, externalNotePath, isExternalNoteId, notesSubOf } from "./fileKinds";
import { pageOf, pageTitle } from "./pages";

const host = () => ({ viewer: vi.fn(), page: vi.fn(), editor: vi.fn(), windows: vi.fn() }) satisfies OpenHost;

describe("the route table", () => {
  const table: [string, string][] = [
    ["D:\\Docs\\readme.md", "notes"],
    ["D:\\Docs\\README.MARKDOWN", "notes"],
    ["D:\\Docs\\a.txt", "text"],
    ["D:\\Docs\\a.log", "text"],
    ["D:\\Docs\\a.json", "text"],
    ["D:\\Docs\\a.csv", "text"],
    ["D:\\Docs\\a.ini", "text"],
    ["D:\\Docs\\a.cfg", "text"],
    ["D:\\Docs\\a.xml", "text"],
    ["D:\\Docs\\a.yaml", "text"],
    ["D:\\Docs\\a.yml", "text"],
    ["D:\\Docs\\a.toml", "text"],
    ["D:\\Docs\\a.srt", "text"],
    ["D:\\Docs\\a.ass", "text"],
    ["D:\\Docs\\a.vtt", "text"],
    ["D:\\Docs\\a.rs", "text"],
    ["D:\\Docs\\a.py", "text"],
    ["D:\\Docs\\a.ps1", "text"],
    ["D:\\Docs\\a.pdf", "pdf"],
    ["D:\\Docs\\a.mp4", "viewer"],
    ["D:\\Docs\\a.mp3", "viewer"],
    ["D:\\Docs\\a.png", "viewer"],
    ["D:\\Docs\\a.lsproj", "editor"],
    ["D:\\Docs\\a.zip", "windows"],
    ["D:\\Docs\\a.exe", "windows"],
    ["D:\\Docs\\a.docx", "windows"],
    // .ts is a video here, not TypeScript
    ["D:\\Docs\\a.ts", "windows"],
    ["D:\\Docs\\noext", "windows"],
  ];
  it.each(table)("%s -> %s", (path, route) => {
    expect(fileRoute(path)).toBe(route);
    expect(planOpen(path).route).toBe(route);
  });

  it("a folder opens in Files whatever its name", () => {
    expect(planOpen("D:\\Notes.md", { dir: true }).route).toBe("folder");
  });

  it("Windows apps setting sends documents and pictures out but keeps recordings, webm and projects", () => {
    const o = { openIn: "app" as const };
    expect(planOpen("D:\\a.md", o).route).toBe("windows");
    expect(planOpen("D:\\a.txt", o).route).toBe("windows");
    expect(planOpen("D:\\a.pdf", o).route).toBe("windows");
    expect(planOpen("D:\\a.png", o).route).toBe("windows");
    expect(planOpen("D:\\a.mp3", o).route).toBe("windows");
    expect(planOpen("D:\\a.mp4", o).route).toBe("viewer");
    expect(planOpen("D:\\a.webm", o).route).toBe("viewer");
    expect(planOpen("D:\\a.lsproj", o).route).toBe("editor");
    expect(planOpen("D:\\folder", { ...o, dir: true }).route).toBe("folder");
  });
});

describe("openPath calls the right opener", () => {
  it("markdown, text and pdf are pages in Lastshot (same tab or new tab)", () => {
    for (const p of ["D:\\a.md", "D:\\a.txt", "D:\\a.pdf"]) {
      const h = host();
      openPath(p, h, { newTab: true });
      expect(h.page).toHaveBeenCalledWith(p, { newTab: true });
      expect(h.windows).not.toHaveBeenCalled();
      expect(h.viewer).not.toHaveBeenCalled();
    }
  });
  it("media goes to the viewer, a project to the editor, the rest to Windows", () => {
    const h = host();
    expect(openPath("D:\\a.mp4", h)).toBe("viewer");
    expect(h.viewer).toHaveBeenCalledWith("D:\\a.mp4", { newTab: false });
    expect(openPath("D:\\a.lsproj", h)).toBe("editor");
    expect(h.editor).toHaveBeenCalledWith("D:\\a.lsproj");
    expect(openPath("D:\\a.zip", h)).toBe("windows");
    expect(h.windows).toHaveBeenCalledWith("D:\\a.zip");
  });
  it("a folder is a page", () => {
    const h = host();
    expect(openPath("D:\\Clips", h, { dir: true })).toBe("folder");
    expect(h.page).toHaveBeenCalledWith("D:\\Clips", { newTab: false });
  });
});

describe("addresses of documents", () => {
  it("a Markdown path is a note page with the file as its id", () => {
    const path = "D:\\Docs\\My notes\\readme.md";
    const p = pageOf(path);
    expect(p.kind).toBe("notes");
    expect(p.sub).toBe(notesSubOf(path));
    expect(pageTitle(path)).toBe("readme");
    expect(externalNoteId(path)).toBe("D:/Docs/My notes/readme.md");
    expect(isExternalNoteId(externalNoteId(path))).toBe(true);
    expect(externalNotePath("D:/Docs/My notes/readme.md")).toBe(path);
    expect(isExternalNoteId("Games/Valorant/Crosshair")).toBe(false);
    expect(isExternalNoteId("Vault note.md")).toBe(false);
  });
  it("text and pdf have their own pages and names", () => {
    expect(pageOf("C:\\x\\a.log").kind).toBe("text");
    expect(pageTitle("C:\\x\\a.log")).toBe("a.log");
    expect(pageOf("C:\\x\\a.pdf").kind).toBe("pdf");
    expect(pageOf("C:\\x\\a.mp4").kind).toBe("viewer");
    expect(pageOf("C:\\x\\folder").kind).toBe("explorer");
    expect(pageOf("C:\\x\\a.lsproj").kind).toBe("editor");
  });
});
