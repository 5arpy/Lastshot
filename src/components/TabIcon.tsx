/** Small line icons for the tabs (16 px grid, stroke = current colour). */
const PATHS: Record<string, string> = {
  home: "M2.5 7.2 8 2.8l5.5 4.4V13a.5.5 0 0 1-.5.5H9.5V10h-3v3.5H3a.5.5 0 0 1-.5-.5z",
  clips: "M2.5 3.5h11v9h-11zM2.5 6h11M2.5 10h11M5 3.5v9M11 3.5v9",
  editor: "M2.5 4h11M2.5 8h7M2.5 12h9M11.5 6.5v3M14 6.5v3M13 2.5v3",
  studio: "M2.5 3.5h11v7h-11zM6 13.5h4M8 10.5v3M6.5 5.5l3 1.5-3 1.5z",
  audio: "M3.5 3v10M8 3v10M12.5 3v10M2 10h3M6.5 5.5h3M11 8.5h3",
  notes: "M3.5 2.5h9v11h-9zM5.5 5.5h5M5.5 8h5M5.5 10.5h3",
  settings:
    "M8 5.6a2.4 2.4 0 1 0 0 4.8 2.4 2.4 0 0 0 0-4.8zM8 1.8v1.6M8 12.6v1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M1.8 8h1.6M12.6 8h1.6M3.6 12.4l1.1-1.1M11.3 4.7l1.1-1.1",
  viewer: "M2.5 3.5h11v9h-11zM6.8 6l3.4 2-3.4 2z",
  newtab: "M8 3.5v9M3.5 8h9",
  replay: "M3 8a5 5 0 1 0 1.6-3.7M3 3v2.5h2.5M8 5.5V8l1.8 1.2",
  snip: "M2.5 5.5v-2a1 1 0 0 1 1-1h2M10.5 2.5h2a1 1 0 0 1 1 1v2M13.5 10.5v2a1 1 0 0 1-1 1h-2M5.5 13.5h-2a1 1 0 0 1-1-1v-2",
  record: "M2.5 3.5h11v8h-11zM6 14h4M8 11.5V14M8 6a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z",
  folder: "M2 4.5a1 1 0 0 1 1-1h3l1.5 1.7H13a1 1 0 0 1 1 1V11.5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z",
  picture: "M2.5 3.5h11v9h-11zM2.5 11l3.5-3.5 2.5 2.5 2-2 3 3M10.5 6.2h.01",
  sound: "M6 12V4.2l6-1.2v7.8M6 12a1.6 1.6 0 1 1-1.6-1.6A1.6 1.6 0 0 1 6 12zm6-1.2a1.6 1.6 0 1 1-1.6-1.6 1.6 1.6 0 0 1 1.6 1.6z",
  commands: "M3 4.5 7 8l-4 3.5M8.5 12h4.5",
  search: "M7 12a5 5 0 1 0 0-10 5 5 0 0 0 0 10zM10.8 10.8l3.2 3.2",
  file: "M4 2.5h5l3 3v8H4zM9 2.5v3h3",
  text: "M3.5 2.5h9v11h-9zM5.5 5h5M5.5 7.5h5M5.5 10h5M5.5 12h2.5",
  pdf: "M3.5 2.5h6l3 3v8h-9zM9.5 2.5v3h3M5.5 9.5h5M5.5 11.5h3",
  project: "M2.5 4.5V12a.5.5 0 0 0 .5.5h10a.5.5 0 0 0 .5-.5V5.5H8L6.5 3.5H3a.5.5 0 0 0-.5.5z",
};

export default function TabIcon({ kind, className }: { kind: string; className?: string }) {
  return (
    <svg viewBox="0 0 16 16" className={className} fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
      <path d={PATHS[kind] ?? PATHS.viewer} />
    </svg>
  );
}
