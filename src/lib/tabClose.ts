/**
 * What closing a tab does, like a browser: a pinned tab is refused (unpin
 * first), the last tab of a window closes the window (the main window follows
 * the close setting: to the tray, or quit), any other tab just closes.
 * The Rust side (`shell_close_tab`) does the same; the tab bar uses this to
 * decide whether to show the X, the menu row and the Ctrl+W message.
 */
export type CloseOutcome = "refused-pinned" | "closes-window" | "closes-tab";

export function closeOutcome(opts: { pinned: boolean; tabsInWindow: number }): CloseOutcome {
  if (opts.pinned) return "refused-pinned";
  return opts.tabsInWindow <= 1 ? "closes-window" : "closes-tab";
}

/** Whether the tab shows a close button / enables the menu row. */
export const isClosable = (opts: { pinned: boolean }) => !opts.pinned;
