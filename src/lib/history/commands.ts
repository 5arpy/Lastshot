/**
 * Commands with an inverse, by name. A command scope (Files, the app's own
 * changes) stores `{kind, data}` in each node, so a tree can be saved and
 * loaded; the code that does and undoes each kind is registered here by the
 * module that owns it (`ops.ts` for the shared ones).
 *
 * `check` is the audio guard's `undo_check` idea for the whole app: before a
 * step is undone (or redone) it says whether it still fits ("the file is gone
 * from the Recycle Bin", "the name is taken now"). A reason means: do nothing,
 * and tell the person why.
 */
export interface CommandDef<D = unknown> {
  /** May return `{data}`: where the items landed (a restored file whose name was taken), kept for the next redo. */
  undo(data: D): Promise<void | { data: D }> | void | { data: D };
  redo(data: D): Promise<void | { data: D }> | void | { data: D };
  /** null = fine; a string = the reason it cannot be done now. */
  check?(data: D, dir: "undo" | "redo"): Promise<string | null> | string | null;
}

const registry = new Map<string, CommandDef<never>>();

export function registerCommand<D>(kind: string, def: CommandDef<D>): void {
  registry.set(kind, def as unknown as CommandDef<never>);
}

export function commandDef(kind: string): CommandDef<unknown> | undefined {
  return registry.get(kind) as unknown as CommandDef<unknown> | undefined;
}
