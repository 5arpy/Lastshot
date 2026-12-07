import { appScope } from "./history/ops";

/** The settings steps Home itself recorded (a Length chip, a Quick setting, the control bar): Home's Ctrl+Z / Ctrl+Y step only these. */
export const homeSteps = new Set<number>();

/** Whether Home's key has a Home step to go over: a step made on another surface (a Settings tab) is never Home's to undo. */
export function homeCan(dir: "undo" | "redo"): boolean {
  const sc = appScope();
  const cur = sc.tree.cur;
  return dir === "undo" ? sc.canUndo && homeSteps.has(cur.id) : sc.canRedo && cur.follow !== null && homeSteps.has(cur.follow);
}
