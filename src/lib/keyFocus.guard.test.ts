// Keys after a click (card app-keys-after-click). Part 1 is the guard: no file but
// keyFocus.ts decides from the event target whether a key belongs to a text box.
// Part 2 holds the rule's small pure parts (the DOM routing is proved on screen by
// progress/journeys/app-keys-after-click.txt).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fieldOwnsEsc, isMediaKey, isTextField, isTypingTarget, ownKey } from "./keyFocus";

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? sources(p) : /\.(ts|tsx)$/.test(p) && !/\.test\./.test(p) ? [p] : [];
  });
}
const base = (p: string) => p.split(/[\\/]/).pop()!;
/** Files whose closest("input...") is about the pointer (a click, a drag), not a key. */
const POINTER_ONLY = new Set(["hubMouse.ts", "openGesture.ts", "find.tsx", "render.tsx", "SettingsPanel.tsx", "HistoryPanel.tsx"]);
const OWN_CHECKS = [
  /tagName\s*===\s*["'](INPUT|TEXTAREA|SELECT)["']/,
  /\.isContentEditable/,
  /\/\^\(input\|textarea/,
  /closest\??\.?\(\s*["'`][^"'`]*\b(input|textarea|select|contenteditable)\b/,
];

describe("guard: one place decides who owns a key", () => {
  it("no file outside keyFocus.ts checks the target for a text box itself", () => {
    const bad: string[] = [];
    for (const p of sources("src")) {
      if (base(p) === "keyFocus.ts" || POINTER_ONLY.has(base(p))) continue;
      readFileSync(p, "utf8").split(/\r?\n/).forEach((line, i) => {
        if (/\bbutton,input\b|"button,select,input"|button,input,select/.test(line)) return; // a pointer check on a click
        if (/closest\(\s*"textarea"\s*\)\s*as/.test(line)) return; // NoteEditor: the textarea of a pointer event
        if (OWN_CHECKS.some((re) => re.test(line))) bad.push(`${p}:${i + 1}`);
      });
    }
    expect(bad).toEqual([]);
  });
  it("blurOnRelease is gone: a pointer never keeps the keys", () => {
    const bad = sources("src").filter((p) => /blurOnRelease/.test(readFileSync(p, "utf8")));
    expect(bad).toEqual([]);
  });
});

describe("guard: Esc goes back one layer", () => {
  it("the popup layer (Popup; QuickSettings closes through it) asks fieldOwnsEsc before closing on Esc", () => {
    for (const f of ["src/components/Popup.tsx"]) expect(readFileSync(f, "utf8"), f).toMatch(/fieldOwnsEsc\(e\)/);
    // QuickSettings' lists are FloatPop menus with onClose: FloatPop puts them on the popup layer.
    expect(readFileSync("src/components/QuickSettings.tsx", "utf8")).toMatch(/usePopupLayer\(|<FloatPop[^>]*onClose=\{onClose\}/);
    expect(readFileSync("src/components/FloatPop.tsx", "utf8")).toMatch(/usePopupLayer\(/);
  });
  it("Esc in a box is the box's; Esc elsewhere is not", () => {
    expect(fieldOwnsEsc({ key: "Escape", target: el("INPUT", { type: "text" }) } as unknown as KeyboardEvent)).toBe(true);
    expect(fieldOwnsEsc({ key: "Escape", target: el("BUTTON") } as unknown as KeyboardEvent)).toBe(false);
    expect(fieldOwnsEsc({ key: "a", target: el("INPUT", { type: "text" }) } as unknown as KeyboardEvent)).toBe(false);
  });
});

const el = (tagName: string, extra: Record<string, unknown> = {}) => ({ tagName, isContentEditable: false, ...extra }) as unknown as HTMLElement;

describe("the rule's parts", () => {
  it("a text box owns the keys; buttons, ranges and checkboxes do not count as text", () => {
    expect(isTextField(el("INPUT", { type: "text" }))).toBe(true);
    expect(isTextField(el("TEXTAREA"))).toBe(true);
    expect(isTextField(el("DIV", { isContentEditable: true }))).toBe(true);
    expect(isTextField(el("INPUT", { type: "range" }))).toBe(false);
    expect(isTextField(el("BUTTON"))).toBe(false);
    expect(isTextField(null)).toBe(false);
  });
  it("a select is not a typing target (Delete and letters are not its own)", () => {
    expect(isTypingTarget(el("SELECT"))).toBe(false);
  });
  it("media keys are known by name", () => {
    expect(isMediaKey({ key: "MediaPlayPause" } as KeyboardEvent)).toBe(true);
    expect(isMediaKey({ key: " " } as KeyboardEvent)).toBe(false);
  });
  it("a control keeps only the keys of its role", () => {
    const get = (role: string | null, tag = "DIV") => el(tag, { getAttribute: () => role });
    expect(ownKey(get("slider"), "ArrowLeft")).toBe(true);
    expect(ownKey(get("slider"), "j")).toBe(false);
    expect(ownKey(get(null, "BUTTON"), " ")).toBe(true);
    expect(ownKey(get(null, "BUTTON"), "ArrowLeft")).toBe(false);
    expect(ownKey(get(null, "BUTTON"), ",")).toBe(false);
  });
});

describe("the side list keeps ArrowUp/Down after a click (3a3ff7e)", () => {
  it("ClipsExplorer's root is marked data-key-keep when it is the viewer's side list", () => {
    const src = readFileSync("src/components/ClipsExplorer.tsx", "utf8");
    expect(src).toMatch(/data-key-keep=\{side \? "" : undefined\}/);
  });
  it("keyFocus keeps pointer focus on [data-key-keep]", () => {
    expect(readFileSync("src/lib/keyFocus.ts", "utf8")).toMatch(/const KEEPS = '\[data-key-keep\]/);
  });
});
