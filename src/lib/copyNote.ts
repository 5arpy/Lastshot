import { formatBytes } from "./format";

/** The quiet line after a copy when the clip is over the share limit setting (10 MB fits Discord free). Null when it fits or the limit is off. */
export function overLimitNote(bytes: number, limitMb: number): string | null {
  if (!(limitMb > 0) || bytes <= limitMb * 1_000_000) return null;
  return `Over the ${limitMb} MB share limit`;
}

/** "3 videos, 1.2 GB" for a multi-copy toast. */
export function totalSizeNote(count: number, bytes: number): string {
  return `${count} videos, ${formatBytes(bytes)}`;
}
