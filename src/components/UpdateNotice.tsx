/**
 * The calm update notice: a card in the toast stack (never a modal), once
 * per version. "Lastshot 2.0 is out · Stable · newer than your 2.0 beta 3",
 * Recommended when it fixes a serious problem in your version, Update and
 * What's new, Later and Skip this version. While it downloads or waits for
 * the restart it shows that. It also tells the outcome of the last update
 * when that went wrong (rolled back, cancelled, failed).
 */
import { lastshot } from "../lib/bridge";
import { rangeFor, relationLine, versionLabel, type BetaPref } from "../lib/updates";
import { later, newsFor, noticeVisible, openWhatsNew, refreshInfo, skip, useUpdates } from "../lib/updateStore";
import { CloseX } from "./Popup";
import { cn } from "../utils/cn";
import UpdateActions, { btnPlain, linkBtn } from "./UpdateActions";

export default function UpdateNotice({ current, pref }: { current: string; pref: BetaPref }) {
  const s = useUpdates();
  const last = s.info?.last;
  if (last && last.phase !== "done") {
    const ack = () => void lastshot.updateAck().then(refreshInfo);
    const title =
      last.phase === "rolled-back" ? `Lastshot ${versionLabel(last.to)} didn't start on this PC` : last.phase === "cancelled" ? "The update was cancelled" : "The update didn't go through";
    const body =
      last.phase === "rolled-back"
        ? `So Lastshot went back to ${versionLabel(last.from)}, the version you had. Nothing of yours was changed.`
        : last.message || "Lastshot is unchanged.";
    return (
      <Card label={title} onClose={ack} tone="warn">
        <div className="pr-6 text-[12px] font-semibold text-ink">{title}</div>
        <p className="mt-1 text-[11.5px] text-ink-2 [overflow-wrap:anywhere]">{body}</p>
        <div className="mt-2 flex flex-wrap gap-1.5">
          {last.phase === "rolled-back" && (
            <button type="button" className={btnPlain} onClick={() => void lastshot.openAboutLink("issues")}>
              Report it on GitHub
            </button>
          )}
          <button
            type="button"
            className={btnPlain}
            onClick={() => {
              openWhatsNew(last.to);
              ack();
            }}
          >
            Try again
          </button>
          {last.phase === "rolled-back" && (
            <button
              type="button"
              className={linkBtn}
              onClick={() => {
                skip(last.to);
                ack();
              }}
            >
              Skip {versionLabel(last.to)}
            </button>
          )}
        </div>
      </Card>
    );
  }

  const { primary, alsoOut } = newsFor(s, current, pref);
  // A download in progress or ready is for its own version (it may be a roll back).
  const busyV = s.progress?.version ?? s.ready?.version ?? s.error?.version;
  const target = (busyV && s.releases.find((r) => r.version === busyV)) || primary;
  if (!target) return null;
  const range = rangeFor(s.releases, current, target);
  if (!noticeVisible(s, primary, range.recommended.length > 0)) return null;
  const putAway = () => later(target.version);
  const label = versionLabel(target.version);
  return (
    <Card label={`Lastshot ${label} is out`} onClose={putAway} testid="update-notice">
      <div className="pr-6 text-[12px] font-semibold text-ink">{range.relation === "older" ? `Lastshot ${label}` : `Lastshot ${label} is out`}</div>
      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-ink-3">
        <span>{relationLine(target, current)}</span>
        {range.recommended.length > 0 && (
          <span className="rounded-full bg-amber-500/15 px-1.5 py-px text-[10.5px] font-semibold text-amber-400" title={range.recommended.map((r) => r.title || r.text).join("\n")}>
            Recommended
          </span>
        )}
      </div>
      {range.recommended.length > 0 ? (
        <p className="mt-1 line-clamp-2 text-[11.5px] text-ink-2">Fixes {range.recommended[0].title ? `"${range.recommended[0].title.replace(/\.$/, "")}"` : "a serious problem"} in your version.</p>
      ) : (
        target.notes.summary && <p className="mt-1 line-clamp-2 text-[11.5px] text-ink-2">{target.notes.summary}</p>
      )}
      <div className="mt-2">
        <UpdateActions
          release={target}
          current={current}
          extra={
            <button type="button" className={btnPlain} onClick={() => openWhatsNew(target.version)} data-testid="update-whats-new">
              What's new
            </button>
          }
        />
      </div>
      {!s.progress && !s.ready && (
        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
          <button type="button" className={linkBtn} onClick={putAway} data-testid="update-later">
            Later
          </button>
          <button type="button" className={linkBtn} onClick={() => skip(target.version)} data-testid="update-skip">
            Skip this version
          </button>
          {alsoOut && alsoOut.version !== target.version && (
            <button type="button" className={cn(btnPlain, "ml-auto")} onClick={() => openWhatsNew(alsoOut.version)} data-testid="update-also-stable" title={`Stable ${versionLabel(alsoOut.version)} is out too: see what's in it and update to it instead`}>
              {`Stable ${versionLabel(alsoOut.version)} instead`}
            </button>
          )}
        </div>
      )}
    </Card>
  );
}

function Card({ label, onClose, children, tone = "info", testid = "update-notice" }: { label: string; onClose: () => void; children: React.ReactNode; tone?: "info" | "warn"; testid?: string }) {
  return (
    <div
      role="group"
      aria-label={label}
      data-popup-layer=""
      data-testid={testid}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        }
      }}
      className={
        "animate-toast pointer-events-auto relative rounded-xl border bg-surface py-2.5 pl-3.5 pr-3 text-ink shadow-xl " + (tone === "warn" ? "border-amber-500/40" : "border-accent/40")
      }
    >
      <CloseX corner onClick={onClose} testid="update-notice-x" label="Later" />
      {children}
    </div>
  );
}
