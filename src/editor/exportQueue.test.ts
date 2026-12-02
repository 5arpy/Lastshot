import { describe, expect, it } from "vitest";
import { clearQueue, emptyQueue, enqueue, queueText, removeItem, setPaused, takeNext } from "./exportQueue";

describe("export queue", () => {
  it("runs in the order asked and keeps the snapshot it was given", () => {
    let q = emptyQueue<{ n: number }>();
    const a = { n: 1 };
    q = enqueue(q, "Exporting", "A", a).q;
    q = enqueue(q, "Exporting", "B", { n: 2 }).q;
    a.n = 99; // the edit changed later: the order holds the same object it was handed
    const t = takeNext(q);
    expect(t.next?.detail).toBe("A");
    expect(t.q.items).toHaveLength(1);
    expect(takeNext(t.q).next?.detail).toBe("B");
    expect(takeNext(takeNext(t.q).q).next).toBeNull();
  });
  it("pause holds the next one back until resumed", () => {
    let q = enqueue(emptyQueue<number>(), "x", "A", 1).q;
    q = setPaused(q, true);
    expect(takeNext(q).next).toBeNull();
    expect(queueText(q)).toBe("1 waiting (paused)");
    expect(takeNext(setPaused(q, false)).next?.work).toBe(1);
  });
  it("removes one or clears all, and says so", () => {
    let q = emptyQueue<number>();
    const a = enqueue(q, "x", "A", 1);
    const b = enqueue(a.q, "x", "B", 2);
    expect(removeItem(b.q, a.item.id).items.map((i) => i.detail)).toEqual(["B"]);
    expect(clearQueue(b.q).items).toHaveLength(0);
    expect(queueText(emptyQueue())).toBe("");
    expect(queueText(setPaused(emptyQueue(), true))).toBe("Queue paused");
  });
});

import { loadQueue, saveQueue } from "./exportQueue";

describe("export queue between runs", () => {
  const store = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
  };
  it("comes back held, in order, and an empty queue leaves nothing behind", () => {
    const s = store();
    let q = enqueue(emptyQueue<{ file: string }>(), "Exporting", "A", { file: "a" }).q;
    q = enqueue(q, "Exporting", "B", { file: "b" }).q;
    saveQueue(q, s);
    const back = loadQueue<{ file: string }>(s);
    expect(back.paused).toBe(true);
    expect(back.items.map((i) => i.detail)).toEqual(["A", "B"]);
    expect(enqueue(back, "x", "C", { file: "c" }).item.id).toBe(3);
    saveQueue(emptyQueue(), s);
    expect(loadQueue(s).items).toHaveLength(0);
  });
  it("survives garbage", () => {
    expect(loadQueue({ getItem: () => "{nope" }).items).toEqual([]);
  });
});
