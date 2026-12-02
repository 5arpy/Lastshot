import { describe, expect, it } from "vitest";
import { afterChoice, afterKeyOf, resizeTarget, withShadow } from "./snipAfter";

describe("the after-capture table", () => {
  it("keeps today's behaviour when nothing is set", () => {
    expect(afterChoice({}, "area")).toBe("ask");
    expect(afterChoice(undefined, "last")).toBe("copy");
    expect(afterChoice({ snipAfterWindow: "" }, "window")).toBe("copy");
  });
  it("reads a choice and ignores junk", () => {
    expect(afterChoice({ snipAfterArea: "pin" }, "area")).toBe("pin");
    expect(afterChoice({ snipAfterLast: "nonsense" }, "last")).toBe("copy");
  });
  it("maps capture modes to keys", () => {
    expect(afterKeyOf("shot")).toBe("area");
    expect(afterKeyOf("window")).toBe("window");
    expect(afterKeyOf("hub")).toBeNull();
    expect(afterKeyOf("text")).toBeNull();
  });
});

describe("window shadow", () => {
  it("widens by the margin and stays on the picture", () => {
    expect(withShadow({ x: 100, y: 50, w: 400, h: 300 }, 20, 1920, 1080)).toEqual({ x: 80, y: 30, w: 440, h: 340 });
    expect(withShadow({ x: 5, y: 0, w: 1915, h: 1080 }, 20, 1920, 1080)).toEqual({ x: 0, y: 0, w: 1920, h: 1080 });
  });
});

describe("resize on save", () => {
  it("does nothing without a setting or for a bigger target", () => {
    expect(resizeTarget("", 1000, 500)).toBeNull();
    expect(resizeTarget("2000w", 1000, 500)).toBeNull();
    expect(resizeTarget("junk", 1000, 500)).toBeNull();
  });
  it("keeps the ratio", () => {
    expect(resizeTarget("50%", 1001, 501)).toEqual({ w: 501, h: 251 });
    expect(resizeTarget("500w", 1000, 400)).toEqual({ w: 500, h: 200 });
    expect(resizeTarget("1%", 10, 10)).toEqual({ w: 1, h: 1 });
  });
});
