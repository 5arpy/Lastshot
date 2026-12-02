/** The basic templates (Free): every one is plain Markdown the user can edit. */
export interface Template {
  id: string;
  name: string;
  about: string;
  /** The default note name. */
  title: (d: Date) => string;
  body: (name: string, d: Date) => string;
}

const long = (d: Date) => d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
export const dayName = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export const TEMPLATES: Template[] = [
  { id: "blank", name: "Blank note", about: "Start empty", title: () => "Untitled", body: () => "" },
  {
    id: "daily",
    name: "Daily note",
    about: "A page for today: plan, notes, to-dos",
    title: dayName,
    body: (_n, d) => `${long(d)}\n\n## Plan\n\n- [ ] \n\n## Notes\n\n`,
  },
  {
    id: "review",
    name: "Clip review",
    about: "What happened, what to fix, next time",
    title: () => "Clip review",
    body: (n) => `# ${n}\n\nPut a clip here: type / then Clip card.\n\n## What went well\n\n- \n\n## What to fix\n\n- [ ] \n\n## Next time\n\n- [ ] \n`,
  },
  {
    id: "session",
    name: "Game session",
    about: "Goal, warm-up, notes, moments",
    title: (d) => `${dayName(d)} Session`,
    body: (_n, d) => `${long(d)}\n\n## Goal\n\n- [ ] \n\n## Notes\n\n\n## Moments\n\n`,
  },
  { id: "checklist", name: "Checklist", about: "A list of to-dos", title: () => "Checklist", body: (n) => `# ${n}\n\n- [ ] \n- [ ] \n- [ ] \n` },
];
