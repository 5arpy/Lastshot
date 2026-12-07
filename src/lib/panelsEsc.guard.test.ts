// Esc closes every panel, popup and overlay one layer at a time (second check, finding 3):
// a file that draws a panel (an <aside>, a dialog, a full-window overlay) with a close X must put it on the Esc stack
// (usePopupLayer / useEscClose / Dialog / PopPanel) or handle Escape itself. A panel with only an X fails here.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? sources(p) : p.endsWith(".tsx") ? [p] : [];
  });
}
const base = (p: string) => p.split(/[\\/]/).pop()!;
const PANEL = /<aside\b|role="dialog"|aria-modal|fixed inset-0/;
const CLOSE = /<CloseX\b|aria-label="Close/;
const ESC = /usePopupLayer|useEscClose|<Dialog\b|<PopPanel\b|<FloatPop\b[^>]*onEsc=|"Escape"|'Escape'/;
/** Files that draw a close X on something that is not a panel of its own (a notice inside another layer), and why. */
const NOT_A_PANEL: Record<string, string> = {
  "PresentWindow.tsx": "the window itself (fixed inset-0 is its canvas); its X is an error notice, and Esc is handled by its own key table (one layer back)",
};

describe("guard: a panel with a close X answers Esc", () => {
  const files = sources("src").filter((p) => !p.endsWith(".test.tsx"));
  it("every file that draws a panel and a close button handles Esc", () => {
    const bad = files.filter((p) => !(base(p) in NOT_A_PANEL)).filter((p) => {
      const s = readFileSync(p, "utf8");
      return PANEL.test(s) && CLOSE.test(s) && !ESC.test(s);
    });
    expect(bad.map(base)).toEqual([]);
  });
  it("the Pop-outs panel is on the Esc stack", () => {
    expect(readFileSync("src/popout/FramesPanel.tsx", "utf8")).toMatch(/usePopupLayer\(/);
  });
});
