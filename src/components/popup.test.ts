// The popup rule (user, 2026-11-20): every popup, toast, dialog, banner and
// hint has a visible x. These tests fail when a shared popup component renders
// without it, or when a new popup is drawn without the shared parts.
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Banner, CloseX, Dialog, PopPanel, StatusPill } from "./Popup";
import ToastCard, { type Toast } from "./ToastCard";

const noop = () => undefined;
const hasX = (html: string) => html.includes('aria-label="Close"') && html.includes('title="Close (Esc)"') && html.includes("data-closex");

describe("shared popup components always draw the x", () => {
  it("CloseX has a name, the Esc tooltip and is a real button", () => {
    const html = renderToStaticMarkup(h(CloseX, { onClick: noop }));
    expect(hasX(html)).toBe(true);
    expect(html).toContain("<button");
  });
  it("Dialog", () => expect(hasX(renderToStaticMarkup(h(Dialog, { title: "T", onClose: noop, children: "body" })))).toBe(true));
  it("PopPanel", () => expect(hasX(renderToStaticMarkup(h(PopPanel, { label: "P", onClose: noop, children: "body" })))).toBe(true));
  it("StatusPill", () => expect(hasX(renderToStaticMarkup(h(StatusPill, { onClose: noop, children: "Copied" })))).toBe(true));
  it("Banner", () => expect(hasX(renderToStaticMarkup(h(Banner, null, "careful")))).toBe(true));
  it("ToastCard, every tone, with and without actions", () => {
    for (const tone of ["ok", "warn", "err", "info"] as const) {
      const t: Toast = { id: 1, tone, title: "Saved", body: "x", action: { label: "Open", run: noop } };
      expect(hasX(renderToStaticMarkup(h(ToastCard, { toast: t, onClose: noop })))).toBe(true);
      expect(hasX(renderToStaticMarkup(h(ToastCard, { toast: { id: 2, tone, title: "Plain" }, onClose: noop })))).toBe(true);
    }
  });
});

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? sources(p) : p.endsWith(".tsx") ? [p] : [];
  });
}
const files = sources("src").filter((p) => !p.endsWith("Popup.tsx"));

// Dialogs by name: a file that draws one needs the shared x (or says why not).
const EXEMPT_DIALOG_FILES: Record<string, string> = {};
// Status / alert regions that are not popups.
const EXEMPT_STATUS_FILES: Record<string, string> = {
  "QuickBar.tsx": "a visually hidden live region for the bar's message line (the bar itself has its x)",
  "AppTools.tsx": "an inline result line next to a button, not a popup",
  "DiscordChannels.tsx": "the inline error line under the webhook field (with Add anyway); it goes as soon as the link is edited, not a popup",
  "ClipViewer.tsx": "the scrub HUD shows only while the pointer drags (no pointer to reach an x)",
  "ValueControl.tsx": "a one-line note under a knob or slider (text not understood, or cut to the range); it goes by itself and states a fact, it is not a popup",
  "App.tsx": "the toast region: its toasts and the saving card carry CloseX",
  "DevicesSection.tsx": "two inline lines that state a current fact (device list stale, routing off); hiding them would hide a true state. The guard's question cards are GuardQuestion, with Not now",
};

describe("no popup is drawn without the shared x", () => {
  it("every file with a dialog uses CloseX, Dialog or PopPanel", () => {
    const bad = files.filter((p) => {
      const s = readFileSync(p, "utf8");
      if (!/role="(alertdialog|dialog)"|aria-modal/.test(s)) return false;
      const name = p.split(/[\/]/).pop()!;
      return !(name in EXEMPT_DIALOG_FILES) && !/CloseX|<Dialog|<PopPanel/.test(s);
    });
    expect(bad).toEqual([]);
  });
  it("every file with a status or alert card uses an x", () => {
    const bad = files.filter((p) => {
      const s = readFileSync(p, "utf8");
      if (!/role="(status|alert)"/.test(s)) return false;
      const name = p.split(/[\\/]/).pop()!;
      return !(name in EXEMPT_STATUS_FILES) && !/CloseX|StatusPill|<Banner|ToastCard|<Dialog/.test(s);
    });
    expect(bad).toEqual([]);
  });
  it("the toast stack renders ToastCard and nothing hand-made", () => {
    const app = readFileSync("src/App.tsx", "utf8");
    expect(app).toContain("<ToastCard");
    expect(app).not.toMatch(/toasts\.map\(\(t\) => \(\s*<div/);
  });
});

describe("popups take focus through the shared layer (AK1)", () => {
  it("no inline focus ref callback (a new function every render pulls focus back)", () => {
    // ClipsExplorer.tsx:2506 still has one (the Files agent owns the file; their handoff row).
    const bad = files.filter((p) => !p.endsWith("ClipsExplorer.tsx") && /ref=\{\((el|e|node)\) => (el|e|node)\?\.focus/.test(readFileSync(p, "utf8")));
    expect(bad).toEqual([]);
  });
  it("the confirm dialogs mark their safe default instead of focusing it by hand", () => {
    for (const n of ["ConfirmDialog", "ChoiceDialog", "PermanentDelete"]) {
      const s = readFileSync(`src/components/${n}.tsx`, "utf8");
      expect(s).toContain("data-autofocus");
      expect(s).toContain("<Dialog");
    }
  });
  it("the Dialog traps Tab, owns Esc and returns focus", () => {
    const s = readFileSync("src/components/Popup.tsx", "utf8");
    expect(s).toMatch(/usePopupLayer\(onClose, ref, true, \{ modal: true, focusIn: true \}\)/);
    expect(s).toContain("cycleTarget");
    expect(s).toContain("focusBack");
    expect(s).toContain("aria-labelledby");
  });
});
