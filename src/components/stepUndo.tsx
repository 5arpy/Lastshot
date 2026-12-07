/**
 * A Settings row's switch, pick or colour is one named step in its tab's history, and its right-click menu
 * has "Undo change" (card app-keys-after-click T13, T17: the same as a slider, knob and number box).
 * Only inside a Settings row (`[data-setting-row]`): a control in the editor or the markup keeps its host's undo.
 * The step is recorded before the host gets the change, so the save it causes pairs with it (ops.ts pairWithValue)
 * and N changes stay N steps. Its key is the row plus the control's name, so it finds its control again after a remount.
 */
import {
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import PopMenu from "./PopMenu";
import { scopeHere } from "../lib/history/scope";
import {
  bindValue,
  canUndoChangeOf,
  recordChange,
  undoChangeLabel,
  undoChangeOf,
} from "../lib/history/record";

export interface StepUndo<T> {
  /** Runs the host's change and makes sure it is one step: a host that records its own step (a store row) keeps it and "Undo change" takes that step; else it is recorded here (and the save it causes pairs with it). No-op outside a Settings row. */
  around: (from: T, to: T, go: () => void) => void;
  /** The control's `onContextMenu`: opens "Undo change" beside the pointer (outside a Settings row the native menu stays). */
  onContextMenu: (e: MouseEvent) => void;
  /** The menu while it is open (render it next to the control). */
  menu: ReactNode;
}

/** The key of a row control's steps: the row's page and name, the kind and the control's name. */
export function rowStepKey(
  el: Element | null,
  kind: string,
  name: string,
): string | undefined {
  const row = el?.closest<HTMLElement>("[data-setting-row]");
  return row
    ? `${kind}:${row.dataset.cat ?? ""}:${row.dataset.row ?? ""}:${name}`
    : undefined;
}

export function useStepUndo<T>(o: {
  kind: string;
  name: string;
  root: RefObject<Element | null>;
  apply: (v: T) => void;
  show?: (v: T) => string;
}): StepUndo<T> {
  const latest = useRef(o);
  latest.current = o;
  const mounted = useRef(true);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [key, setKey] = useState<string | undefined>(undefined);
  // The row is known once the control is on screen.
  useEffect(() => {
    mounted.current = true;
    const k = rowStepKey(o.root.current, o.kind, o.name);
    setKey(k);
    if (!k) return;
    const unbind = bindValue<T>(
      k,
      (v) => latest.current.apply(v),
      () => mounted.current,
    );
    return () => {
      mounted.current = false;
      unbind();
    };
  }, [o.kind, o.name]);
  /** The key of the host's own step for this control, once it showed one. */
  const adopted = useRef<string | undefined>(undefined);
  const record = (from: T, to: T) => {
    const k = rowStepKey(
      latest.current.root.current,
      latest.current.kind,
      latest.current.name,
    );
    if (!k || Object.is(from, to)) return;
    recordChange<T>({
      label: latest.current.name,
      from,
      to,
      show: latest.current.show,
      apply: (v) => latest.current.apply(v),
      alive: () => mounted.current,
      mergeKey: k,
      el: latest.current.root.current,
    });
  };
  const around = (from: T, to: T, go: () => void) => {
    const el0 = latest.current.root.current;
    if (!rowStepKey(el0, latest.current.kind, latest.current.name) || adopted.current) return go();
    const tree = scopeHere(el0).tree;
    const before = tree.cur;
    go();
    const n = tree.cur;
    if (n !== before) {
      if (n.cmd?.kind === "value") adopted.current = (n.cmd.data as { key: string }).key;
      return;
    }
    record(from, to);
  };
  const el = o.root.current;
  const k = adopted.current ?? key;
  const can = canUndoChangeOf(k, el);
  return {
    around,
    onContextMenu: (e) => {
      if (!key) return;
      e.preventDefault();
      setMenu({ x: e.clientX, y: e.clientY });
    },
    menu: menu && (
      <PopMenu
        at={menu}
        items={[
          {
            label: "Undo change",
            off: !can,
            title: can
              ? (undoChangeLabel(k, el) ?? undefined)
              : "Nothing changed yet",
            run: () => void undoChangeOf(k!, el),
          },
        ]}
        onClose={() => setMenu(null)}
        label={`${o.name} options`}
      />
    ),
  };
}
