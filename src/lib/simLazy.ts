/**
 * The browser preview's simulated audio engine, loaded only when a call
 * is made outside the app (so the installed app's bundle does not carry it).
 */
type Sim = typeof import("./simAudio").simGuard;

export const simGuard = new Proxy({} as Sim, {
  get:
    (_t, key: string) =>
    (...args: unknown[]) =>
      import("./simAudio").then((m) => (m.simGuard as unknown as Record<string, (...a: unknown[]) => unknown>)[key](...args)),
});
