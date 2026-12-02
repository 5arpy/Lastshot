/**
 * The PDF tab: WebView2's own PDF viewer (zoom, search, pages, print) in a
 * frame, so a PDF opens inside Lastshot. The file is allowed for the webview
 * one file at a time (pdf_allow) and served by the same local media server as
 * videos. If it does not show, the bar above has the Windows app one click away.
 */
import { useEffect, useState } from "react";
import { assetUrl, mediaReady } from "../lib/bridge";
import { errText } from "../lib/errors";
import { textApi } from "./api";

const baseName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? p;

export default function PdfView({ path, onReveal, onOpenDefault }: { path: string; active: boolean; onReveal: (path: string) => void; onOpenDefault: (path: string) => void }) {
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    setSrc(null);
    setError("");
    void (async () => {
      try {
        await textApi.pdfAllow(path);
        await mediaReady();
        const u = assetUrl(path);
        if (!alive) return;
        if (u) setSrc(u);
        else setError("A PDF shows in the app, not in the browser preview.");
      } catch (e) {
        if (alive) setError(errText(e));
      }
    })();
    return () => {
      alive = false;
    };
  }, [path]);
  const btn = "h-7 rounded-md px-2 text-[12px] font-medium text-ink-3 hover:bg-surface-4";
  return (
    <div className="flex h-full min-h-0 flex-col bg-surface" data-testid="pdf-view">
      <div className="flex shrink-0 items-center gap-1 border-b border-line px-3 py-1.5">
        <span className="min-w-0 truncate text-[12.5px] font-semibold text-ink" title={path}>
          {baseName(path)}
        </span>
        <div className="ml-auto flex items-center gap-0.5">
          <button type="button" className={btn} onClick={() => onOpenDefault(path)} title="Open with the Windows app for PDFs">
            Open with
          </button>
          <button type="button" className={btn} onClick={() => onReveal(path)} title="Show in folder">
            Show in folder
          </button>
        </div>
      </div>
      {error ? (
        <div className="flex flex-1 items-center justify-center px-6 text-center text-[12.5px] text-ink-3" data-testid="pdf-error">
          {error}
        </div>
      ) : src ? (
        <iframe key={src} src={src} title={baseName(path)} className="min-h-0 w-full flex-1 border-0 bg-white" data-testid="pdf-frame" />
      ) : (
        <div className="flex flex-1 items-center justify-center text-[12.5px] text-ink-4">Opening {baseName(path)}...</div>
      )}
    </div>
  );
}
