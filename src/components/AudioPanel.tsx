/// <reference types="vite/client" />
import { useEffect, useState, type ComponentType } from "react";
import CablesModule from "lastshot-cables";
import pro from "lastshot-pro";
import DevicesSection from "./DevicesSection";

/**
 * Audio: where your sound plays and what your microphone is (a quick switch), every app's volume and output, keys for both, and the guard that keeps Windows from moving them. Extra sections (Device EQ, the Voicemeeter remote) come from the Pro build.
 */

type Toast = (tone: "ok" | "err" | "warn" | "info", title: string, body?: string, action?: { label: string; run: () => void }) => void;

/**
 * Lastshot Pro: the Cables section, when this build has it (the
 * `lastshot-cables` alias, VITE_PRO_CABLES=1). The free build gets null.
 */
type CablesSlot = ComponentType<{ live: boolean; onToast: Toast; onCableIds?: (ids: Set<string>) => void }>;
const CablesSection = CablesModule as CablesSlot | null;
const NO_CABLES = new Set<string>();

/** True while this window is shown (not hidden to the tray, not minimised). */
function useWindowShown(): boolean {
  const [shown, setShown] = useState(true);
  useEffect(() => {
    let alive = true;
    const check = async () => {
      if (document.visibilityState !== "visible") return alive && setShown(false);
      const w = window.__TAURI__?.window?.getCurrentWindow() as
        | { isVisible?: () => Promise<boolean>; isMinimized?: () => Promise<boolean> }
        | undefined;
      try {
        const vis = w?.isVisible ? await w.isVisible() : true;
        const min = w?.isMinimized ? await w.isMinimized() : false;
        if (alive) setShown(vis && !min);
      } catch {
        if (alive) setShown(true);
      }
    };
    void check();
    const t = window.setInterval(() => void check(), 1000);
    document.addEventListener("visibilitychange", check);
    return () => {
      alive = false;
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", check);
    };
  }, []);
  return shown;
}

export default function AudioPanel({ active = true, onToast }: { active?: boolean; onToast: Toast }) {
  /** Outputs that are Lastshot cables (Pro): the cables section reports them; the apps list reads them from the guard. */
  const [, setCableIds] = useState<Set<string>>(NO_CABLES);
  const shown = useWindowShown();
  const live = active && shown;

  return (
    <div className="space-y-5">
      <DevicesSection live={live} onToast={onToast} />

      {CablesSection && <CablesSection live={live} onToast={onToast} onCableIds={setCableIds} />}

      {/* Extra sections from an extension module (none in the free build). */}
      {pro.audioSections.map((Section, i) => (
        <Section key={i} live={live} onToast={onToast} />
      ))}

    </div>
  );
}
