/**
 * The update buttons for one target version, in every state: Update (or
 * Download from GitHub / Switch to x), the download's progress with Cancel,
 * Ready with Restart now / When I quit, a download that went to Downloads,
 * and an error with Try again. The notice, What's new and Settings all use
 * this, so they never disagree.
 */
import { useState } from "react";
import { lastshot } from "../lib/bridge";
import { assetFor, compareVersions, mb, versionLabel, type Release } from "../lib/updates";
import { askRestart, cancelDownload, dismissError, download, useUpdates, whenQuit } from "../lib/updateStore";
import { cn } from "../utils/cn";

export const btnMain = "rounded-md bg-accent px-2.5 py-1 text-[11.5px] font-semibold text-white outline-none hover:bg-accent-hover focus-visible:ring-2 focus-visible:ring-accent-fg disabled:opacity-50";
export const btnPlain = "rounded-md border border-line-3 bg-surface-3 px-2.5 py-1 text-[11.5px] font-semibold text-ink outline-none hover:border-accent focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50";
export const linkBtn = "rounded text-[11px] text-ink-3 underline-offset-2 outline-none hover:text-ink hover:underline focus-visible:ring-2 focus-visible:ring-accent";

export default function UpdateActions({ release, current, extra }: { release: Release; current: string; extra?: React.ReactNode }) {
  const s = useUpdates();
  const [copied, setCopied] = useState(false);
  const info = s.info;
  const v = release.version;
  const older = compareVersions(v, current) < 0;
  const label = versionLabel(v);

  if (s.progress?.version === v) {
    const p = s.progress;
    const pct = p.total > 0 ? Math.min(100, (p.received / p.total) * 100) : 0;
    return (
      <div className="w-full" data-testid="update-progress">
        <div className="flex items-center justify-between gap-2 text-[11.5px] text-ink-2">
          <span className="min-w-0 [overflow-wrap:anywhere]">
            Downloading {label} · {mb(p.received)}
            {p.total > 0 ? ` of ${mb(p.total)}` : ""}
          </span>
          <button type="button" className={linkBtn} onClick={() => void cancelDownload()} data-testid="update-cancel">
            Cancel
          </button>
        </div>
        <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-surface-3" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)} aria-label={`Downloading ${label}`}>
          <div className="h-full rounded-full bg-accent transition-[width] duration-200" style={{ width: `${Math.max(3, pct)}%` }} />
        </div>
      </div>
    );
  }

  if (s.ready?.version === v) {
    if (s.ready.manualPath) {
      const folder = info?.exe ? info.exe.replace(/[\\/][^\\/]*$/, "") : "its folder";
      return (
        <div className="w-full text-[11.5px] text-ink-2" data-testid="update-manual">
          <p className="[overflow-wrap:anywhere]">
            Lastshot can't replace itself in {folder}: Windows doesn't let apps change files there. {label} is checked and waiting in Downloads: close Lastshot and use it instead of the old exe.
          </p>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            <button type="button" className={btnMain} onClick={() => void lastshot.updateReveal()}>
              Show in folder
            </button>
            {extra}
          </div>
        </div>
      );
    }
    const atQuit = s.ready.when === "quit";
    return (
      <div className="w-full" data-testid="update-ready">
        <p className="text-[11.5px] text-ink-2">
          {atQuit ? `${label} installs when you quit Lastshot.` : `${label} is downloaded and checked. Restarting takes a few seconds.`}
          {info?.kind === "installed" ? " Windows will ask for permission." : ""}
        </p>
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          <button type="button" className={btnMain} onClick={() => askRestart()} data-testid="update-restart">
            Restart now
          </button>
          <button type="button" className={btnPlain} onClick={() => void whenQuit(!atQuit)} data-testid="update-at-quit">
            {atQuit ? "Don't install on quit" : "When I quit Lastshot"}
          </button>
          {extra}
        </div>
      </div>
    );
  }

  if (s.error && (s.error.version === v || !s.error.version)) {
    return (
      <div className="w-full" data-testid="update-error">
        <p className="text-[11.5px] text-danger [overflow-wrap:anywhere]">{s.error.text}</p>
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          <button type="button" className={btnMain} onClick={() => void download(release, current)}>
            Try again
          </button>
          <button type="button" className={btnPlain} onClick={() => void lastshot.openRelease(release.tag)}>
            Open the release page
          </button>
          {/* The notice has its own Later; Settings needs a way to clear it. */}
          {!extra && (
            <button type="button" className={linkBtn} onClick={dismissError}>
              Dismiss
            </button>
          )}
        </div>
      </div>
    );
  }

  const busyElsewhere = !!s.progress;
  let main: React.ReactNode;
  let note = "";
  if (!info) {
    main = (
      <button type="button" className={btnMain} onClick={() => void lastshot.openRelease(release.tag)}>
        Open on GitHub
      </button>
    );
  } else if (info.kind === "scoop") {
    note = "Scoop keeps this copy up to date.";
    main = (
      <button
        type="button"
        className={btnPlain}
        onClick={() =>
          void navigator.clipboard?.writeText("scoop update lastshot").then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1600);
          })
        }
      >
        {copied ? "Copied" : "Copy: scoop update lastshot"}
      </button>
    );
  } else if (info.kind === "managed") {
    note = "This edition gets its updates from its own installer.";
    main = null;
  } else if (info.kind === "dev") {
    note = "A development build is not updated in place.";
    main = (
      <button type="button" className={btnPlain} onClick={() => void lastshot.openRelease(release.tag)}>
        Open on GitHub
      </button>
    );
  } else if (!assetFor(release, info.asset)) {
    note = info.asset === "installer" ? "This release has no installer to update with." : "This release has no file Lastshot can check.";
    main = (
      <button type="button" className={btnMain} onClick={() => void lastshot.openRelease(release.tag)}>
        Download from GitHub
      </button>
    );
  } else {
    main = (
      <button type="button" className={btnMain} disabled={busyElsewhere} onClick={() => void download(release, current)} data-testid="update-go" title={busyElsewhere ? "Another download is running" : undefined}>
        {older ? `Switch to ${label}` : `Update to ${label}`}
      </button>
    );
  }
  return (
    <div className="w-full">
      <div className={cn("flex flex-wrap items-center gap-1.5")}>
        {main}
        {extra}
      </div>
      {note && <p className="mt-1 text-[11px] text-ink-3">{note}</p>}
    </div>
  );
}
