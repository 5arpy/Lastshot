/** What is inside the file on show (tracks, chapters), read once per file; empty for pictures and unknown formats. */
import { useEffect, useState } from "react";
import { lastshot } from "../lib/bridge";
import type { FileMediaInfo } from "../lib/types";

export function useMediaInfo(path: string, enabled: boolean): FileMediaInfo | null {
  const [info, setInfo] = useState<{ path: string; info: FileMediaInfo } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    void lastshot
      .fileMediaInfo(path)
      .then((i) => alive && setInfo({ path, info: i }))
      .catch(() => alive && setInfo(null));
    return () => {
      alive = false;
    };
  }, [path, enabled]);
  return enabled && info && info.path === path ? info.info : null;
}
