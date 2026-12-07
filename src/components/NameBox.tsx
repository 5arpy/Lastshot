import { useLayoutEffect, useRef, type ReactNode } from "react";
import { NAME_MAX, checkName, type NameRules } from "../lib/checkName";
import { placeBeside, useCommitBox } from "../lib/commitBox";
import { cn } from "../utils/cn";

/**
 * The one box every name goes through (card app-keys-after-click T7, T19, T20): a rename in the
 * Files list, a new folder, a note's title, a clip's name, a project, a recording's file name.
 * `useCommitBox` ends it (Enter commits, Esc restores, Tab or a click commits a valid name, an
 * invalid one is said beside the box); `checkName` is the rule. The text selected on focus is the
 * name without its extension (`stem`), like F2 in Explorer.
 */
export function NameBox({
  value,
  rules,
  stem,
  all,
  onCommit,
  onEnd,
  returnTo,
  label,
  testid,
  className,
  title,
  readOnly,
  placeholder,
  after,
  autoFocus,
  always,
  list,
}: {
  value: string;
  rules?: NameRules;
  /** How many characters from the start to select on focus (the name without its extension); default all. */
  stem?: number;
  /** Select everything on focus (default when `stem` is not given). */
  all?: boolean;
  onCommit: (name: string) => void;
  /** The box closes (a rename): told how it ended. */
  onEnd?: (how: "commit" | "restore") => void;
  returnTo?: () => HTMLElement | null;
  label: string;
  testid?: string;
  className?: string;
  title?: string;
  readOnly?: boolean;
  placeholder?: string;
  after?: ReactNode;
  autoFocus?: boolean;
  /** Commit even when the text is the value it started from (a new folder's suggested name). */
  always?: boolean;
  /** A datalist id offering suggestions. */
  list?: string;
}) {
  const box = useCommitBox<string>({
    value,
    parse: (t) => checkName(t, { current: value, ...rules }),
    commit: (v) => onCommit(v),
    onEnd,
    returnTo,
    always,
  });
  const note = useRef<HTMLSpanElement | null>(null);
  const input = useRef<HTMLInputElement | null>(null);
  // The reason sits beside the box and never covers a control (T21).
  useLayoutEffect(() => {
    if (box.note && note.current && input.current) placeBeside(note.current, input.current, ["below", "above", "right", "left"]);
  }, [box.note]);
  const { ref: boxRef, ...props } = box.props;
  return (
    <span className="relative inline-flex min-w-0 max-w-full flex-1">
      <input
        {...props}
        ref={(e) => {
          input.current = e;
          boxRef(e);
        }}
        autoFocus={autoFocus ?? true}
        spellCheck={false}
        autoComplete="off"
        aria-label={label}
        data-testid={testid}
        data-bad-text={rules?.free ? "x".repeat((rules.max ?? NAME_MAX) + 1) : "a/b"}
        title={title}
        readOnly={readOnly}
        list={list}
        placeholder={placeholder}
        onFocus={(e) => {
          box.props.onFocus();
          if (stem !== undefined && !all) e.currentTarget.setSelectionRange(0, stem);
          else e.currentTarget.select();
        }}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        className={cn("min-w-0 flex-1", box.props["aria-invalid"] && "border-danger", className)}
      />
      {after}
      {box.note && (
        <span ref={note} {...box.noteProps} className="pointer-events-none absolute left-0 top-full z-50 mt-1 w-max max-w-[260px] rounded-md border border-danger/50 bg-surface-2 px-2 py-1 text-[11px] leading-snug text-danger shadow-lg">
          {box.note}
        </span>
      )}
    </span>
  );
}
