import { useEffect, useRef, useState } from "react";
import { etaLabel, etaSeconds, etaUpdate, type Eta } from "../lib/eta";

/**
 * " · 12 s left" beside a progress bar: warm-up, a smoothed rate, a restart
 * when the work starts over (see lib/eta.ts). `id` names the run: a new id
 * starts a new estimate. Renders nothing while it can't tell yet.
 */
export default function EtaText({ p, id }: { p: number | null | undefined; id?: string | number }) {
  const state = useRef<{ id: string | number | undefined; s: Eta | null }>({ id, s: null });
  const [now, setNow] = useState(() => Date.now());
  if (state.current.id !== id) state.current = { id, s: null };
  if (p == null) state.current.s = null;
  else state.current.s = etaUpdate(state.current.s, p, Date.now());
  const active = p != null && p < 1;
  useEffect(() => {
    if (!active) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [active]);
  const text = etaLabel(etaSeconds(state.current.s, Math.max(now, Date.now())));
  return text ? <> · {text}</> : null;
}
