/**
 * What's new: one dialog for every version jump. "2.0 beta 3 → 2.0" with
 * Stable · newer, every version between (betas folded under a stable
 * target), grouped Important fixes / New / Fixed / Changed / Known limits,
 * Recommended when an important fix applies to your version, what going
 * back means, the GitHub page of each release, and the Update buttons.
 * Opened from the notice, Settings, About, and after an update.
 */
import { useMemo, useState } from "react";
import { lastshot } from "../lib/bridge";
import { compareVersions, dateLabel, HEADINGS, rangeFor, relationOf, trackName, versionLabel, type NoteGroup, type Release } from "../lib/updates";
import { checkNow, closeWhatsNew, useUpdates } from "../lib/updateStore";
import { NEWS, baseVersion } from "../lib/whatsNew";
import { cn } from "../utils/cn";
import { Dialog } from "./Popup";
import UpdateActions, { btnPlain, linkBtn } from "./UpdateActions";

const GROUP_STYLE: Record<string, string> = {
  important: "border-l-2 border-amber-500/70 pl-2.5",
};

function Groups({ groups }: { groups: NoteGroup[] }) {
  return (
    <div className="mt-2 space-y-2.5">
      {groups.map((g) => (
        <div key={g.kind + g.heading} className={GROUP_STYLE[g.kind] ?? ""}>
          <div className={cn("text-[11px] font-semibold uppercase tracking-wide", g.kind === "important" ? "text-amber-400" : "text-ink-3")}>{g.kind === "other" ? g.heading : HEADINGS[g.kind]}</div>
          <ul className="mt-1 list-disc space-y-1 pl-4 text-[12px] text-ink-2 marker:text-ink-4">
            {g.items.map((it, i) => (
              <li key={i} className="[overflow-wrap:anywhere]">
                {it.title && <span className="font-semibold text-ink">{it.title} </span>}
                {it.text}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

function ReleaseBlock({ r, here }: { r: Release; here?: boolean }) {
  return (
    <section className="border-t border-line pt-3 first:border-t-0 first:pt-0" data-testid="whats-new-release">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <h3 className="text-[13.5px] font-semibold text-ink">{versionLabel(r.version)}</h3>
        <span className={cn("rounded-full px-1.5 py-px text-[10.5px] font-semibold", r.track === "beta" ? "bg-violet-500/15 text-violet-300" : "bg-emerald-500/15 text-emerald-400")}>{trackName(r.track)}</span>
        {here && <span className="text-[11px] text-ink-3">· you have this</span>}
        {r.date && <span className="text-[11px] text-ink-3">{dateLabel(r.date)}</span>}
        <button type="button" className={cn(linkBtn, "ml-auto")} onClick={() => void lastshot.openRelease(r.tag)} title={r.url}>
          Open on GitHub
        </button>
      </div>
      {r.notes.summary && <p className="mt-1 text-[12px] text-ink-2 [overflow-wrap:anywhere]">{r.notes.summary}</p>}
      {r.notes.groups.length > 0 ? <Groups groups={r.notes.groups} /> : !r.notes.summary && <p className="mt-1 text-[12px] text-ink-3">No notes for this version.</p>}
    </section>
  );
}

function Folded({ title, list, current }: { title: string; list: Release[]; current: string }) {
  if (!list.length) return null;
  return (
    <details className="group rounded-lg border border-line bg-surface-2/60 px-3 py-2">
      <summary className="cursor-pointer select-none text-[12px] font-medium text-ink-2 outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent">
        {title} ({list.length})
      </summary>
      <div className="mt-3 space-y-3">
        {list.map((r) => (
          <ReleaseBlock key={r.version} r={r} here={r.version === current} />
        ))}
      </div>
    </details>
  );
}

export default function WhatsNewDialog({ current, betas }: { current: string; betas: boolean }) {
  const s = useUpdates();
  const d = s.dialog;
  const from = d?.current ?? current;
  // The tabs: the newest stable, and the newest beta when it is newer than that stable (or followed).
  const tabs = useMemo(() => {
    const st = s.releases.find((r) => r.track === "stable");
    const be = s.releases.find((r) => r.track === "beta");
    const out: Release[] = [];
    const want = d?.target ? s.releases.find((r) => r.version === d.target) : undefined;
    if (want) out.push(want);
    for (const r of [be && (betas || (st && compareVersions(be.version, st.version) > 0)) ? be : undefined, st]) if (r && !out.some((x) => x.version === r.version)) out.push(r);
    return out.sort((a, b) => compareVersions(b.version, a.version));
  }, [s.releases, d?.target, betas]);
  const [pick, setPick] = useState<string | null>(null);
  if (!d) return null;
  const target = tabs.find((r) => r.version === (pick ?? d.target)) ?? tabs.find((r) => compareVersions(r.version, from) > 0) ?? tabs[0];
  // Opened with its own start (after an update, or About's "in this version"): no Update buttons.
  const ownVersion = !!d.current && target?.version === current;
  const afterUpdate = ownVersion && !!d.after;
  const close = () => {
    setPick(null);
    closeWhatsNew();
  };

  if (!target) {
    const local = NEWS.find((n) => n.version === baseVersion(current));
    return (
      <Dialog title="What's new" onClose={close} testid="whats-new" className="max-w-[560px]">
        {local ? (
          <>
            <p className="mt-2 text-[12px] text-ink-3">In {versionLabel(current)}</p>
            <ul className="mt-2 list-disc space-y-1 pl-4 text-[12px] text-ink-2">
              {local.lines.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          </>
        ) : null}
        <p className="mt-3 text-[12px] text-ink-3">{s.checkError ?? (s.checking ? "Asking GitHub for the release notes…" : "The full release notes come from GitHub.")}</p>
        <div className="mt-3 flex flex-wrap justify-end gap-2">
          <button type="button" className={btnPlain} disabled={s.checking} onClick={() => void checkNow(true)}>
            {s.checking ? "Checking…" : "Check now"}
          </button>
          <button type="button" className={btnPlain} onClick={() => void lastshot.openReleasesPage()}>
            All releases on GitHub
          </button>
        </div>
      </Dialog>
    );
  }

  const range = rangeFor(s.releases, from, target);
  // Against the version the dialog starts from (yours, or the one before an update).
  const rel = relationOf(target.version, from);
  return (
    <Dialog
      label="What's new"
      onClose={close}
      testid="whats-new"
      className="flex max-h-[calc(100vh-2rem)] max-w-[620px] flex-col overflow-hidden p-0"
    >
      <header className="border-b border-line px-5 pb-3 pt-4 pr-12">
        <div className="text-[11px] font-semibold uppercase tracking-wide text-ink-3">{afterUpdate ? "Updated" : "What's new"}</div>
        <h2 className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[17px] font-semibold text-ink" data-testid="whats-new-title">
          <span>{versionLabel(from)}</span>
          <span aria-hidden className="text-ink-3">→</span>
          <span className="sr-only">to</span>
          <span>{versionLabel(target.version)}</span>
          <span
            className={cn(
              "rounded-full px-2 py-0.5 text-[11px] font-semibold",
              rel === "older" ? "bg-amber-500/15 text-amber-400" : rel === "same" ? "bg-surface-3 text-ink-3" : "bg-accent/15 text-accent-fg",
            )}
          >
            {trackName(target.track)} · {rel === "same" ? "same version" : rel}
          </span>
        </h2>
        {tabs.length > 1 && !ownVersion && (
          <div className="mt-2.5 flex flex-wrap gap-1.5" role="tablist" aria-label="Versions">
            {tabs.map((r) => {
              const on = r.version === target.version;
              const rr = relationOf(r.version, from);
              return (
                <button
                  key={r.version}
                  type="button"
                  role="tab"
                  aria-selected={on}
                  onClick={() => setPick(r.version)}
                  className={cn("rounded-full border px-2.5 py-0.5 text-[11.5px] outline-none focus-visible:ring-2 focus-visible:ring-accent", on ? "border-accent bg-accent/15 font-semibold text-accent-fg" : "border-line text-ink-2 hover:text-ink")}
                >
                  {trackName(r.track)} {versionLabel(r.version)}
                  <span className="text-ink-3"> · {rr === "same" ? "yours" : rr}</span>
                </button>
              );
            })}
          </div>
        )}
      </header>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4" data-testid="whats-new-body">
        {range.recommended.length > 0 && !ownVersion && (
          <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[12px] text-ink-2">
            <span className="font-semibold text-amber-400">Recommended:</span> it fixes a serious problem in {versionLabel(from)}
            {range.recommended[0].title ? `: ${range.recommended[0].title.replace(/\.$/, "")}` : ""}
            {range.recommended.length > 1 ? ` (and ${range.recommended.length - 1} more)` : ""}.
          </div>
        )}
        {rel === "older" && (
          <div className="rounded-lg border border-line bg-surface-2 px-3 py-2 text-[12px] text-ink-2">
            This goes back to an older version. Your clips, screenshots and settings stay. Settings that only newer versions have go back to their defaults; a copy of your settings is kept in the data folder. You can update again any time.
          </div>
        )}
        {rel === "same" && !ownVersion && <p className="text-[12px] text-ink-3">You have this version.</p>}
        {range.shown.map((r) => (
          <ReleaseBlock key={r.version} r={r} here={r.version === current} />
        ))}
        <Folded title={`Also in the betas before ${versionLabel(target.version)}`} list={range.folded} current={current} />
        <Folded title={`Not in ${versionLabel(target.version)}`} list={range.leaving} current={current} />
        {range.truncated && (
          <p className="text-[12px] text-ink-3">
            Older releases between yours and this one are on GitHub.{" "}
            <button type="button" className={linkBtn} onClick={() => void lastshot.openReleasesPage()}>
              See all releases
            </button>
          </p>
        )}
      </div>
      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-5 py-3">
        <div className="min-w-0 flex-1">
          {rel === "same" || ownVersion ? (
            <span className="text-[12px] text-ink-3">You have {versionLabel(current)}.</span>
          ) : (
            <UpdateActions release={target} current={current} />
          )}
        </div>
        <div className="flex gap-2">
          <button type="button" className={btnPlain} onClick={() => void lastshot.openRelease(target.tag)}>
            Release page
          </button>
          <button type="button" className={btnPlain} onClick={close} data-autofocus="">
            Close
          </button>
        </div>
      </footer>
    </Dialog>
  );
}
