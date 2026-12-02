/**
 * The top of Home, which is also the new-tab page (APP-MODEL 2.3, B5): the
 * pages of the modules you added, Settings and Files (every drive; files open from there), then what you
 * can still add, recent projects and the last closed tab. The address bar
 * above takes paths, places and commands (a new tab focuses it). Picking a
 * page turns this tab into it; Back comes back here.
 */
import { useEffect, useState } from "react";
import { recentProjectFiles } from "../editor/store";
import type { AppSettings, ProjectFile } from "../lib/types";
import { tabKind, type ShellLayout } from "../lib/shell";
import { PAGES } from "../lib/pages";
import { MODULES, addedModules, costText, type ModuleId } from "../lib/modules";
import { withKeys } from "../lib/shortcuts";
import TabIcon from "./TabIcon";
import { OPEN_HINT } from "../lib/openGesture";

const tile =
  "group flex items-start gap-2.5 rounded-xl border border-line bg-surface px-3 py-2.5 text-left transition-colors hover:border-accent hover:bg-surface-2";

export default function HomeLauncher({
  layout,
  settings,
  active,
  onPage,
  // Opening a single file lives in Files and the tab menu ("Open a clip or picture…").
  onOpenFile: _onOpenFile,
  onProject,
  onReopen,
  onAdd,
  onChoose,
}: {
  layout: ShellLayout;
  settings: AppSettings;
  active: boolean;
  /** Goes to a page (`lastshot://…`) in this tab, or to the tab that has it. */
  onPage: (address: string) => void;
  onOpenFile: () => void;
  onProject: (path: string) => void;
  onReopen: () => void;
  /** Adds a module (its page opens; replay starts). */
  onAdd: (id: ModuleId) => void;
  /** Opens the module picker (add or remove several). */
  onChoose: () => void;
}) {
  const [projects, setProjects] = useState<ProjectFile[]>([]);
  useEffect(() => {
    if (!active) return;
    let alive = true;
    void recentProjectFiles().then((l) => alive && setProjects(l.slice(0, 4)));
    return () => {
      alive = false;
    };
  }, [active]);
  const all = layout.windows.flatMap((w) => w.tabs);
  const isOpen = (kind: string) => kind !== "explorer" && all.some((t) => tabKind(t, layout) === kind);
  const added = addedModules(settings);
  // Pages of added modules, then Settings (always there).
  const pages = PAGES.filter((p) => p.kind === "settings" || MODULES.some((m) => m.address === p.address && added.includes(m.id)));
  const more = MODULES.filter((m) => !added.includes(m.id));

  return (
    <section data-testid="home-launcher" aria-label="Go to">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
        {pages.map((p) => (
          <button
            key={p.address}
            type="button"
            onClick={() => onPage(p.address)}
            data-testid={`home-go-${p.icon}`}
            data-kind="button"
            data-open={p.address}
            data-open-name={p.name}
            title={withKeys(isOpen(p.kind) ? `${p.name} is open: go there` : `Open ${p.name}`, "global", `go-${p.icon}`) + `
${OPEN_HINT}`}
            className={tile}
          >
            <TabIcon kind={p.icon} className="mt-0.5 h-[18px] w-[18px] shrink-0 text-ink-3 group-hover:text-accent-fg" />
            <span className="min-w-0">
              <span className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
                {p.name}
                {isOpen(p.kind) && <span title={`${p.name} is already open, in a tab here or in another Lastshot window: a click goes to it`} className="rounded bg-surface-3 px-1 text-[9.5px] font-medium text-ink-4">open</span>}
              </span>
              <span className="block text-[11px] leading-snug text-ink-3">{p.about}</span>
            </span>
          </button>
        ))}
        {pages.some((p) => p.kind === "explorer") && (
          <button
            type="button"
            onClick={() => onPage("lastshot://clips/pc")}
            data-testid="home-go-files"
            data-kind="button"
            data-open="lastshot://clips/pc"
            data-open-name="Files"
            title={`Files: every drive and folder on the PC, with your clips and shots as places; open any video, song or picture from here (or "Open a clip or picture…" in the tab menu)
${OPEN_HINT}`}
            className={tile}
          >
            <TabIcon kind="folder" className="mt-0.5 h-[18px] w-[18px] shrink-0 text-ink-3 group-hover:text-accent-fg" />
            <span className="min-w-0">
              <span className="block text-[13px] font-semibold text-ink">Files</span>
              <span className="block text-[11px] leading-snug text-ink-3">Every drive and folder; open any video, song or picture</span>
            </span>
          </button>
        )}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1.5 text-[12px] text-ink-4">
        {more.length > 0 && <span>Add:</span>}
        {more.map((m) => (
          <button
            key={m.id}
            type="button"
            data-testid={`home-add-${m.id}`}
            onClick={() => onAdd(m.id)}
            title={`${m.about}\n${costText(m, settings)}`}
            className="rounded-full border border-dashed border-line-3 px-2.5 py-0.5 font-medium text-ink-2 hover:border-accent hover:text-accent-fg"
          >
            + {m.name}
          </button>
        ))}
        <button type="button" data-testid="home-choose" onClick={onChoose} className="font-medium text-ink-3 hover:text-accent-fg hover:underline">
          {more.length ? "Choose…" : "Change what's added…"}
        </button>
        <span className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1">
          {projects.map((f) => (
            <button key={f.path} type="button" title={`${f.path}
${OPEN_HINT}`} data-open={f.path} data-open-name={f.name} onClick={() => onProject(f.path)} className="flex items-center gap-1 text-ink-2 hover:text-accent-fg hover:underline">
              <TabIcon kind="editor" className="h-3.5 w-3.5 text-ink-4" />
              {f.name}
            </button>
          ))}
          <button type="button" className="font-medium text-ink-3 hover:text-accent-fg hover:underline" onClick={onReopen} title={withKeys("Reopen the last closed tab", "global", "reopen-tab")}>
            Reopen closed tab
          </button>
        </span>
      </div>
    </section>
  );
}
