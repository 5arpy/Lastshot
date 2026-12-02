/** A right-click menu for the Notes page: `popMenu(x, y, items)` anywhere, `<NotesMenuHost />` once on the page. */
import { useEffect, useState } from "react";
import PopMenu, { type PopMenuItem } from "../components/PopMenu";

type Open = { x: number; y: number; items: PopMenuItem[] } | null;
let set: ((o: Open) => void) | null = null;

export function popMenu(x: number, y: number, items: { label: string; run: () => void; off?: boolean; key?: string; danger?: boolean }[] | PopMenuItem[]): void {
  set?.({ x, y, items: items as PopMenuItem[] });
}

export function NotesMenuHost() {
  const [open, setOpen] = useState<Open>(null);
  useEffect(() => {
    set = setOpen;
    return () => {
      if (set === setOpen) set = null;
    };
  }, []);
  return open ? <PopMenu at={{ x: open.x, y: open.y }} items={open.items} onClose={() => setOpen(null)} /> : null;
}
