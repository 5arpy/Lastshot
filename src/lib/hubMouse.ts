/**
 * The live hub's mouse. Over a full-screen game the hub has no focus and its
 * page gets no real mouse events: a window of our own over it catches the
 * mouse without activating anything (hub_input.rs) and sends each move
 * (at most one per 8 ms), press, double press, release and wheel turn here.
 * They are played on the page as the real ones would be:
 * - pointer and mouse events on the element under the mouse, or on the one
 *   that captured the pointer (so widget drags and resizes work);
 * - a click when a press and its release land on the same element, a
 *   dblclick after a double press, a contextmenu for the right button;
 * - the wheel (and the side wheel) scrolls the nearest scrollable box, and
 *   steps a number field, a slider (native or the app's own) or a dropdown under the mouse;
 * - the app's own sliders and knobs (`role="slider"`) drive themselves from the pointer events and
 *   the capture patch, like a real drag;
 * - a slider follows the mouse while it is held (a native one would not:
 *   the browser drags it only for a real press);
 * - a dropdown opens the host's own list on a click (`onSelect`; its native
 *   list needs the focus), else steps to its next choice.
 * CSS :hover and :active cannot be set from script, so the clickable thing
 * under the mouse gets `data-hub-hover`, every `.group` around it
 * `data-hub-group`, and a pressed one `data-hub-active` (LiveHub styles them
 * like the real looks); the widget pressed last gets `data-hub-current`.
 * A title shows as a tooltip after a moment. Moves are
 * handled once per frame.
 */
import { lastshot } from "./bridge";
import { wheelMoves, wheelPolicy } from "./valueControl";

/**
 * The real :hover and :active never fire without a real mouse on the page:
 * the hub's mouse marks the element instead, and these rules (inside a
 * `.live-hub` element) give it the looks Tailwind's hover:, active: and
 * group-hover: classes would.
 */
export const LIVE_CSS = [
  ".live-hub [data-hub-hover]{box-shadow:inset 0 0 0 1px rgba(142,160,255,.55);background-color:rgba(255,255,255,.08)}",
  ".live-hub button[data-hub-hover]:not(:disabled),.live-hub a[data-hub-hover]{filter:brightness(1.18)}",
  ".live-hub [data-hub-active]{filter:brightness(.92)!important;transform:translateY(.5px)}",
  ".live-hub [data-hub-group] .group-hover\\:opacity-100{opacity:1}",
  ".live-hub [data-hub-group].group{border-color:rgba(255,255,255,.4)}",
  ".live-hub [data-hub-current]{border-color:rgba(142,160,255,.5);box-shadow:0 18px 60px rgba(0,0,0,.55),0 0 0 1px rgba(142,160,255,.25)}",
  ".live-hub input[type=range][data-hub-hover],.live-hub input[data-hub-hover],.live-hub [role=slider][data-hub-hover]{box-shadow:none;background-color:transparent}",
].join("");

export type HubMouseEv = { t: "move" | "down" | "up" | "wheel" | "hwheel" | "leave"; x: number; y: number; b: number; d: number; n?: number };

const CLICKABLE = 'button, a, [role="button"], [role="tab"], [role="menuitem"], [role="option"], [role="slider"], label, select, input, textarea, [data-clickable], [draggable="true"]';
const CURSORS = new Set(["pointer", "text", "crosshair", "cell", "move", "grab", "grabbing", "all-scroll", "not-allowed", "ew-resize", "col-resize", "e-resize", "w-resize", "ns-resize", "row-resize", "n-resize", "s-resize", "nwse-resize", "nw-resize", "se-resize", "nesw-resize", "ne-resize", "sw-resize"]);
const TYPED = new Set(["text", "search", "email", "url", "password", "tel", ""]);

/** Sets a React-controlled field's value as typing would (React listens to "input"/"change"). */
export function setFieldValue(el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const set = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (set) set.call(el, value);
  else el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

/** The value of a slider `left`..`left + width` wide at client x, on its steps. */
export function sliderValue(left: number, width: number, min: number, max: number, step: number, x: number): number {
  const s = step > 0 ? step : 1;
  const f = width > 0 ? Math.max(0, Math.min(1, (x - left) / width)) : 0;
  return Math.max(min, Math.min(max, min + Math.round((f * (max - min)) / s) * s));
}

/** One step up or down, kept in min..max. */
export function stepValue(now: number, min: number, max: number, step: number, up: boolean): number {
  const s = step > 0 ? step : 1;
  return Math.max(min, Math.min(max, now + (up ? s : -s)));
}

/** A slider's value at client x. */
export function rangeValueAt(el: HTMLInputElement, x: number): string {
  const r = el.getBoundingClientRect();
  return String(sliderValue(r.left, r.width, Number(el.min || 0), Number(el.max || 100), Number(el.step), x));
}

/** One wheel notch on a number field, a slider or a dropdown (false: not one of them). */
export function stepField(el: Element, up: boolean): boolean {
  if (el instanceof HTMLSelectElement) {
    if (el.disabled || el.options.length === 0) return false;
    const i = Math.max(0, Math.min(el.options.length - 1, el.selectedIndex + (up ? -1 : 1)));
    if (i !== el.selectedIndex) setFieldValue(el, el.options[i].value);
    return true;
  }
  if (el instanceof HTMLInputElement && (el.type === "number" || el.type === "range") && !el.disabled) {
    const min = el.min === "" ? (el.type === "range" ? 0 : -Infinity) : Number(el.min);
    const max = el.max === "" ? (el.type === "range" ? 100 : Infinity) : Number(el.max);
    const now = Number(el.value || 0);
    const v = stepValue(now, min, max, Number(el.step), up);
    if (v !== now) setFieldValue(el, String(v));
    return true;
  }
  return false;
}

/**
 * One wheel notch on the app's own slider or knob (`role="slider"`, `data-value-control`): they take
 * the wheel only with the keyboard focus, and a hub over a game has none, so the notch is played as
 * the arrow key they already handle (up = more). False when `el` is not one of them.
 */
export function stepSlider(el: Element, up: boolean): boolean {
  const sl = el.closest<HTMLElement>('[role="slider"]');
  if (!sl || sl.getAttribute("aria-disabled") === "true") return false;
  // The same wheel setting as everywhere (Settings: "Mouse wheel over a value"): the volume alone, every value, or none.
  if (!wheelMoves(wheelPolicy(), { focused: false, alt: false, alone: sl.hasAttribute("data-wheel-alone") })) return false;
  sl.dispatchEvent(new KeyboardEvent("keydown", { key: up ? "ArrowUp" : "ArrowDown", bubbles: true, cancelable: true }));
  return true;
}

/** One instance's pointer capture (the latest started instance gets it). */
export type CapUser = { set: (el: Element) => void; release: (el: Element) => void; has: (el: Element) => boolean };
let capUsers: CapUser[] = [];
let capOrig: { set: Element["setPointerCapture"]; release: Element["releasePointerCapture"]; has: Element["hasPointerCapture"] } | null = null;

/**
 * The pointer-capture patch is shared: installed by the first instance,
 * restored when the last one stops, in whatever order they stop (the live
 * hub and the snip layer over a game can both run one; restoring per
 * instance left a dead instance's stub in place for the page's life).
 */
export function capUse(u: CapUser) {
  if (!capUsers.length) {
    const proto = Element.prototype;
    capOrig = { set: proto.setPointerCapture, release: proto.releasePointerCapture, has: proto.hasPointerCapture };
    const top = () => capUsers[capUsers.length - 1];
    proto.setPointerCapture = function (this: Element) {
      top()?.set(this);
    };
    proto.releasePointerCapture = function (this: Element) {
      top()?.release(this);
    };
    proto.hasPointerCapture = function (this: Element) {
      return top()?.has(this) ?? false;
    };
  }
  capUsers.push(u);
}

export function capDrop(u: CapUser) {
  const had = capUsers.length > 0;
  capUsers = capUsers.filter((x) => x !== u);
  if (had && !capUsers.length && capOrig) {
    const proto = Element.prototype;
    proto.setPointerCapture = capOrig.set;
    proto.releasePointerCapture = capOrig.release;
    proto.hasPointerCapture = capOrig.has;
    capOrig = null;
  }
}

export interface HubMouseHooks {
  /** A tooltip to show (null: none). */
  onTip: (tip: { text: string; x: number; y: number } | null) => void;
  /** A click in a field that needs typing (it cannot get the focus here). */
  onNeedsTyping?: (el: Element) => void;
  /** A click on a dropdown: the host shows its choices (HubSelectList); without it the click steps to the next one. */
  onSelect?: (el: HTMLSelectElement) => void;
}

export function startHubMouse(hooks: HubMouseHooks): { ready: Promise<void>; stop: () => void } {
  const { onTip, onNeedsTyping, onSelect } = hooks;
  let hovered: Element | null = null;
  let hoverMark: Element | null = null;
  let groups: Element[] = [];
  let active: Element | null = null;
  /** The widget pressed last (the one in use: its border is brighter). */
  let current: Element | null = null;
  let down: Element | null = null;
  let downAt = { x: 0, y: 0 };
  let captured: Element | null = null;
  let slider: HTMLInputElement | null = null;
  let buttons = 0;
  let clicks = 1;
  let cursor = "";
  let tipTimer = 0;
  let last = { x: 0, y: 0 };
  let moveFrame = 0;
  let pendingMove: { x: number; y: number } | null = null;

  // Drags call setPointerCapture: no real pointer is down, so it would throw.
  // Here it routes the moves and the release to that element instead (one
  // shared patch for every instance: see capUse).
  const cap: CapUser = {
    set: (el) => (captured = el),
    release: (el) => {
      if (captured === el) captured = null;
    },
    has: (el) => captured === el,
  };
  capUse(cap);

  const init = (x: number, y: number, b: number, extra: Partial<PointerEventInit> = {}): PointerEventInit => ({
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX: x,
    clientY: y,
    screenX: x,
    screenY: y,
    button: b,
    buttons,
    pointerId: 1,
    pointerType: "mouse",
    isPrimary: true,
    view: window,
    ...extra,
  });
  const fire = (el: Element, type: string, x: number, y: number, b = 0, extra: Partial<PointerEventInit> = {}) => {
    const Ctor = type.startsWith("pointer") ? PointerEvent : MouseEvent;
    return el.dispatchEvent(new Ctor(type, init(x, y, b, extra)));
  };

  const setCursor = (el: Element | null) => {
    const c = captured ? getComputedStyle(captured).cursor : el ? getComputedStyle(el).cursor : "default";
    const kind = CURSORS.has(c) ? c : "default";
    if (kind !== cursor) {
      cursor = kind;
      void lastshot.snipLiveCursor(kind).catch(() => undefined);
    }
  };

  const setHover = (el: Element | null, x: number, y: number) => {
    if (el === hovered) return;
    const prev = hovered;
    hovered = el;
    if (prev) {
      fire(prev, "pointerout", x, y, 0, { relatedTarget: el });
      fire(prev, "mouseout", x, y, 0, { relatedTarget: el });
      for (let e: Element | null = prev; e && !(el && e.contains(el)); e = e.parentElement) {
        fire(e, "pointerleave", x, y, 0, { bubbles: false, relatedTarget: el });
        fire(e, "mouseleave", x, y, 0, { bubbles: false, relatedTarget: el });
      }
    }
    if (el) {
      fire(el, "pointerover", x, y, 0, { relatedTarget: prev });
      fire(el, "mouseover", x, y, 0, { relatedTarget: prev });
      const entered: Element[] = [];
      for (let e: Element | null = el; e && !(prev && e.contains(prev)); e = e.parentElement) entered.unshift(e);
      for (const e of entered) {
        fire(e, "pointerenter", x, y, 0, { bubbles: false, relatedTarget: prev });
        fire(e, "mouseenter", x, y, 0, { bubbles: false, relatedTarget: prev });
      }
    }
    // The hover look and the tooltip: on the clickable thing under the mouse.
    const mark = el?.closest(CLICKABLE) ?? null;
    if (mark !== hoverMark) {
      hoverMark?.removeAttribute("data-hub-hover");
      hoverMark = mark;
      mark?.setAttribute("data-hub-hover", "");
    }
    // Tailwind's group-hover: every .group around the mouse.
    const now: Element[] = [];
    for (let e = el?.closest(".group") ?? null; e; e = e.parentElement?.closest(".group") ?? null) now.push(e);
    for (const g of groups) if (!now.includes(g)) g.removeAttribute("data-hub-group");
    for (const g of now) g.setAttribute("data-hub-group", "");
    groups = now;
    window.clearTimeout(tipTimer);
    onTip(null);
    const titled = el?.closest("[title]");
    const text = titled?.getAttribute("title");
    if (text && buttons === 0) tipTimer = window.setTimeout(() => onTip({ text, x: last.x, y: last.y }), 450);
    setCursor(el);
  };

  const scrollable = (el: Element | null, d: number, horizontal: boolean): Element | null => {
    for (let e = el; e && e !== document.documentElement; e = e.parentElement) {
      const s = getComputedStyle(e);
      if (horizontal) {
        if ((s.overflowX === "auto" || s.overflowX === "scroll") && e.scrollWidth > e.clientWidth) {
          if ((d > 0 && e.scrollLeft + e.clientWidth < e.scrollWidth) || (d < 0 && e.scrollLeft > 0)) return e;
        }
      } else if ((s.overflowY === "auto" || s.overflowY === "scroll") && e.scrollHeight > e.clientHeight) {
        if ((d > 0 && e.scrollTop + e.clientHeight < e.scrollHeight) || (d < 0 && e.scrollTop > 0)) return e;
      }
    }
    return null;
  };

  const setActive = (el: Element | null) => {
    active?.removeAttribute("data-hub-active");
    active = el;
    el?.setAttribute("data-hub-active", "");
  };

  const doMove = (x: number, y: number) => {
    const at = document.elementFromPoint(x, y);
    setHover(at, x, y);
    const target = captured ?? at;
    if (slider) setFieldValue(slider, rangeValueAt(slider, x));
    if (target) {
      fire(target, "pointermove", x, y);
      fire(target, "mousemove", x, y);
    }
  };
  const flushMove = () => {
    if (moveFrame) cancelAnimationFrame(moveFrame);
    moveFrame = 0;
    const m = pendingMove;
    pendingMove = null;
    if (m) doMove(m.x, m.y);
  };

  const handle = (ev: HubMouseEv) => {
    const r = window.devicePixelRatio || 1;
    const x = ev.x / r;
    const y = ev.y / r;
    last = { x, y };
    if (ev.t === "move") {
      // Once per frame: hit tests and styles are not redone for every move.
      pendingMove = { x, y };
      if (!moveFrame) moveFrame = requestAnimationFrame(() => {
        moveFrame = 0;
        flushMove();
      });
      return;
    }
    flushMove();
    const at = ev.t === "leave" ? null : document.elementFromPoint(x, y);
    switch (ev.t) {
      case "leave":
        if (!captured && buttons === 0) setHover(null, x, y);
        break;
      case "down": {
        if (!at) break;
        buttons |= ev.b === 0 ? 1 : ev.b === 2 ? 2 : 4;
        clicks = ev.n === 2 ? 2 : 1;
        down = at;
        downAt = { x, y };
        window.clearTimeout(tipTimer);
        onTip(null);
        const ok = fire(at, "pointerdown", x, y, ev.b, { detail: clicks } as PointerEventInit);
        fire(at, "mousedown", x, y, ev.b, { detail: clicks } as PointerEventInit);
        const widget = at.closest('[role="group"][aria-label$=" panel"]');
        if (widget !== current) {
          current?.removeAttribute("data-hub-current");
          current = widget;
          widget?.setAttribute("data-hub-current", "");
        }
        if (ev.b === 0) {
          setActive(at.closest(CLICKABLE));
          const range = at.closest('input[type="range"]') as HTMLInputElement | null;
          if (ok && range && !range.disabled) {
            slider = range;
            setFieldValue(range, rangeValueAt(range, x));
          }
        }
        break;
      }
      case "up": {
        buttons &= ~(ev.b === 0 ? 1 : ev.b === 2 ? 2 : 4);
        const t = captured ?? at;
        if (t) {
          fire(t, "pointerup", x, y, ev.b, { detail: clicks } as PointerEventInit);
          fire(t, "mouseup", x, y, ev.b, { detail: clicks } as PointerEventInit);
        }
        // A real release ends a pointer capture with lostpointercapture (drags that end on it rely on it).
        const lost = captured;
        captured = null;
        if (lost) lost.dispatchEvent(new PointerEvent("lostpointercapture", init(x, y, ev.b, { bubbles: true })));
        const wasSlider = slider;
        slider = null;
        setActive(null);
        // A click: the press and the release on the same element (or inside
        // it), and not a drag that came back (4 px of slack).
        const moved = Math.hypot(x - downAt.x, y - downAt.y) > 4;
        if (at && down && !wasSlider && (down === at || down.contains(at) || at.contains(down)) && !(moved && down !== at)) {
          const el = down.contains(at) ? at : down;
          if (ev.b === 0 && el.closest("[data-needs-keys]")) {
            // A shortcut recorder waits for a key press, and none can reach the hub over a game.
            onNeedsTyping?.(el);
          } else if (ev.b === 0) {
            const ctl = el.closest("input, select, textarea") as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null;
            if (ctl instanceof HTMLInputElement && (ctl.type === "checkbox" || ctl.type === "radio")) ctl.click();
            else if (ctl instanceof HTMLSelectElement) {
              // Its native list needs the focus: the host's own list, else a
              // click steps to the next choice (the wheel steps both ways).
              if (!ctl.disabled && ctl.options.length) {
                if (onSelect) onSelect(ctl);
                else setFieldValue(ctl, ctl.options[(ctl.selectedIndex + 1) % ctl.options.length].value);
              }
            } else if (ctl && !ctl.disabled && (ctl instanceof HTMLTextAreaElement || TYPED.has(ctl.type) || ctl.type === "number")) {
              fire(el, "click", x, y, 0, { detail: clicks } as PointerEventInit);
              onNeedsTyping?.(ctl);
            } else if (!(el as HTMLElement).isContentEditable) fire(el, "click", x, y, 0, { detail: clicks } as PointerEventInit);
            else onNeedsTyping?.(el);
            if (clicks === 2) fire(el, "dblclick", x, y, 0, { detail: 2 } as PointerEventInit);
          } else if (ev.b === 2) fire(el, "contextmenu", x, y, 2);
          else fire(el, "auxclick", x, y, 1);
        } else if (wasSlider) {
          if (clicks === 2) fire(wasSlider, "dblclick", x, y, 0, { detail: 2 } as PointerEventInit);
        }
        down = null;
        // Where the mouse is now (a drag may have ended over something else).
        setHover(at, x, y);
        break;
      }
      case "wheel":
      case "hwheel": {
        if (!at) break;
        const horizontal = ev.t === "hwheel";
        // Windows: + is away from the user (up) or to the right; the page's
        // deltaY is + down, its deltaX + right.
        const d = horizontal ? ev.d : -ev.d;
        const ok = at.dispatchEvent(
          new WheelEvent("wheel", { bubbles: true, cancelable: true, clientX: x, clientY: y, deltaX: horizontal ? d : 0, deltaY: horizontal ? 0 : d, deltaMode: 0 }),
        );
        if (!ok) break;
        const field = at.closest("select, input");
        if (!horizontal && field && stepField(field, ev.d > 0)) break;
        if (!horizontal && stepSlider(at, ev.d > 0)) break;
        const box = scrollable(at, d, horizontal);
        if (box) box.scrollBy(horizontal ? { left: (d / 120) * 60 } : { top: (d / 120) * 60 });
        break;
      }
    }
  };
  const off = lastshot.onHubMouse(handle);
  // The e2e probe drives the hub exactly as the input window does (progress/proof-hubmouse).
  const w = window as unknown as { __lastshotHubMouse?: (ev: HubMouseEv) => void };
  w.__lastshotHubMouse = handle;

  return {
    ready: off.then(() => undefined),
    stop: () => {
      void off.then((f) => f());
      if (moveFrame) cancelAnimationFrame(moveFrame);
      window.clearTimeout(tipTimer);
      hoverMark?.removeAttribute("data-hub-hover");
      for (const g of groups) g.removeAttribute("data-hub-group");
      current?.removeAttribute("data-hub-current");
      setActive(null);
      capDrop(cap);
      if (w.__lastshotHubMouse === handle) delete w.__lastshotHubMouse;
    },
  };
}

/**
 * Where the live hub is on screen: its widgets, bars, open menus and notes.
 * Over a game a press there is the hub's (the game never gets it); anywhere
 * else it is the game's. Physical client px (left, top, right, bottom), a
 * little wider than each box (its resize edges).
 */
export const HUB_AREA_SELECTOR =
  '[data-kind="widget"],[data-testid="hub-topbar"],[data-testid="hub-note"],[data-esc-layer],[role="menu"],[role="dialog"],[role="listbox"],[data-testid="live-hub-wheel-tip"],[data-hub-area]';

export function areasOf(boxes: { left: number; top: number; right: number; bottom: number }[], ratio: number, pad = 6): [number, number, number, number][] {
  const out: [number, number, number, number][] = [];
  for (const b of boxes) {
    if (b.right - b.left < 1 || b.bottom - b.top < 1) continue;
    out.push([Math.floor((b.left - pad) * ratio), Math.floor((b.top - pad) * ratio), Math.ceil((b.right + pad) * ratio), Math.ceil((b.bottom + pad) * ratio)]);
  }
  return out;
}

export function hubAreas(): [number, number, number, number][] {
  const boxes = Array.from(document.querySelectorAll<HTMLElement>(HUB_AREA_SELECTOR), (el) => el.getBoundingClientRect());
  return areasOf(boxes, window.devicePixelRatio || 1);
}

/**
 * Keeps the app told where the hub is: now, every 250 ms when it changed,
 * and right after each press and release (a menu that opened). `ready`
 * resolves once the first areas are in (before the hub shows).
 */
export function watchHubAreas(send: (areas: [number, number, number, number][]) => Promise<void>): { ready: Promise<void>; stop: () => void } {
  let last = "";
  let alive = true;
  const push = () => {
    if (!alive) return Promise.resolve();
    const a = hubAreas();
    const key = JSON.stringify(a);
    if (key === last) return Promise.resolve();
    last = key;
    return send(a).catch(() => undefined);
  };
  const timer = window.setInterval(() => void push(), 250);
  const soon = () => requestAnimationFrame(() => void push());
  const off = lastshot.onHubMouse((e) => {
    if (e.t === "down" || e.t === "up") soon();
  });
  // Painted first (the widgets have their places), then measured.
  // A hidden or occluded window runs no animation frames: measured after
  // 300 ms then, so the hub never waits for the open watch to give up.
  const ready = new Promise<void>((res) => {
    let done = false;
    const go = () => {
      if (done) return;
      done = true;
      void push().then(res);
    };
    requestAnimationFrame(go);
    window.setTimeout(go, 300);
  });
  return {
    ready,
    stop: () => {
      alive = false;
      window.clearInterval(timer);
      void off.then((f) => f());
    },
  };
}
