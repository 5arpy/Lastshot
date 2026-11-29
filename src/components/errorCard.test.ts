// The error card's buttons (EC1 round 2): the kind sets the fixes, and the
// place's own actions are never lost (LESSONS 36: the viewer once lost
// "Open its folder" this way).
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import ErrorCard, { withPath } from "./ErrorCard";
import { errorToast, pickFixes } from "../lib/errorFixes";
import { explainError } from "../lib/errors";

const noop = () => undefined;
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);
const card = (props: Parameters<typeof ErrorCard>[0]) => buttons(renderToStaticMarkup(h(ErrorCard, props)));

describe("fix buttons by kind", () => {
  it("a full drive on a save: Free up space first, then Pick another drive, and Try again is kept", () => {
    const ex = explainError("There is not enough space on the disk. (os error 112)", { context: "save" });
    expect(pickFixes(ex, { retry: noop }).map((f) => f.label)).toEqual(["Free up space", "Pick another drive", "Try again"]);
    // Elsewhere there is no drive to pick, so no Pick another drive.
    expect(pickFixes(explainError("(os error 112)"), { retry: noop }).map((f) => f.id)).toEqual(["free-space", "retry"]);
  });
  it("the place's own Try again survives when the kind lists it third, even with a smaller room", () => {
    const ex = explainError("There is not enough space on the disk. (os error 112)", { context: "save" });
    expect(pickFixes(ex, { retry: noop }, 2).map((f) => f.id)).toEqual(["free-space", "retry"]);
    const t = errorToast("There is not enough space on the disk. (os error 112)", { context: "save", retry: noop });
    expect([t.action?.label, ...(t.more ?? []).map((m) => m.label)]).toContain("Try again");
  });
  it("a camera blocked by Windows offers the privacy page; a blocked microphone too", () => {
    expect(pickFixes(explainError("NotAllowedError: Permission denied", { context: "camera" }), { retry: noop })[0].label).toBe("Open camera privacy");
    const mic = "Windows is not letting Lastshot use the microphone. Lastshot keeps trying.\n[access-denied] microphone unavailable";
    expect(pickFixes(explainError(mic, { context: "microphone" }))[0].label).toBe("Open microphone privacy");
  });
  it("a cancel offers nothing", () => {
    expect(pickFixes(explainError("Cancelled.\n[cancelled]"), { retry: noop })).toEqual([]);
  });
});

describe("ErrorCard keeps the place's own actions", () => {
  it("text-only cards still show Try again and Show in Explorer when the place gives them", () => {
    const b = card({ title: "Could not play Ace.mp4", text: "This clip could not be played.", onRetry: noop, onReveal: noop, actions: [{ label: "Close the tab", run: noop }] });
    expect(b).toEqual(["Try again", "Show in Explorer", "Close the tab", "Copy details"]);
  });
  it("a kind given with the text sets the fixes (missing: Show in Explorer first)", () => {
    const b = card({ title: "Could not play Ace.mp4", text: "“Ace.mp4” is not there (moved, renamed or deleted).", kind: "missing", onRetry: noop, onReveal: noop });
    expect(b.slice(0, 2)).toEqual(["Show in Explorer", "Try again"]);
  });
  it("a cancel is information, not an alert", () => {
    expect(renderToStaticMarkup(h(ErrorCard, { title: "Not copied", error: "Cancelled.\n[cancelled]" }))).toContain('role="status"');
  });
  it("Copy details carries the path", () => {
    expect(withPath("Access is denied. (os error 5)", "D:\\Clips\\a.mp4")).toBe("Path: D:\\Clips\\a.mp4\nAccess is denied. (os error 5)");
    expect(withPath("D:\\Clips\\a.mp4", "D:\\Clips\\a.mp4")).toBe("D:\\Clips\\a.mp4");
    expect(withPath(undefined, undefined)).toBeUndefined();
  });
  it("every call site keeps its own way out", () => {
    const src = (f: string) => readFileSync(join(__dirname, "..", f), "utf8");
    const viewer = src("viewer/ClipViewer.tsx");
    for (const label of ["Show in folder", "Next in the list", "Open with the Windows player", "Close the tab"]) expect(viewer).toContain(`label: "${label}"`);
    expect(viewer).toMatch(/text=\{missing\.text\}\s*kind=\{missing\.kind\}/);
    const files = src("components/ClipsExplorer.tsx");
    expect(files).toContain('label: "Go up"');
    expect(files).toMatch(/<ErrorCard[\s\S]{0,400}onRetry=\{refresh\}/);
    const snip = src("components/SnipOverlay.tsx");
    for (const label of ["Back to the screenshot", "Close"]) expect(snip).toContain(`label: "${label}"`);
    expect(src("popout/FrameWindow.tsx")).toMatch(/<ErrorCard[\s\S]{0,400}label: "Close"/);
  });
});
