/**
 * The string table. New screens take their words from here through `t()`, so
 * a translation later is one more table and no change in any component. Only
 * English exists for now; a missing key shows the English text, and a key
 * missing from English shows the key itself (a visible bug, never a blank).
 * `{name}` in a string is filled from the values.
 */
const en = {
  "welcome.title": "Welcome to Lastshot",
  "welcome.startup": "Start with Windows",
  "welcome.startup.hint": "Opens quietly in the tray at sign-in, so instant replay is already running when your game starts.",
  "welcome.updates": "Tell me when a new version is out",
  "welcome.updates.hint": "One request to GitHub when Lastshot starts and once a day, never during a game. Nothing installs without your click.",
  "welcome.keys": "Your keys",
  "welcome.keys.more": "Press F1 any time to see every shortcut.",
  "about.title": "About Lastshot",
  "about.licence": "Lastshot is free and open source (MIT). It is built from open-source libraries, each under its own permissive licence.",
  "about.report": "Report a problem",
  "about.source": "Source code",
  "about.notices": "Third-party licences",
  "about.keys": "Keyboard shortcuts",
  "about.log": "Show the log",
  "news.title": "Lastshot {version}",
  "news.open": "What's new",
  "crash.restarted": "Lastshot restarted after a crash",
  "crash.restarted.body": "Instant replay started fresh, so the last seconds before the crash were not kept.",
  "crash.unclean": "Lastshot did not close normally last time",
  "crash.unclean.body": "A crash, power cut or Windows shutdown ended it. Instant replay is on again.",
  "crash.log": "Show the log",
  "error.restart": "Restart Lastshot",
  "error.log": "Open the log folder",
} as const;

export type StringKey = keyof typeof en;
type Table = Partial<Record<StringKey, string>>;
const tables: Record<string, Table> = { en };
let current = "en";

/** Adds or replaces a language table (a translation file calls this once). */
export function addLanguage(code: string, table: Table): void {
  tables[code] = table;
}
export function setLanguage(code: string): void {
  current = tables[code] ? code : "en";
}

export function t(key: StringKey, values?: Record<string, string | number>): string {
  const raw = tables[current]?.[key] ?? en[key] ?? key;
  return values ? raw.replace(/\{(\w+)\}/g, (m, k: string) => (k in values ? String(values[k]) : m)) : raw;
}
