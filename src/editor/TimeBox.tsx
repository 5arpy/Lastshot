import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { placeBeside, useCommitBox } from "../lib/commitBox";
import { parseTime, timecode } from "../timeline/view";

/** The playhead's time box on the editor's transport bar: one `useCommitBox` (card T7, T19), so it ends like every box. */
export function TimeBox({ player, fps, boxRef, title }: { player: { time: number; seek: (t: number) => void; subscribe: (f: (t: number) => void) => () => void }; fps: number; boxRef: { current: HTMLInputElement | null }; title: string }) {
  const [shown, setShown] = useState(() => timecode(player.time, fps));
  useEffect(() => {
    setShown(timecode(player.time, fps));
    return player.subscribe((t) => setShown(timecode(t, fps)));
  }, [player, fps]);
  const box = useCommitBox<number>({
    value: shown,
    parse: (text) => {
      const t = parseTime(text, player.time);
      return t === null ? { ok: false, why: "Not a time: type 1:05 or 1:05.10, or +2 / -0.5 to move" } : { ok: true, value: t };
    },
    commit: (t) => player.seek(t),
  });
  const { ref, ...props } = box.props;
  const input = useRef<HTMLInputElement | null>(null);
  const note = useRef<HTMLSpanElement | null>(null);
  // The reason sits beside the box and never covers a control (T21).
  useLayoutEffect(() => {
    if (box.note && note.current && input.current) placeBeside(note.current, input.current, ["below", "above", "right", "left"]);
  }, [box.note]);
  return (
    <span className="relative inline-flex">
    <input
      {...props}
      ref={(e) => {
        input.current = e;
        boxRef.current = e;
        ref(e);
      }}
      spellCheck={false}
      aria-label="Playhead time"
      data-bad-text="zz"
      title={title}
      onFocus={(e) => {
        box.props.onFocus();
        e.target.select();
      }}
      className="ml-1 w-[86px] rounded border border-transparent bg-transparent px-1 font-mono text-[12px] text-ink hover:border-line focus:border-accent focus:outline-none"
    />
    {box.note && (
      <span ref={note} {...box.noteProps} className="pointer-events-none absolute left-0 top-full z-50 mt-1 w-max max-w-[260px] rounded-md border border-danger/50 bg-surface-2 px-2 py-1 text-[11px] leading-snug text-danger shadow-lg">
        {box.note}
      </span>
    )}
    </span>
  );
}
