import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { trackLookFromHeader } from "./subTrackLook";
import { dockAsked, docksHidden, isSilent, mediaShown, muteToggled, playlistShown } from "./toggleState";

const none = { zen: false, clean: false, fullscreen: false, peekDocks: false };

describe("a lit button is what is on screen (viewer toggle state)", () => {
  it("J1: the playlist wanted but hidden by full screen, Clean view or Ctrl+H shows unlit", () => {
    for (const mode of [{ fullscreen: true }, { clean: true }, { zen: true }]) {
      const hidden = docksHidden({ ...none, ...mode });
      expect(hidden).toBe(true);
      expect(playlistShown(true, hidden)).toBe(false);
      expect(mediaShown(true, hidden, false)).toBe(false);
    }
  });
  it("J2: asking for the panel in full screen floats it back and the button lights; zen keeps it hidden", () => {
    expect(playlistShown(true, docksHidden({ ...none, fullscreen: true, peekDocks: true }))).toBe(true);
    expect(playlistShown(true, docksHidden({ ...none, zen: true, peekDocks: true }))).toBe(false);
  });
  it("the plain window: lit exactly when wanted", () => {
    expect(playlistShown(true, docksHidden(none))).toBe(true);
    expect(playlistShown(false, docksHidden(none))).toBe(false);
    expect(mediaShown(true, false, false)).toBe(true);
    expect(mediaShown(true, false, true)).toBe(false); // a picture has no media panel
  });
  it("mute: a level of 0 is silent, and one click brings the sound back", () => {
    expect(isSilent({ muted: false, v: 0 })).toBe(true);
    expect(isSilent({ muted: true, v: 0.5 })).toBe(true);
    expect(isSilent({ muted: false, v: 0.5 })).toBe(false);
    expect(muteToggled({ muted: false, v: 0 })).toEqual({ muted: false, v: 1 });
    expect(muteToggled({ muted: true, v: 0.4 })).toEqual({ muted: false, v: 0.4 });
    expect(muteToggled({ muted: false, v: 0.4 })).toEqual({ muted: true, v: 0.4 });
  });
});

/** The peek-hide case (NOTES regression, 2026-12-05): playlist on, Clean view, P (peek), P (hide), leave the mode: back lit. */
describe("a peek hidden again inside a mode keeps the person's own \"on\"", () => {
  // A small model of ClipViewer: the wish flag, the mode, the peek and the step-aside, driven by dockAsked.
  const run = (onBefore: boolean, steps: ("P" | "leave")[]) => {
    let wish = onBefore, peek = false, aside = false, inMode = true;
    const shown = () => wish && !aside && (!inMode || peek);
    for (const k of steps) {
      if (k === "leave") { inMode = false; peek = false; aside = false; continue; }
      const s = dockAsked({ shown: shown(), hidden: inMode && !peek, zen: false, inMode, onBeforeMode: onBefore });
      if (s.peek) peek = true;
      aside = s.stepAside;
      if (s.open !== null) wish = s.open;
    }
    return shown();
  };
  it("on before the mode: P, P, leave -> shown (lit)", () => expect(run(true, ["P", "P", "leave"])).toBe(true));
  it("on before the mode: P, P -> hidden while the mode lasts; a third P shows it again", () => {
    expect(run(true, ["P", "P"])).toBe(false);
    expect(run(true, ["P", "P", "P"])).toBe(true);
  });
  it("off before the mode: P opens it, P closes it, leaving keeps it closed", () => expect(run(false, ["P", "P", "leave"])).toBe(false));
  it("off before the mode: P opens it and leaving keeps it", () => expect(run(false, ["P", "leave"])).toBe(true));
  it("Ctrl+H: asking ends hide-everything and shows; outside a mode it flips", () => {
    expect(dockAsked({ shown: false, hidden: true, zen: true, inMode: false, onBeforeMode: true })).toEqual({ endZen: true, peek: false, open: true, stepAside: false });
    expect(dockAsked({ shown: true, hidden: false, zen: false, inMode: false, onBeforeMode: true })).toEqual({ endZen: false, peek: false, open: false, stepAside: false });
  });
  it("ClipViewer routes the P key, the button, Ctrl+I and both panels' close through askDock, and the toast goes on hide", () => {
    const clip = readFileSync(new URL("./ClipViewer.tsx", import.meta.url), "utf8");
    expect(clip).not.toContain("onClose={() => setPanel(false)}");
    expect(clip).not.toContain("onClose={() => setMediaPanel(false)}");
    expect(clip).toContain("else if (listLit) dropKeptMsg();");
  });
});

/** The guard for the class: no lit look, aria-pressed or menu tick may read a "wish" flag that a mode can leave true while nothing is drawn. */
describe("no pressed look reads a wish flag (source guard)", () => {
  const read = (f: string) => readFileSync(new URL(f, import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const clip = read("./ClipViewer.tsx");
  const editor = read("../editor/EditorView.tsx");
  const wish = ["panel", "mediaPanel", "peek", "sideP.open"];

  it("ClipViewer: aria-pressed / tick rows / className lit use the shown flags", () => {
    for (const w of wish) {
      const esc = w.replace(".", "\.");
      expect(clip).not.toMatch(new RegExp(`aria-pressed=\{${esc}\}`));
      expect(clip).not.toMatch(new RegExp(`\bon: ${esc},`));
      expect(clip).not.toMatch(new RegExp(`\{${esc} && "bg-`));
    }
    expect(clip).toContain("aria-pressed={listLit}");
    expect(clip).toContain("on: listLit,");
    expect(clip).toContain("on: mediaOn,");
    // The draw conditions read the same flags as the buttons.
    expect(clip).toContain("{playlistOn && (\n        <SidePanel");
  });
  it("EditorView: the media and settings buttons follow what is drawn (binOn / inspOn), not showBin / showInsp", () => {
    expect(editor).not.toMatch(/on=\{showBin\}/);
    expect(editor).not.toMatch(/on=\{showInsp\}/);
  });
  it("every aria-pressed in the viewer folder reads a state, never a bare wish name", () => {
    for (const f of ["./ClipViewer.tsx", "./PlaylistPanel.tsx", "./AnimBar.tsx", "./SubStylePanel.tsx", "./Viewer.tsx"]) {
      const src = read(f);
      for (const m of src.matchAll(/aria-pressed=\{([^}]+)\}/g)) {
        expect(wish, `${f}: aria-pressed={${m[1]}}`).not.toContain(m[1]);
      }
    }
  });
});

describe("decisions of 2026-12-02 (one loop owner, paused slideshow, locked subtitle style)", () => {
  const read = (f: string) => readFileSync(new URL(f, import.meta.url), "utf8").replace(/\r\n/g, "\n");
  it("an animated picture's Repeat look IS anim.loop (one owner, AnimBar writes the same flag)", () => {
    const clip = read("./ClipViewer.tsx");
    expect(clip).toContain("anim && isPicture ? (anim.loop ?");
    expect(clip).toContain('anim.addEventListener("ratechange"');
    expect(read("./AnimBar.tsx")).toContain("anim.loop = !anim.loop");
  });
  it("the slideshow shows 'paused' (mixed, not fully lit) while a video is on screen, in the button and the menu row", () => {
    const clip = read("./ClipViewer.tsx");
    const pl = read("./PlaylistPanel.tsx");
    expect(clip).toContain("const slidePaused = slideshow.on && !isPicture;");
    expect(clip).toContain("on: slideshow.on && !slidePaused");
    expect(clip).toContain("label: slidePaused ? SLIDE_PAUSED_TIP");
    expect(pl).toContain('"mixed"');
    expect(pl).toContain("Slideshow: paused on a video, resumes on the next picture");
  });
  it("the subtitle style panel locks the controls a styled track ignores and shows the track's real values", () => {
    const panel = read("./SubStylePanel.tsx");
    expect(panel).toContain("const locked = p.styledTrack && !s.override;");
    expect(panel).toContain("inert: true");
    const header = `[Script Info]
PlayResX: 1920
PlayResY: 1080
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,60,&H0000FFFF,&H000000FF,&H00101010,&H80000000,-1,0,0,0,100,100,0,0,1,3.5,1,2,180,180,108,1
`;
    const look = trackLookFromHeader(header);
    expect(look).toMatchObject({ font: "Arial", color: "#ffff00", bold: true, italic: false, edge: "outline", bg: false });
    expect(trackLookFromHeader(null)).toBeNull();
  });
});
