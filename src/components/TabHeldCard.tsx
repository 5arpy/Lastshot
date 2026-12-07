import { Component, useState, type ErrorInfo, type ReactNode } from "react";
import { diagnostics, hold, type Held } from "../lib/uiGuard";

/** The card's words for each reason a tab is held. */
export function heldWords(h: Held): { title: string; body: string; load: string } {
  switch (h.why) {
    case "unclean":
      return {
        title: "This tab was open when Lastshot closed unexpectedly",
        body: "It stays asleep so it cannot stop Lastshot from starting. Load it when you want it.",
        load: "Load",
      };
    case "error":
      return { title: "This tab hit an error", body: "Only this tab stopped; the rest of Lastshot and instant replay keep running.", load: "Reload" };
    case "memory":
      return { title: "This tab stopped responding", body: "It was using too much memory, so Lastshot put it to sleep before your PC slowed down.", load: "Reload" };
    case "crash":
      return { title: "This tab stopped responding", body: "Its page stopped (often: out of memory), so Lastshot put it to sleep and kept the rest running.", load: "Reload" };
    case "slow":
      return { title: "This tab stopped responding", body: "It held the window for seconds, so Lastshot put it to sleep to keep everything else smooth.", load: "Reload" };
    default:
      return { title: "This tab stopped responding", body: "It froze the window, so Lastshot put it to sleep and kept the rest running.", load: "Reload" };
  }
}

interface CardProps {
  held: Held;
  title: string;
  onLoad: () => void;
  onClose: () => void;
}

/** In place of a held tab: why, and Reload / Close / Copy diagnostics. It never loads the tab by itself. */
export function TabHeldCard({ held, title, onLoad, onClose }: CardProps) {
  const w = heldWords(held);
  const [copied, setCopied] = useState(false);
  return (
    <div className="grid h-full w-full place-items-center p-6" data-testid="tab-held-card" data-why={held.why}>
      <div role="region" aria-label={w.title} className="w-full max-w-md rounded-xl border border-line-2 bg-surface p-5 text-ink">
        <div className="text-[15px] font-semibold">{w.title}</div>
        <div className="mt-1 truncate text-[12px] text-ink-3" title={held.address}>
          {title}
        </div>
        <p className="mt-2 text-[12.5px] leading-relaxed text-ink-3">
          {w.body}
          {held.detail ? <span className="block pt-1 text-ink-4">What happened: {held.detail}.</span> : null}
        </p>
        <div className="mt-4 flex flex-wrap gap-2">
          <button type="button" autoFocus onClick={onLoad} className="rounded-lg border border-accent bg-accent px-3.5 py-1.5 text-[12px] font-semibold text-white hover:bg-accent-hover" title="Load this tab again">
            {w.load}
          </button>
          <button type="button" onClick={onClose} className="rounded-lg border border-line bg-surface-2 px-3.5 py-1.5 text-[12px] text-ink hover:border-line-3" title="Close this tab">
            Close tab
          </button>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard?.writeText(diagnostics(held)).then(() => setCopied(true), () => undefined);
            }}
            className="rounded-lg border border-line bg-surface-2 px-3.5 py-1.5 text-[12px] text-ink hover:border-line-3"
            title="Copy what happened, to paste in a bug report"
          >
            {copied ? "Copied" : "Copy diagnostics"}
          </button>
        </div>
      </div>
    </div>
  );
}

interface BoundaryProps {
  tab: string;
  address: string;
  children: ReactNode;
}

/** One tab's error stops only that tab: it is held (the card shows) and the app goes on. */
export class TabBoundary extends Component<BoundaryProps, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[lastshot] tab error", this.props.tab, error, info.componentStack);
    hold(this.props.tab, this.props.address, "error", error?.message?.slice(0, 300) || "an error");
  }
  render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}
