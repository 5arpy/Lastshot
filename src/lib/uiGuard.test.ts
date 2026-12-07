import { beforeEach, describe, expect, it } from "vitest";
import { _held, _resetGuard, heldFor, hold, noteLongTask, release, setShowing, SLOW_TASK_MS } from "./uiGuard";

describe("the page's half of the UI watchdog", () => {
  beforeEach(() => _resetGuard());

  it("a hold matches its tab only while it shows the same page", () => {
    hold("t4", "lastshot://notes/Welcome", "hang", "6 s");
    expect(heldFor(_held(), "t4", "lastshot://notes/Welcome")?.why).toBe("hang");
    expect(heldFor(_held(), "t4", "lastshot://home")).toBeUndefined();
    expect(heldFor(_held(), "t5", "lastshot://notes/Welcome")).toBeUndefined();
    release("t4");
    expect(_held()).toHaveLength(0);
  });

  it("one task of seconds holds the showing tab; the page's own start does not", () => {
    setShowing("t4", "lastshot://notes/Welcome");
    expect(noteLongTask(SLOW_TASK_MS + 10, 1000, 1000)).toBe(false); // during the start
    expect(noteLongTask(SLOW_TASK_MS + 10, 10_000, 10_000)).toBe(true);
    expect(_held()[0]).toMatchObject({ tab: "t4", why: "slow" });
  });

  it("three slow tasks in 20 s hold it; spread out they do not", () => {
    setShowing("t2", "C:\\v.mp4");
    expect(noteLongTask(1600, 10_000, 10_000)).toBe(false);
    expect(noteLongTask(1600, 40_000, 40_000)).toBe(false);
    expect(noteLongTask(1600, 45_000, 45_000)).toBe(false);
    expect(noteLongTask(1600, 50_000, 50_000)).toBe(true);
  });

  it("nothing is held when no tab shows", () => {
    expect(noteLongTask(SLOW_TASK_MS * 2, 10_000, 10_000)).toBe(false);
    expect(_held()).toHaveLength(0);
  });
});
