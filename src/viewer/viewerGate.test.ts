import { describe, expect, it } from "vitest";
import { afterDeleteStep, keysElsewhere, setLastKeyForTest, SIDE_KEY_OWNERS } from "./viewerGate";
import { layerPop, layerPush } from "../lib/focusTrap";
import { dispatchKey, registerShortcuts } from "../lib/shortcuts";

/** A stand-in for `document`: what is focused and whether a dialog is open. */
function fakeDoc(o: { menu?: boolean; inSide?: boolean; dialog?: boolean; owner?: boolean; button?: boolean; hidden?: boolean }) {
  const active = {
    closest: (sel: string) => (sel === "[data-fv-side]" ? (o.inSide ? {} : null) : sel === SIDE_KEY_OWNERS ? (o.owner ? {} : null) : sel.startsWith("button") && o.button ? {} : null),
    getClientRects: () => ({ length: o.hidden ? 0 : 1 }),
  };
  return {
    activeElement: active as unknown as Element,
    querySelector: ((sel: string) => (o.dialog && sel.includes("aria-modal") || (o.menu && sel === '[role="menu"]') ? ({} as Element) : null)) as Document["querySelector"],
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
  it("wait while focus is in a side panel part that owns its keys (the Folder tab, a text box, a menu, the width handle)", () => {
    expect(keysElsewhere(fakeDoc({ inSide: true, owner: true }))).toBe(true);
  });
  it("act at once from a side panel button after a click, a menu's button after it closed, the Playlist tab's list (T22, F43)", () => {
    setLastKeyForTest("k");
    expect(keysElsewhere(fakeDoc({ inSide: true, button: true }))).toBe(false);
    setLastKeyForTest(" ", false);
    expect(keysElsewhere(fakeDoc({ inSide: true, button: true }))).toBe(false);
  });
  it("leave Enter to a control reached with Tab, in the panel and on the bar; Space still plays", () => {
    setLastKeyForTest("Enter", true);
    expect(keysElsewhere(fakeDoc({ inSide: true, button: true }))).toBe(true);
    expect(keysElsewhere(fakeDoc({ button: true }))).toBe(true);
    setLastKeyForTest(" ", true);
    expect(keysElsewhere(fakeDoc({ button: true }))).toBe(false);
    setLastKeyForTest("ArrowRight", true);
    expect(keysElsewhere(fakeDoc({ button: true }))).toBe(false);
    setLastKeyForTest("");
  });
  it("act when focus was left on a panel no longer drawn (clean view, full screen, Everything hidden)", () => {
    expect(keysElsewhere(fakeDoc({ inSide: true, owner: true, hidden: true }))).toBe(false);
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

describe("keysElsewhere: an open menu or app layer holds the panel keys", () => {
  it("a role=menu open anywhere (focus elsewhere) makes the keys wait", () => {
    expect(keysElsewhere(fakeDoc({ menu: true }), { key: "i", ctrlKey: true })).toBe(true);
    expect(keysElsewhere(fakeDoc({}), { key: "i", ctrlKey: true })).toBe(false);
  });
  it("an app layer on the Esc stack makes the keys wait until it pops", () => {
    const l = { modal: false, focusIn: () => false };
    layerPush(l);
    expect(keysElsewhere(fakeDoc({}), { key: "i", ctrlKey: true })).toBe(true);
    layerPop(l);
    expect(keysElsewhere(fakeDoc({}), { key: "i", ctrlKey: true })).toBe(false);
  });
  it("a popup, dialog or menu left open in a hidden tab does not hold the viewer's keys (user 2026-12-07: Space , . dead)", () => {
    const hidden = { modal: false, focusIn: () => false, shown: () => false };
    layerPush(hidden);
    expect(keysElsewhere(fakeDoc({}), { key: " " })).toBe(false);
    layerPop(hidden);
    const off = { getClientRects: () => ({ length: 0 }) } as unknown as Element;
    const doc = { ...fakeDoc({}), querySelectorAll: () => [off] } as unknown as Document;
    expect(keysElsewhere(doc, { key: "," })).toBe(false);
    const on = { getClientRects: () => ({ length: 1 }) } as unknown as Element;
    expect(keysElsewhere({ ...fakeDoc({}), querySelectorAll: () => [on] } as unknown as Document, { key: "," })).toBe(true);
  });
});
