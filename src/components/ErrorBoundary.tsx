import { Component, type ErrorInfo, type ReactNode } from "react";
import { t } from "../lib/i18n";

/**
 * Last-resort error boundary.
 *
 * Lastshot runs in the tray while a game is on screen, so an uncaught render
 * exception used to mean a white window and no way back except killing the
 * process — which also drops the rolling buffer. This keeps the shell alive and
 * gives the user a recovery path plus copyable diagnostics.
 */
interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
  info: ErrorInfo | null;
}

export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, info: null };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    this.setState({ info });
    // Local log only — Lastshot never reports anywhere.
    console.error("[lastshot] unhandled render error", error, info.componentStack);
  }

  private diagnostics = (): string => {
    const { error, info } = this.state;
    return [
      `Lastshot UI error`,
      `message: ${error?.message ?? "unknown"}`,
      `stack: ${error?.stack ?? "—"}`,
      `component: ${info?.componentStack ?? "—"}`,
      `ua: ${navigator.userAgent}`,
      `time: ${new Date().toISOString()}`,
    ].join("\n");
  };

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <div className="grid h-screen w-screen place-items-center bg-app p-6 text-ink">
        <div className="panel-elevated w-full max-w-lg rounded-xl border border-line-2 bg-surface p-6">
          <div className="text-[15px] font-semibold">Lastshot hit an unexpected error</div>
          <p className="mt-2 text-[12px] leading-relaxed text-ink-3">
            Only this window broke: instant replay runs in the background and keeps what it has.
            Reload the window to get the interface back. If it happens again, restart Lastshot (replay starts again by itself, but begins empty).
          </p>

          <pre className="mt-3 max-h-32 overflow-auto rounded-lg border border-line bg-surface-2 p-3 font-mono text-[10px] leading-relaxed text-ink-3">
            {error.message}
          </pre>

          <div className="mt-4 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="rounded-lg border border-accent bg-accent px-3.5 py-1.5 text-[12px] font-semibold text-white hover:bg-accent-hover"
            >
              Reload window
            </button>
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard?.writeText(this.diagnostics());
              }}
              className="rounded-lg border border-line bg-surface-2 px-3.5 py-1.5 text-[12px] text-ink hover:border-line-3"
            >
              Copy diagnostics
            </button>
            <button
              type="button"
              onClick={() => {
                void import("@tauri-apps/plugin-process").then((m) => m.relaunch()).catch(() => window.location.reload());
              }}
              className="rounded-lg border border-line bg-surface-2 px-3.5 py-1.5 text-[12px] text-ink hover:border-line-3"
              data-testid="error-restart"
            >
              {t("error.restart")}
            </button>
            <button
              type="button"
              onClick={() => {
                void import("../lib/bridge").then((m) => m.lastshot.openLogFolder()).catch(() => undefined);
              }}
              className="rounded-lg border border-line bg-surface-2 px-3.5 py-1.5 text-[12px] text-ink hover:border-line-3"
            >
              {t("error.log")}
            </button>
          </div>
        </div>
      </div>
    );
  }
}
