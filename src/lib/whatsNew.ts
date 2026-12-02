/**
 * "What's new": a few plain lines per version, shown once after an update
 * (a toast with a link to About) and kept in About. Newest first. A fresh
 * install shows nothing: it has seen no older version.
 */
export interface News {
  version: string;
  lines: string[];
}

export const NEWS: News[] = [
  {
    version: "2.0.0",
    lines: [
      "A welcome that asks only what matters: start with Windows and the update check.",
      "Notifications say Lastshot with its icon; click one to open the clip, or use Show in folder.",
      "About Lastshot: version, licences and links. Restart notice after a crash.",
      "A clean uninstall: the sign-in entries go, your clips and settings stay.",
    ],
  },
];

const SEEN = "lastshot.seenVersion";

export function seenVersion(): string | null {
  try {
    return localStorage.getItem(SEEN);
  } catch {
    return null;
  }
}
export function markSeen(v: string): void {
  try {
    localStorage.setItem(SEEN, v);
  } catch {
    /* storage unavailable: it just shows again next time */
  }
}

/** The numeric part of a version ("2.0.0-beta.2+abc" -> "2.0.0"). */
export const baseVersion = (v: string): string => v.replace(/[-+].*$/, "");

/** What to tell now: nothing on a fresh install or when already seen, else the newest entry up to this version. */
export function newsToShow(current: string, seen: string | null): News | null {
  const cur = baseVersion(current);
  if (seen === null || baseVersion(seen) === cur) return null;
  return NEWS.find((n) => n.version === cur) ?? null;
}
