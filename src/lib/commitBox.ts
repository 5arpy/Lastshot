/**
 * One way every box ends (card app-keys-after-click T7): a type box on a value control, a name
 * box, a field in a form. A box built on `useCommitBox` behaves the same everywhere:
 *
 *   Enter        commits a valid value; an invalid one is refused: the box stays, the text is
 *                selected and the reason shows beside it (`data-commit-note`).
 *   Esc (1st)    puts the old value back and frees the keys (the box lets go of the focus);
 *                Esc never reaches a popup or panel from inside a box.
 *   Esc (2nd)    the box no longer has the focus, so it goes to the top layer (the popup, panel).
 *   Tab, click   commits a valid value; an invalid one puts the old value back and says why.
 *   Alt+Tab      (the window loses focus) commits nothing: the box stays with its text.
 *   unmount      (a tab or popup closed under it) commits a valid changed value, never drops it.
 *
 * Focus taken from the box by code just after it opened (a menu giving focus back to its
 * opener, W5) is taken back: only the user's own click or Tab ends a box.
 */
import { useEffect, useRef, useState, type ChangeEvent, type FocusEvent, type KeyboardEvent } from "react";
import { focusAfterEdit } from "./keyFocus";

export type Parsed<T> = { ok: true; value: T } | { ok: false; why: string };

export interface CommitBoxOpts<T> {
  /** The committed value as text: what the box starts from and what Esc puts back. */
  value: string;
  /** Reads the text; `why` is said beside the box. */
  parse: (text: string) => Parsed<T>;
  /** Takes a valid value (only when the text changed, unless `always`). */
  commit: (value: T, text: string) => void;
  /** Where the reason is shown; default: the hook's own `note` (render it with `noteProps`). */
  note?: (why: string | null, stay: boolean) => void;
  /** A box that closes when it ends (a type box): told how it ended, after the commit. */
  onEnd?: (how: "commit" | "restore") => void;
  /** Commit even when the text is the same as `value` (a type box always ends with a commit). */
  always?: boolean;
  /** A many-line box: Enter is a new line, Ctrl+Enter commits. */
  multiline?: boolean;
  /** Where the keys go when the box ends (default: the surface, by the key owner's rules). */
  returnTo?: () => HTMLElement | null;
}

/** How long after it opens a box takes its focus back from code (a closing menu). */
const CLAIM_MS = 500;
/** How long the reason stays beside the box after the box ended. */
const NOTE_MS = 2600;

/** Is a key event part of an IME composition (never an Enter or Esc of ours)? */
const composing = (e: KeyboardEvent<HTMLElement>): boolean => e.nativeEvent.isComposing || e.keyCode === 229;

export function useCommitBox<T>(o: CommitBoxOpts<T>) {
  const [text, setText] = useState(o.value);
  const [ownNote, setOwnNote] = useState<string | null>(null);
  const latest = useRef(o);
  latest.current = o;
  const textRef = useRef(text);
  textRef.current = text;
  const ended = useRef(false);
  const opened = useRef(performance.now());
  const userMoved = useRef(false);
  const el = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const noteTimer = useRef<number | undefined>(undefined);
  /** A reason is showing (own or the host's): typing takes it away. */
  const noted = useRef(false);

  // A new committed value from outside (another control changed it) shows when the box is not being typed in.
  useEffect(() => {
    if (document.activeElement !== el.current) setText(o.value);
  }, [o.value]);

  const say = (why: string | null, stay = false) => {
    window.clearTimeout(noteTimer.current);
    noted.current = !!why;
    if (latest.current.note) latest.current.note(why, stay);
    else {
      setOwnNote(why);
      if (why && !stay) noteTimer.current = window.setTimeout(() => setOwnNote(null), NOTE_MS);
    }
  };
  const release = () => {
    const to = latest.current.returnTo?.() ?? null;
    if (to) focusAfterEdit(to);
    else el.current?.blur();
  };
  /** Ends the box with the text: commit (valid) or restore (invalid, said why). */
  const finish = (t: string, how: "enter" | "leave"): boolean => {
    const { parse, commit, value, always, onEnd } = latest.current;
    if (!always && t === value) {
      ended.current = !!onEnd;
      say(null);
      onEnd?.("commit");
      return true;
    }
    const r = parse(t);
    if (!r.ok) {
      say(r.why, how === "enter");
      if (how === "enter") {
        el.current?.select();
        return false;
      }
      ended.current = !!onEnd;
      setText(value);
      onEnd?.("restore");
      return true;
    }
    ended.current = !!onEnd;
    say(null);
    commit(r.value, t);
    onEnd?.("commit");
    return true;
  };

  // Unmounted under a changed text (a tab or popup closed): a valid value is kept, never dropped.
  useEffect(
    () => () => {
      window.clearTimeout(noteTimer.current);
      const { parse, commit, value } = latest.current;
      if (ended.current || textRef.current === value) return;
      const r = parse(textRef.current);
      if (r.ok) commit(r.value, textRef.current);
    },
    [],
  );

  // Only the user's own click or key ends a box; focus moved by code right after it opened is taken back.
  useEffect(() => {
    const mark = () => (userMoved.current = true);
    window.addEventListener("pointerdown", mark, true);
    return () => window.removeEventListener("pointerdown", mark, true);
  }, []);

  const props = {
    value: text,
    "data-commit-box": "",
    "data-commit-dirty": text !== o.value ? "" : undefined, // typed text not yet committed: Ctrl+Z is the box's own (keyFocus.ts); untouched text lets Ctrl+Z step the value back
    "aria-invalid": ownNote ? true : undefined,
    ref: (e: HTMLInputElement | HTMLTextAreaElement | null) => {
      if (e && el.current !== e) opened.current = performance.now();
      el.current = e;
    },
    onChange: (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      setText(e.target.value);
      ended.current = false;
      if (noted.current) say(null);
    },
    onFocus: () => {
      ended.current = false;
    },
    onKeyDown: (e: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      // The box keeps its typing keys; a surface or list never sees them.
      e.stopPropagation();
      if (composing(e)) return;
      if (e.key === "Tab") userMoved.current = true;
      if (e.key !== "Enter" && e.key !== "Escape") return;
      // A many-line box (a note) takes Enter as a new line; Ctrl+Enter commits it.
      if (e.key === "Enter" && latest.current.multiline && !e.ctrlKey) return;
      // Enter and Esc end the box and stop there: no window listener (a list's Enter, a popup's Esc) sees them.
      e.preventDefault();
      e.nativeEvent.stopPropagation();
      e.nativeEvent.stopImmediatePropagation();
      if (e.key === "Enter") {
        if (finish(e.currentTarget.value, "enter")) release();
        return;
      }
      // Esc 1: the old value back, the keys back to the surface. Esc 2 then reaches the layer.
      ended.current = true;
      setText(latest.current.value);
      say(null);
      latest.current.onEnd?.("restore");
      release();
    },
    onBlur: (e: FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      if (ended.current) return;
      // Alt+Tab away is not "done": the box keeps its text (T6).
      if (!document.hasFocus()) return;
      const box = e.currentTarget;
      if (!userMoved.current && performance.now() - opened.current < CLAIM_MS) {
        requestAnimationFrame(() => box.isConnected && box.focus({ preventScroll: true }));
        return;
      }
      finish(box.value, "leave");
    },
  };
  /** Spread on the element that shows the reason beside the box. */
  const note = latest.current.note ? null : ownNote;
  const noteProps = { role: "status" as const, "data-commit-note": "", "aria-live": "polite" as const };
  return { text, setText, note, props, noteProps };
}

// ------------------------------------------------------------------ placement (card T21)

/** What a box's note or a floating box must never cover: anything the user can click or type in. */
const OWN_CONTROL = 'button,a[href],input,select,textarea,[role=slider],[role=spinbutton],[role=button],[role=tab],[role=switch],[role=checkbox],[role=radio],[role=menuitem],[role=option],[role=treeitem],[role=row]';
const CONTROL = OWN_CONTROL + ',[tabindex]:not([tabindex="-1"])';
/** A list or pane that takes focus only to hold its rows: its rows count, its empty space does not. */
const holder = (c: Element): boolean => !c.matches(OWN_CONTROL) && !!c.querySelector(CONTROL);
export type Side = "right" | "left" | "below" | "above";
const GAP = 4;
const EDGE = 4;

export interface Area {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** The part of the window `el` can show in: the window cut by every parent that clips (overflow not visible). */
export function visibleArea(el: Element): Area {
  const v: Area = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    const cs = getComputedStyle(p);
    if (cs.position === "fixed" && p !== el.parentElement) break;
    if (cs.overflowX === "visible" && cs.overflowY === "visible") continue;
    const r = p.getBoundingClientRect();
    if (cs.overflowX !== "visible") (v.left = Math.max(v.left, r.left)), (v.right = Math.min(v.right, r.right));
    if (cs.overflowY !== "visible") (v.top = Math.max(v.top, r.top)), (v.bottom = Math.min(v.bottom, r.bottom));
  }
  return v;
}

/** How a note lines up with its anchor along the side: centred, at its start (left or top) or at its end. */
export type Align = "center" | "start" | "end";

/** The spot for a w x h box beside `a` on one side, lined up by `align` and kept inside `area` (the window by default) along the other axis. */
export function spotBeside(a: DOMRect, w: number, h: number, side: Side, area: Area = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }, align: Align = "center"): { x: number; y: number; inside: boolean } {
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
  const L = area.left + EDGE;
  const T = area.top + EDGE;
  const R = area.right - EDGE;
  const B = area.bottom - EDGE;
  let x: number;
  let y: number;
  if (side === "right" || side === "left") {
    x = side === "right" ? a.right + GAP : a.left - GAP - w;
    y = clamp(align === "start" ? a.top : align === "end" ? a.bottom - h : a.top + (a.height - h) / 2, T, B - h);
  } else {
    x = clamp(align === "start" ? a.left : align === "end" ? a.right - w : a.left + (a.width - w) / 2, L, R - w);
    y = side === "below" ? a.bottom + GAP : a.top - GAP - h;
  }
  return { x, y, inside: x >= L - 0.5 && y >= T - 0.5 && x + w <= R + 0.5 && y + h <= B + 0.5 };
}

/** How far past its anchor a note may step to clear a control. */
// 112: under a player with quick edit on, the bar, the edit row and the seek bar stack about 80 px of controls over the box.
const SLIDE = 112;
/** The anchor's rect pushed `d` px further out on `side` (a note then sits that far from it). */
const grow = (a: DOMRect, side: Side, d: number): DOMRect => (d ? new DOMRect(side === "left" ? a.left - d : a.left, side === "above" ? a.top - d : a.top, a.width + (side === "left" || side === "right" ? d : 0), a.height + (side === "above" || side === "below" ? d : 0)) : a);

/** The part of a control that shows: its rect cut by the window and every parent that clips it (a row scrolled out of its list shows nothing). */
const seen = (c: Element): Area => {
  const b = c.getBoundingClientRect();
  const v = visibleArea(c);
  return { left: Math.max(b.left, v.left), top: Math.max(b.top, v.top), right: Math.min(b.right, v.right), bottom: Math.min(b.bottom, v.bottom) };
};

const hits = (r:{ left: number; top: number; right: number; bottom: number }, x: number, y: number, w: number, h: number) => r.right > x && r.left < x + w && r.bottom > y && r.top < y + h;

/**
 * Puts `el` (a box's note, or a floating box) beside `anchor`: the first of `sides` that stays inside the
 * window and covers no control (other than the anchor's own), else the side that covers the fewest. It
 * moves the element with a translate, so it works inside any positioned parent. Returns the side used.
 */
export function placeBeside(el: HTMLElement, anchor: Element, sides: Side[] = ["right", "left", "below", "above"]): Side {
  el.style.transform = "none";
  el.style.translate = "none";
  const r = el.getBoundingClientRect();
  const a = anchor.getBoundingClientRect();
  const area = visibleArea(el);
  // The anchor's own slot (a readout under its box) is no other control; the control itself is.
  const own = anchor.closest("[data-value-slot]") ?? anchor;
  const others = [...document.querySelectorAll<HTMLElement>(CONTROL)].filter((c) => !el.contains(c) && !own.contains(c) && !c.contains(anchor) && !c.contains(el) && c.getClientRects().length > 0 && c.getAttribute("role") !== "separator" && !holder(c)).map(seen).filter((b) => b.right > b.left && b.bottom > b.top);
  let best: { side: Side; x: number; y: number; score: number } | null = null;
  // Right beside the anchor first; when that covers a control (the seek bar over a player's bar), the note steps further
  // out on the same side, at most SLIDE px, so it clears the control instead of sitting on it (card T21, W10).
  sides.forEach((side, i) => {
    // Lined up centred first, then by its start or end (clear of a divider that runs beside the anchor).
    (["center", "start", "end"] as const).forEach((align, j) => {
      for (let d = 0; d <= SLIDE; d += 4) {
        const s = spotBeside(grow(a, side, d), r.width, r.height, side, area, align);
        const covered = others.filter((b) => hits(b, s.x, s.y, r.width, r.height)).length;
        const score = (s.inside ? 0 : 10000) + covered * 1000 + d + 2 * j + i;
        if (!best || score < best.score) best = { side, x: s.x, y: s.y, score };
        if (!covered || !s.inside) break;
      }
    });
  });
  const b = best as unknown as { side: Side; x: number; y: number };
  el.style.transform = `translate(${Math.round(b.x - r.left)}px, ${Math.round(b.y - r.top)}px)`;
  el.setAttribute("data-placed", b.side);
  return b.side;
}
