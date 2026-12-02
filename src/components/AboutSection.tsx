/**
 * About Lastshot (Settings > App): one proper home for what the app is and
 * which build this is. Nothing here is shortened with an ellipsis: the
 * version, build, commit and date are plain selectable text, and "Copy system
 * info" puts everything a bug report needs on the clipboard (no user name or
 * folder paths unless the box is ticked).
 */
import { useEffect, useState } from "react";
import { lastshot } from "../lib/bridge";
import { ISSUES_URL, PITCH, PROMISES } from "../lib/pitch";
import { t } from "../lib/i18n";
import { compareVersions, versionLabel } from "../lib/updates";
import { checkNow, newsFor, openWhatsNew, useUpdates } from "../lib/updateStore";
import type { MonitorInfo } from "../lib/types";
import { Row, Section } from "./ui";

const link = "rounded-lg border border-line bg-surface-2 px-3 py-1.5 text-[12px] font-medium text-ink-2 hover:border-line-3 hover:text-ink";
const COMMIT = typeof __APP_COMMIT__ === "string" ? __APP_COMMIT__ : "";
const DATE = typeof __APP_DATE__ === "string" ? __APP_DATE__ : "";
type Info = NonNullable<Awaited<ReturnType<typeof lastshot.aboutInfo>>>;

const mb = (b: number) => `${(b / 1048576).toFixed(1)} MB`;

/** The text "Copy system info" produces (pure, tested). */
export function systemInfo(v: { version: string; commit: string; date: string; info: Info | null; monitors: MonitorInfo[]; withPaths: boolean }): string {
  const { info } = v;
  const lines = [
    `Lastshot ${v.version}${v.commit ? ` (commit ${v.commit}${v.date ? `, ${v.date}` : ""})` : ""}`,
    info ? `Edition: ${info.edition} (${info.arch}), exe ${mb(info.exeBytes)}` : "",
    info?.os ? `Windows: ${info.os}` : "",
    ...v.monitors.map((m) => `Display ${m.index + 1}${m.primary ? " (main)" : ""}: ${m.width}x${m.height} @ ${m.refresh_hz} Hz, ${m.adapter}`),
  ];
  if (v.withPaths && info) lines.push(`Program: ${info.exePath}`, `Data: ${info.dataDir}`, `Clips: ${info.clipsDir}`);
  return lines.filter(Boolean).join("\n");
}

export default function AboutSection({
  version,
  native,
  monitors,
  pref,
  onShortcuts,
  onLog,
  onOpenClips,
}: {
  version: string;
  native: boolean;
  monitors: MonitorInfo[];
  /** Settings' "betas too" choice. */
  pref?: "auto" | "stable" | "beta";
  onShortcuts: () => void;
  onLog: () => void;
  onOpenClips: () => void;
}) {
  const [info, setInfo] = useState<Info | null>(null);
  const [withPaths, setWithPaths] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    void lastshot.aboutInfo().then(setInfo, () => setInfo(null));
  }, []);
  const up = useUpdates();
  const { primary } = newsFor(up, version, pref);
  // What's new in this version: from the release before it.
  const before = up.releases.find((r) => compareVersions(r.version, version) < 0)?.version;
  const copy = () => {
    void navigator.clipboard?.writeText(systemInfo({ version, commit: COMMIT, date: DATE, info, monitors, withPaths })).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    });
  };
  return (
    <Section id="app-about" category="app" title="About" description={PITCH}>
      <Row label="About" hint={`${PROMISES.join(". ")}.`}>
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className={link} onClick={() => void lastshot.openAboutLink("repo")} data-testid="about-repo">
            {t("about.source")}
          </button>
          <button type="button" className={link} onClick={() => void lastshot.openAboutLink("issues")} data-testid="about-report" title={ISSUES_URL}>
            {t("about.report")}
          </button>
        </div>
      </Row>
      <Row
        label="Version"
        hint={
          <span className="select-text whitespace-normal break-words" data-testid="about-version">
            Lastshot {version}
            {native ? "" : " (browser preview)"}
            {info ? ` · ${info.edition} · ${info.arch}` : ""}
            {COMMIT ? ` · commit ${COMMIT}` : ""}
            {DATE ? ` · ${DATE}` : ""}
            {info?.exeBytes ? ` · everything in ${mb(info.exeBytes)}` : ""}
          </span>
        }
      >
        <div className="flex flex-wrap items-center justify-end gap-2">
          {primary && (
            <button type="button" className="flex items-center gap-1.5 rounded-lg border border-accent/40 bg-accent/10 px-3 py-1.5 text-[12px] font-semibold text-accent-fg hover:bg-accent/20" onClick={() => openWhatsNew(primary.version)} data-testid="about-update">
              <span className="h-1.5 w-1.5 rounded-full bg-accent" aria-hidden />
              {versionLabel(primary.version)} is out
            </button>
          )}
          <button type="button" onClick={() => void checkNow(true)} disabled={up.checking} className={link} data-testid="about-check" title={up.checkError ?? undefined}>
            {up.checking ? "Checking…" : up.checkError ? "Couldn't check: try again" : "Check now"}
          </button>
        </div>
      </Row>
      <Row label="Folders" hint="Where Lastshot keeps things. Your clips and screenshots are yours: nothing here is deleted by an update or an uninstall.">
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className={link} onClick={onOpenClips}>
            Open clips
          </button>
          <button type="button" className={link} onClick={() => void lastshot.openDataFolder()}>
            Open data
          </button>
          <button type="button" className={link} onClick={() => void lastshot.openLogFolder()}>
            Open logs
          </button>
        </div>
      </Row>
      <Row label="Report a problem" hint="Copies what a bug report needs: version, Windows, graphics card and displays. No user name.">
        <div className="flex flex-wrap items-center justify-end gap-3">
          <label className="flex items-center gap-1.5 text-[11.5px] text-ink-3">
            <input type="checkbox" checked={withPaths} onChange={(e) => setWithPaths(e.target.checked)} /> with folder paths
          </label>
          <button type="button" className={link} onClick={copy} data-testid="about-copy">
            {copied ? "Copied" : "Copy system info"}
          </button>
        </div>
      </Row>
      <Row label="Licences" hint={t("about.licence")}>
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className={link} onClick={() => void lastshot.openAboutLink("licence")}>
            MIT
          </button>
          <button type="button" className={link} onClick={() => void lastshot.openAboutLink("notices")}>
            {t("about.notices")}
          </button>
        </div>
      </Row>
      <Row label="Help" hint="F1 shows every shortcut that works where you are. The log says what Lastshot did.">
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className={link} onClick={onShortcuts}>
            {t("about.keys")}
          </button>
          <button type="button" className={link} onClick={onLog}>
            {t("about.log")}
          </button>
        </div>
      </Row>
      <Row label="What's new" hint={`In ${versionLabel(version)}, with every change and fix since the version before.`}>
        <button type="button" className={link} onClick={() => openWhatsNew(version, before)} data-testid="about-news">
          What's new
        </button>
      </Row>
    </Section>
  );
}
