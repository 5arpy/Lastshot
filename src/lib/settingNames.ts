/**
 * The name of a setting as it reads on screen ("Light recording for games"), so an undo toast says
 * "Undone: Light recording for games off" and not a name made from the field ("Change performance mode").
 * Each Settings row registers its label under its key while it is mounted; the names stay after it unmounts.
 */
const names = new Map<string, string>();

export function rememberSettingName(key: string, label: string): void {
  if (key && label) names.set(key, label);
}

/** "bufferSeconds" -> "Buffer seconds" (a field no row has named yet). */
const fromKey = (k: string) => {
  const w = k.replace(/([A-Z])/g, " $1").toLowerCase();
  return w.charAt(0).toUpperCase() + w.slice(1);
};

export const settingName = (key: string): string => names.get(key) ?? fromKey(key);

/** A value step's label and its reverse ("Replay length 30 -> 60" / "Replay length 60 -> 30"), told by settingsLabel. */
const reverses = new Map<string, string>();
export function rememberUndone(label: string, undone: string): void {
  if (reverses.size > 300) reverses.delete(reverses.keys().next().value as string);
  reverses.set(label, undone);
}

/**
 * The toast after Undo reads the state it went back to: a value step reads reversed ("Undone: Light recording for games on -> off"),
 * a label ending in a switch's state flips it ("... off"). A value step named before this run started stays as it was.
 */
export const undoneLabel = (label: string): string =>
  reverses.get(label) ?? (label.includes(" -> ") ? label : label.replace(/ (on|off)$/, (_m, s: string) => (s === "on" ? " off" : " on")));

// Settings the Home chips and Quick settings change before any Settings row has been drawn: their names as on screen.
for (const [k, l] of Object.entries({ bufferSeconds: "Length", performanceMode: "Light recording for games", targetFps: "Frame rate" })) rememberSettingName(k, l);
