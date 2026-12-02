import { isTauri } from "./bridge";

/**
 * Warm loading: code and data that the next open would wait on is loaded in
 * advance, only while the PC is idle (warm.rs decides: CPU, RAM, no game in
 * front, Settings › Performance › "Load ahead while idle").
 */
const ask = (item: string): Promise<boolean> => {
  const inv = (window as unknown as { __TAURI_INTERNALS__?: { invoke: (c: string, a?: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__?.invoke;
  if (!isTauri() || !inv) return Promise.resolve(false);
  return inv("warm_ask", { item }).then((v) => v === true, () => false);
};

/** Runs `steps` one by one, each after the scheduler says the PC is idle; stops at the first "not now". */
export async function warmSteps(item: string, steps: Array<() => Promise<unknown>>): Promise<number> {
  let done = 0;
  for (const step of steps) {
    if (!(await ask(item))) break;
    try {
      await step();
    } catch {
      /* a chunk that fails to load is loaded again when it is needed */
    }
    done++;
    await new Promise((r) => setTimeout(r, 250));
  }
  return done;
}
