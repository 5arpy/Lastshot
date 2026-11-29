import { describe, expect, it } from "vitest";
import { afterDeleteStep, keysElsewhere } from "./viewerGate";
import { dispatchKey, registerShortcuts } from "../lib/shortcuts";

/** A stand-in for `document`: what is focused and whether a dialog is open. */
function fakeDoc(o: { inSide?: boolean; dialog?: boolean }) {
  const active = { closest: (sel: string) => (sel === "[data-fv-side]" && o.inSide ? {} : null) };
  return {
    activeElement: active as unknown as Element,
    querySelector: ((sel: string) => (o.dialog && sel.includes("aria-modal") ? ({} as Element) : null)) as Document["querySelector"],
  };
}

function key(k: string) {
  let prevented = false;
  const e = {
    key: k,
    code: k === "Escape" ? "Escape" : `Key${k.toUpperCase()}`,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    isComposing: false,
    target: null,
    get defaultPrevented() {
      return prevented;
    },
    preventDefault: () => (prevented = true),
    stopPropagation: () => undefined,
  };
  return e as unknown as KeyboardEvent & { readonly defaultPrevented: boolean };
}

describe("viewer keys while the side panel or a dialog has them", () => {
  it("wait while focus is in the side panel", () => {
    expect(keysElsewhere(fakeDoc({ inSide: true }))).toBe(true);
  });
  it("work again once the panel is gone (closed by its X, or the window turned narrow): focus is back on the page", () => {
    expect(keysElsewhere(fakeDoc({ inSide: false }))).toBe(false);
    expect(keysElsewhere(undefined)).toBe(false);
  });
  it("wait while a dialog is open, so Esc reaches the dialog and does not leave the viewer", () => {
    expect(keysElsewhere(fakeDoc({ dialog: true }))).toBe(true);
    // The viewer's Esc ("back to Files") gated like ClipViewer gates it: with a dialog up it does not take the key.
    let doc = fakeDoc({ dialog: true });
    let back = 0;
    const off = registerShortcuts("clipview-test", [{ id: "exit", keys: "Escape", label: "Back", run: () => back++, when: () => !keysElsewhere(doc) }]);
    const e1 = key("Escape");
    expect(dispatchKey(e1)).toBe(false);
    expect(e1.defaultPrevented).toBe(false); // left for the dialog's own Esc (No)
    expect(back).toBe(0);
    doc = fakeDoc({});
    expect(dispatchKey(key("Escape"))).toBe(true);
    expect(back).toBe(1);
    off();
  });
});

describe("after the file on show is deleted", () => {
  it("shows the next file", () => {
    expect(afterDeleteStep({ next: "b.mp4", afterDelete: "next", hasBack: true })).toBe("next");
  });
  it("the last file of a viewer opened from Files goes back to Files, never closing the tab", () => {
    expect(afterDeleteStep({ next: null, afterDelete: "next", hasBack: true })).toBe("back");
    expect(afterDeleteStep({ next: "b.mp4", afterDelete: "close", hasBack: true })).toBe("back");
  });
  it("a viewer tab of its own closes", () => {
    expect(afterDeleteStep({ next: null, afterDelete: "next", hasBack: false })).toBe("close");
    expect(afterDeleteStep({ next: "b.mp4", afterDelete: "close", hasBack: false })).toBe("close");
  });
});
