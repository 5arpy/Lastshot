/** What a window's running jobs say to a quit: the sentences Rust adds to the "Quit Lastshot?" question. */
export function workSentences(jobs: { label: string; detail?: string; state: string }[]): string[] {
  const running = jobs.filter((j) => j.state === "run");
  if (!running.length) return [];
  const name = (j: { label: string; detail?: string }) => (j.detail ? `${j.label} (${j.detail})` : j.label);
  if (running.length === 1) return [`${name(running[0])} is still running. Quitting stops it.`];
  const names = running.slice(0, 3).map((j) => j.label);
  return [`${running.length} jobs are still running (${names.join(", ")}${running.length > 3 ? ", …" : ""}). Quitting stops them.`];
}
