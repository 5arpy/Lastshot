// The toast card (SHL3/SHL5): a success with a file offers its folder, a repeat shows its count,
// and the card carries no live-region role of its own (the stack is the one region).
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import ToastCard from "./ToastCard";

const noop = () => undefined;
const html = (t: Parameters<typeof ToastCard>[0]["toast"]) => renderToStaticMarkup(h(ToastCard, { toast: t, onClose: noop }));

describe("toast card", () => {
  it("a success with a file carries Show in folder", () => {
    expect(html({ id: 1, tone: "ok", title: "Screenshot saved", file: "/x/a.png" })).toContain("Show in folder");
  });
  it("does not add a second Show in folder when the call site has one", () => {
    const out = html({ id: 1, tone: "ok", title: "Saved", file: "/x/a.mp4", more: [{ label: "Show in folder", run: noop }] });
    expect(out.match(/Show in folder/g)?.length).toBe(1);
  });
  it("a repeat shows its count and nothing carries role alert or status", () => {
    const out = html({ id: 1, tone: "err", title: "Could not copy", count: 3 });
    expect(out).toContain("Could not copy \u00d73");
    expect(out).not.toMatch(/role="(alert|status)"/);
  });
});
