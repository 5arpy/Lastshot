/**
 * Settings › App › Updates: the one place for everything about versions.
 * The status (up to date, or what is out and how it compares), Check now,
 * the two switches (check by itself, betas too), skipped versions, going
 * back (the kept copy, or the stable track for a beta user) and how this
 * copy updates. The notice and What's new use the same store.
 */
import { lastshot } from "../lib/bridge";
import type { AppSettings } from "../lib/types";
import { ago, followsBetas, isBetaVersion, relationLine, versionLabel } from "../lib/updates";
import { askRestart, checkNow, newsFor, olderStable, openWhatsNew, rollBack, unskip, useUpdates } from "../lib/updateStore";
import { Row, Section, Toggle } from "./ui";
import UpdateActions, { btnPlain } from "./UpdateActions";

const KIND_TEXT: Record<string, (exe: string) => string> = {
  portable: (exe) => `Portable (${exe}). An update replaces this exe and keeps the old one until the new one has started; if it doesn't start, the old one comes back by itself.`,
  installed: () => "Installed for this PC. An update runs the installer by itself; Windows asks for permission once. If the new version doesn't start, the old one runs again.",
  scoop: () => "Installed with Scoop, which keeps it up to date (scoop update lastshot). Lastshot only tells you what is new.",
  managed: () => "This edition is updated by its own installer, not from the free releases.",
  dev: () => "A development build: checks work, it is not updated in place.",
};

export default function UpdatesSection({ version, settings, onChange, here }: { version: string; settings: AppSettings; onChange: (p: Partial<AppSettings>) => void; here: boolean }) {
  const s = useUpdates();
  const pref = settings.updateTrack ?? "auto";
  const betas = followsBetas(pref, version);
  const { primary } = newsFor(s, version, pref);
  const back = isBetaVersion(version) ? olderStable(s, version) : null;
  const status = s.checking
    ? "Checking…"
    : s.checkError
      ? s.checkError
      : primary
        ? `Lastshot ${versionLabel(primary.version)} is out: ${relationLine(primary, version).toLowerCase()}.`
        : s.checkedAt
          ? `Up to date · checked ${ago(s.checkedAt)}`
          : "Not checked yet.";
  const kept = s.info?.kept;
  const busyV = s.progress?.version ?? s.ready?.version ?? s.error?.version;
  const act = (busyV && s.releases.find((r) => r.version === busyV)) || primary;
  const kindText = s.info ? KIND_TEXT[s.info.kind]?.(s.info.exe) : "";
  return (
    <Section id="app-updates" category="app" title="Updates" description="New versions of Lastshot, stable and beta.">
      <Row
        label={`Lastshot ${versionLabel(version)}`}
        hint={
          <span className="select-text whitespace-normal break-words" data-testid="updates-status">
            {status}
          </span>
        }
        below={
          act && !here ? (
            <p className="py-1 text-[11.5px] text-ink-3">Update from Lastshot's window (Settings › App › Updates).</p>
          ) : act ? (
            <div className="py-1" data-testid="updates-actions">
              <UpdateActions
                release={act}
                current={version}
                extra={
                  <button type="button" className={btnPlain} onClick={() => openWhatsNew(act.version)}>
                    What's new
                  </button>
                }
              />
            </div>
          ) : undefined
        }
      >
        <div className="flex flex-wrap justify-end gap-2">
          <button
            type="button"
            onClick={() => void checkNow(true)}
            disabled={s.checking}
            data-testid="updates-check"
            className="rounded-lg border border-accent/40 bg-accent/10 px-3.5 py-1.5 text-[12px] font-semibold text-accent-fg transition-colors hover:bg-accent/20 disabled:opacity-50"
          >
            {s.checking ? "Checking…" : "Check now"}
          </button>
        </div>
      </Row>
      <Row
        label="Check for updates by itself"
        hint="When Lastshot starts and once a day: one request to GitHub, never during a game or a recording. Nothing about you is sent, and nothing installs without your click."
      >
        <Toggle on={settings.checkUpdatesOnStartup} onClick={() => onChange({ checkUpdatesOnStartup: !settings.checkUpdatesOnStartup })} label="Check for updates by itself" />
      </Row>
      <Row
        label="Tell me about betas too"
        hint={
          pref === "auto"
            ? isBetaVersion(version)
              ? "On because you run a beta: you hear about new betas and stable versions. Betas get new things first and may have rough edges."
              : "Off: you hear about stable versions only. Betas get new things first and may have rough edges."
            : betas
              ? "You hear about new betas and stable versions."
              : "You hear about stable versions only."
        }
      >
        <Toggle on={betas} onClick={() => onChange({ updateTrack: betas ? "stable" : "beta" })} label="Tell me about betas too" />
      </Row>
      {s.skipped.length > 0 && (
        <Row label="Skipped versions" hint="You are not told about these. A newer version is told as usual.">
          <div className="flex flex-wrap justify-end gap-1.5">
            {s.skipped.map((v) => (
              <button key={v} type="button" className={btnPlain} onClick={() => unskip(v)} title="Tell me about it again">
                {versionLabel(v)} · show again
              </button>
            ))}
          </div>
        </Row>
      )}
      {kept && here && (
        <Row label={`Go back to ${versionLabel(kept.version)}`} hint="The version you had before is kept, so this needs no download. Your clips and settings stay. You can update again any time.">
          <button type="button" className={btnPlain} onClick={() => askRestart(rollBack)} data-testid="updates-rollback">
            Go back
          </button>
        </Row>
      )}
      {back && (
        <Row label={`Back to stable ${versionLabel(back.version)}`} hint="The newest stable version is older than this beta. What's new says what you would leave.">
          <button type="button" className={btnPlain} onClick={() => openWhatsNew(back.version)}>
            See and switch
          </button>
        </Row>
      )}
      {kindText && <Row label="Installed as" hint={<span className="whitespace-normal break-words">{kindText}</span>} />}
      <Row label="All versions" hint="Every release with its notes and files.">
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className={btnPlain} onClick={() => openWhatsNew("")}>
            What's new
          </button>
          <button type="button" className={btnPlain} onClick={() => void lastshot.openReleasesPage()}>
            Releases on GitHub
          </button>
        </div>
      </Row>
    </Section>
  );
}
