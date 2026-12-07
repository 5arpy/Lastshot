import { afterEach, describe, expect, it, vi } from "vitest";
import { openHome, shell, type ShellLayout } from "./shell";
import { fieldOwnsEsc } from "./keyFocus";

const layout = (addresses: Record<string, string>): ShellLayout =>
  ({ tabs: Object.fromEntries(Object.entries(addresses).map(([k, a]) => [k, { address: a, history: [], at: 0 }])) }) as unknown as ShellLayout;

describe("openHome: the Home tab that is open comes up, a new one only when none is", () => {
  afterEach(() => vi.restoreAllMocks());

  it("shows the open Home tab", async () => {
    vi.spyOn(shell, "layout").mockResolvedValue(layout({ t1: "D:\\v\\a.mp4", t2: "lastshot://home/" }));
    const show = vi.spyOn(shell, "show").mockResolvedValue();
    const open = vi.spyOn(shell, "open").mockResolvedValue("new");
    expect(await openHome()).toBe("t2");
    expect(show).toHaveBeenCalledWith("t2");
    expect(open).not.toHaveBeenCalled();
  });

  it("opens one when there is no Home tab, or the layout cannot be read", async () => {
    const open = vi.spyOn(shell, "open").mockResolvedValue("new");
    vi.spyOn(shell, "layout").mockResolvedValue(layout({ t1: "lastshot://clips" }));
    await openHome();
    vi.spyOn(shell, "layout").mockRejectedValue(new Error("no layout"));
    await openHome();
    expect(open).toHaveBeenCalledTimes(2);
    expect(open.mock.calls[0][0]).toBe("lastshot://home");
  });
});

describe("fieldOwnsEsc: one Esc closes one layer", () => {
  const esc = (tag: string, value = "", key = "Escape") =>
    ({ key, target: { tagName: tag, type: "text", value } }) as unknown as KeyboardEvent;
  it("a box with text keeps its Esc, an empty one passes it on", () => {
    expect(fieldOwnsEsc(esc("INPUT", "abc"))).toBe(true);
    expect(fieldOwnsEsc(esc("INPUT", ""))).toBe(false);
    expect(fieldOwnsEsc(esc("TEXTAREA", ""))).toBe(false);
    expect(fieldOwnsEsc(esc("INPUT", "abc", "Enter"))).toBe(false);
  });
  it("a button never owns Esc", () => {
    expect(fieldOwnsEsc(esc("BUTTON"))).toBe(false);
  });
});
