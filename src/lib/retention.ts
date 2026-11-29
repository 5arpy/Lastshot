/**
 * "Delete old clips": the rules for the typed days. Off (0) is the default and
 * only a deliberately typed positive number turns the rule on; a shorter
 * rule that would move existing clips asks first (Cancel is the default).
 */

/** True when `next` starts or tightens a rule (so it may move clips at the next start). */
export function retentionTightens(current: number, next: number): boolean {
  return next > 0 && (!(current > 0) || next < current);
}

export function retentionConfirmBody(count: number, days: number): string {
  return `This moves ${count} clip${count === 1 ? "" : "s"} older than ${days} day${days === 1 ? "" : "s"} to the Recycle Bin at the next start. Starred clips stay. Restore brings them back.`;
}

/**
 * Whether the new days may be saved: true at once when nothing would move,
 * otherwise the user's answer. A preview that fails cannot say how many
 * clips would move, so it asks without a count.
 */
export async function retentionAllowed(
  current: number,
  next: number,
  preview: (days: number) => Promise<{ count: number }>,
  ask: (o: { title: string; body: string; confirmLabel: string; danger: boolean }) => Promise<boolean>,
): Promise<boolean> {
  if (!retentionTightens(current, next)) return true;
  let count: number | null = null;
  try {
    count = (await preview(next)).count;
  } catch {
    count = null;
  }
  if (count === 0) return true;
  return ask({
    title: `Delete clips older than ${next} day${next === 1 ? "" : "s"}?`,
    body: count === null ? `This moves clips older than ${next} day${next === 1 ? "" : "s"} to the Recycle Bin at the next start. Starred clips stay.` : retentionConfirmBody(count, next),
    confirmLabel: "Turn on",
    danger: true,
  });
}
