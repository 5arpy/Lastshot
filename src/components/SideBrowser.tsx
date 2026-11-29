/**
 * Files in the viewer's side panel (the Folder tab): the same file manager as
 * the Files tab, in its narrow layout, with its own selection and place.
 * It opens on the folder of the file on show and follows it into another
 * folder, unless you browsed somewhere else in the list (then it stays put
 * until you play something from there or come back).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import ClipsExplorer, { type ExplorerProps } from "./ClipsExplorer";
import * as X from "../lib/explorer";
import type { SideBrowserArgs } from "../viewer/ClipViewer";

export type SideBrowserBase = Omit<
  ExplorerProps,
  | "selected"
  | "onSelection"
  | "side"
  | "startLoc"
  | "navRequest"
  | "onOrder"
  | "onLocation"
  | "addressHost"
>;

export default function SideBrowser({
  args,
  base,
}: {
  args: SideBrowserArgs;
  base: SideBrowserBase;
}) {
  const [sel, setSel] = useState<string[]>([]);
  const selected = useMemo(() => new Set(sel), [sel]);
  const [nav, setNav] = useState<{ loc: X.Loc; n: number } | undefined>(
    undefined,
  );
  const start = useRef<X.Loc>({ kind: "folder", path: args.dir });
  const lastDir = useRef(args.dir);
  const at = useRef<X.Loc>(start.current);

  useEffect(() => {
    const was = lastDir.current;
    if (X.samePath(args.dir, was)) return;
    lastDir.current = args.dir;
    if (!args.follow) return;
    const l = at.current;
    // Already there (you played a file from the folder you browsed to): nothing to do.
    if (l.kind === "folder" && X.samePath(l.path, args.dir)) return;
    // Still on the old folder: go along. Browsed away: stay.
    if (l.kind === "folder" && X.samePath(l.path, was))
      setNav((n) => ({
        loc: { kind: "folder", path: args.dir },
        n: (n?.n ?? 0) + 1,
      }));
  }, [args.dir, args.follow]);

  const side = useMemo(
    () => ({
      current: args.current,
      onPlay: args.onPlay,
      onQueue: args.onQueue,
      onLeave: args.onLeave,
      release: args.release,
      onGone: args.onGone,
      onMoved: args.onMoved,
    }),
    [args.current, args.onPlay, args.onQueue, args.onLeave, args.release, args.onGone, args.onMoved],
  );
  return (
    <ClipsExplorer
      {...base}
      selected={selected}
      onSelection={(paths) => setSel(paths)}
      side={side}
      startLoc={start.current}
      navRequest={nav}
      onOrder={args.onOrder}
      onLocation={(l) => {
        at.current = l;
      }}
    />
  );
}
