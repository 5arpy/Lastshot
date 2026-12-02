/**
 * The markup controller: the objects on a picture, their history (the app's
 * undo tree), the selection, the tool, the style (remembered per tool), and
 * every verb on objects (group, align, distribute, order, copy and paste
 * between pictures...). A host (the picture editor today, Notes and the
 * board later) gives it the picture's size and draws what it holds with
 * draw.ts; AnnotationLayer turns the pointer into its edits.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { type Scope, getScope, releaseScope, setFocusScope } from "../lib/history/scope";
import { useScopeVersion } from "../lib/history/panel";
import { type PictureOps, NO_OPS } from "./scene";
import {
  type Shape,
  type Style,
  type Tool,
  DEFAULT_STYLE,
  align as alignShapes,
  distribute as distributeShapes,
  flip as flipShape,
  followBinds,
  groupShapes,
  moveBy,
  reorder,
  rotateBy,
  ungroupShapes,
  withGroups,
} from "./shapes";
import { cleanToolStyles } from "./toolStyle";
import { copyShapes, placePaste } from "./clipboard";

export interface MarkupState {
  shapes: Shape[];
  ops: PictureOps;
}

const STYLE_KEY = "lastshot.markup.style";
const TOOL_STYLE_KEY = "lastshot.markup.toolStyle";
const PER_TOOL: (keyof Style)[] = ["color", "fill", "width", "opacity", "size", "dash", "dot", "sketch", "hatch", "radius", "line", "font", "stepFmt", "head", "double"];

function loadStyle(): Style {
  try {
    const v = localStorage.getItem(STYLE_KEY);
    return v ? { ...DEFAULT_STYLE, ...(JSON.parse(v) as Partial<Style>) } : DEFAULT_STYLE;
  } catch {
    return DEFAULT_STYLE;
  }
}
function readToolStyles(): Record<string, Partial<Style>> {
  try {
    return cleanToolStyles(JSON.parse(localStorage.getItem(TOOL_STYLE_KEY) ?? "{}"));
  } catch {
    return {};
  }
}

export type Phase = "live" | "end" | "once";

export function useMarkup(o: { scopeId: string; title: string; initial: MarkupState; frame: { w: number; h: number } }) {
  const hist = useRef<Scope<MarkupState>>(null as unknown as Scope<MarkupState>);
  if (!hist.current || hist.current.id !== o.scopeId) hist.current = getScope<MarkupState>(o.scopeId, { title: o.title, kind: "state", group: "Pictures", rootState: o.initial });
  useScopeVersion(hist.current);
  useEffect(() => {
    setFocusScope(o.scopeId);
    return () => releaseScope(o.scopeId);
  }, [o.scopeId]);

  const [state, setStateRaw] = useState<MarkupState>(o.initial);
  const stateRef = useRef(state);
  const [selected, setSelected] = useState<string[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [tool, setToolRaw] = useState<Tool>("select");
  const toolRef = useRef<Tool>("select");
  toolRef.current = tool;
  const [style, setStyleRaw] = useState<Style>(loadStyle);
  const gesture = useRef<MarkupState | null>(null);
  /** Saved state (the last save): unsaved changes = anything else. */
  const [savedAt, setSavedAt] = useState<MarkupState>(o.initial);
  const frameRef = useRef(o.frame);
  frameRef.current = o.frame;

  const put = (next: MarkupState) => {
    stateRef.current = next;
    setStateRaw(next);
  };

  // A new picture (scope) starts from its own first state.
  useEffect(() => {
    put(o.initial);
    setSavedAt(o.initial);
    setSelected([]);
    setEditing(null);
    gesture.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [o.scopeId]);

  useEffect(
    () =>
      hist.current.attach((st) => {
        gesture.current = null;
        put(st);
        setSelected((ids) => ids.filter((id) => st.shapes.some((s) => s.id === id)));
        setEditing(null);
      }),
    [o.scopeId],
  );

  /** A change: "live" while dragging (no step yet), "end" closes the drag's one step, "once" is a step by itself. */
  const commit = useCallback((next: MarkupState, phase: Phase, label: string) => {
    const cur = stateRef.current;
    if (phase === "live") {
      if (!gesture.current) gesture.current = cur;
    } else if (phase === "end") {
      const before = gesture.current ?? cur;
      gesture.current = null;
      if (before !== next) hist.current.record(before, next, label);
    } else hist.current.record(cur, next, label);
    put(next);
  }, []);
  const setShapes = useCallback((shapes: Shape[], phase: Phase, label: string) => commit({ ...stateRef.current, shapes }, phase, label), [commit]);
  /** Esc during a drag: back to how it was, no step. */
  const revert = useCallback(() => {
    if (!gesture.current) return;
    put(gesture.current);
    gesture.current = null;
  }, []);

  const undo = useCallback(() => void hist.current.undo(), []);
  const redo = useCallback(() => void hist.current.redo(), []);

  // ------------------------------------------------------------ tool and style
  const setTool = useCallback((t: Tool) => {
    setToolRaw(t);
    if (t !== "select") {
      setEditing(null);
      const mine = readToolStyles()[t];
      if (mine && Object.keys(mine).length) setStyleRaw((st) => ({ ...st, ...mine }));
    }
  }, []);
  const setStyle = useCallback((p: Partial<Style>) => {
    setStyleRaw((st) => {
      const next = { ...st, ...p };
      try {
        localStorage.setItem(STYLE_KEY, JSON.stringify(next));
        const t = toolRef.current;
        if (t !== "select" && t !== "emoji" && t !== "eraser" && t !== "eyedropper") {
          const all = readToolStyles();
          const mine: Partial<Style> = { ...all[t] };
          for (const k of PER_TOOL) if (k in p) (mine as Record<string, unknown>)[k] = p[k];
          all[t] = mine;
          localStorage.setItem(TOOL_STYLE_KEY, JSON.stringify(all));
        }
      } catch {
        /* private mode */
      }
      return next;
    });
  }, []);

  // ------------------------------------------------------------ verbs on the selection
  const pickedShapes = () => {
    const ids = new Set(selected);
    return stateRef.current.shapes.filter((s) => ids.has(s.id));
  };
  /** Changes the selected objects (unlocked ones); tied lines follow. */
  const edit = (fn: (s: Shape) => Shape, label: string) => {
    if (!selected.length) return false;
    const ids = new Set(selected);
    const all = stateRef.current.shapes;
    const changed = all.filter((s) => ids.has(s.id) && !s.locked).map(fn);
    if (!changed.length) return false;
    const by = new Map([...changed, ...followBinds(all, changed)].map((s) => [s.id, s]));
    setShapes(
      all.map((s) => by.get(s.id) ?? s),
      "once",
      label,
    );
    return true;
  };
  const patch = (fn: (s: Shape) => Partial<Shape>, phase: Phase, label: string) => {
    const ids = new Set(selected);
    setShapes(
      stateRef.current.shapes.map((s) => (ids.has(s.id) && !s.locked ? { ...s, ...fn(s) } : s)),
      phase,
      label,
    );
  };
  const del = () => {
    const ids = new Set(selected.filter((id) => !stateRef.current.shapes.find((s) => s.id === id)?.locked));
    if (!ids.size) return;
    setShapes(
      stateRef.current.shapes.filter((s) => !ids.has(s.id)),
      "once",
      "Delete",
    );
    setSelected([]);
  };
  const add = (list: Shape[], label: string) => {
    if (!list.length) return;
    setShapes([...stateRef.current.shapes, ...list], "once", label);
    setSelected(list.map((s) => s.id));
  };
  const duplicate = () => {
    const list = pickedShapes();
    if (!list.length) return;
    add(placePaste(list, frameRef.current, stateRef.current.shapes), "Duplicate");
  };
  const selectAll = () => setSelected(stateRef.current.shapes.filter((s) => !s.hidden).map((s) => s.id));
  const group = () => {
    const next = groupShapes(stateRef.current.shapes, selected);
    if (next !== stateRef.current.shapes) setShapes(next, "once", "Group");
  };
  const ungroup = () => setShapes(ungroupShapes(stateRef.current.shapes, selected), "once", "Ungroup");
  const alignTo = (how: "left" | "centre" | "right" | "top" | "middle" | "bottom") => {
    const moved = alignShapes(pickedShapes().filter((s) => !s.locked), how, frameRef.current);
    const by = new Map([...moved, ...followBinds(stateRef.current.shapes, moved)].map((s) => [s.id, s]));
    setShapes(
      stateRef.current.shapes.map((s) => by.get(s.id) ?? s),
      "once",
      "Align",
    );
  };
  const distribute = (axis: "x" | "y") => {
    const list = pickedShapes().filter((s) => !s.locked);
    if (list.length < 3) return;
    const moved = distributeShapes(list, axis);
    const by = new Map([...moved, ...followBinds(stateRef.current.shapes, moved)].map((s) => [s.id, s]));
    setShapes(
      stateRef.current.shapes.map((s) => by.get(s.id) ?? s),
      "once",
      "Distribute",
    );
  };
  const order = (dir: number) => setShapes(reorder(stateRef.current.shapes, new Set(withGroups(stateRef.current.shapes, selected)), dir), "once", "Order");
  const lock = () => {
    const list = pickedShapes();
    const on = !list.every((s) => s.locked);
    const ids = new Set(selected);
    setShapes(
      stateRef.current.shapes.map((s) => (ids.has(s.id) ? { ...s, locked: on } : s)),
      "once",
      on ? "Lock" : "Unlock",
    );
  };
  const nudge = (dx: number, dy: number) => edit((s) => moveBy(s, dx, dy), "Nudge");
  const rotate = (deg: number) => edit((s) => rotateBy(s, deg), "Turn");
  const flip = (axis: "x" | "y") => edit((s) => flipShape(s, axis), "Flip");

  // ------------------------------------------------------------ clipboard of objects
  const copyObjects = async () => copyShapes(pickedShapes());
  const cutObjects = async () => {
    if (await copyShapes(pickedShapes())) del();
  };
  const paste = (list: Shape[], at?: [number, number] | null) => add(placePaste(list, frameRef.current, stateRef.current.shapes, at), "Paste");

  const setOps = useCallback((next: MarkupState, label: string) => commit(next, "once", label), [commit]);

  return {
    state,
    stateRef,
    shapes: state.shapes,
    ops: state.ops ?? NO_OPS,
    scope: hist.current,
    selected,
    setSelected,
    editing,
    setEditing,
    tool,
    setTool,
    style,
    setStyle,
    commit,
    setShapes,
    setOps,
    revert,
    undo,
    redo,
    patch,
    edit,
    del,
    add,
    duplicate,
    selectAll,
    group,
    ungroup,
    alignTo,
    distribute,
    order,
    lock,
    nudge,
    rotate,
    flip,
    copyObjects,
    cutObjects,
    paste,
    dirty: state !== savedAt && (state.shapes !== savedAt.shapes || state.ops !== savedAt.ops),
    markSaved: () => setSavedAt(stateRef.current),
  };
}

export type Markup = ReturnType<typeof useMarkup>;
