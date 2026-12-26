import { describe, expect, it } from "vitest";
import { orderQueue, type OrderItem, type Pin } from "../../src/order/queue";

const q = (id: string): OrderItem => ({ id, state: "queued" });
const queued = (...ids: string[]) => ids.map(q);

describe("orderQueue", () => {
  it("keeps the order of the agent when there are no pins", () => {
    expect(orderQueue(queued("a", "b", "c"), [])).toEqual(["a", "b", "c"]);
    expect(orderQueue([], [])).toEqual([]);
  });

  it("keeps a pin at its position, and the other items keep their relative order", () => {
    expect(orderQueue(queued("a", "b", "c", "d"), [{ id: "c", position: 0 }])).toEqual([
      "c", "a", "b", "d",
    ]);
    expect(orderQueue(queued("a", "b", "c", "d"), [{ id: "a", position: 3 }])).toEqual([
      "b", "c", "d", "a",
    ]);
    expect(orderQueue(queued("a", "b", "c", "d"), [{ id: "b", position: 2 }])).toEqual([
      "a", "c", "b", "d",
    ]);
  });

  it("keeps all pins together", () => {
    const pins: Pin[] = [
      { id: "d", position: 0 },
      { id: "b", position: 3 },
    ];
    const out = orderQueue(queued("a", "b", "c", "d", "e"), pins);
    expect(out).toEqual(["d", "a", "c", "b", "e"]);
    for (const p of pins) expect(out[p.position]).toBe(p.id);
  });

  it("is not changed by a new proposal of the agent for pinned items", () => {
    const pins: Pin[] = [{ id: "b", position: 1 }];
    const one = orderQueue(queued("a", "b", "c", "d"), pins);
    const two = orderQueue(queued("d", "c", "b", "a"), pins);
    expect(one.indexOf("b")).toBe(1);
    expect(two.indexOf("b")).toBe(1);
    expect(one.filter((x) => x !== "b")).toEqual(["a", "c", "d"]);
    expect(two.filter((x) => x !== "b")).toEqual(["d", "c", "a"]);
  });

  it("does not move an item in a slot", () => {
    const items: OrderItem[] = [
      q("a"),
      q("b"),
      { id: "run", state: "spec", position: 2 },
      q("c"),
    ];
    const out = orderQueue(items, []);
    expect(out[2]).toBe("run");
    expect(out.filter((x) => x !== "run")).toEqual(["a", "b", "c"]);
  });

  it("keeps a slot item at its position at the top, whatever the proposal", () => {
    const items: OrderItem[] = [q("a"), q("b"), { id: "run", state: "spec", position: 0 }];
    expect(orderQueue(items, [])).toEqual(["run", "a", "b"]);
  });

  it("treats an item in a state without a slot as free, also when it has a position", () => {
    const items: OrderItem[] = [
      { id: "a", state: "queued", position: 2 },
      { id: "b", state: "blocked", position: 0 },
      { id: "c", state: "queued_for_build", position: 1 },
    ];
    expect(orderQueue(items, [])).toEqual(["a", "b", "c"]);
  });

  it("lets a pin win over a slot item for the same position", () => {
    const items: OrderItem[] = [
      { id: "run", state: "spec", position: 0 },
      q("a"),
      q("b"),
    ];
    const out = orderQueue(items, [{ id: "a", position: 0 }]);
    expect(out[0]).toBe("a");
    expect(out).toContain("run");
    expect(out).toHaveLength(3);
  });

  it("moves a second pin for the same position to the next free position", () => {
    const out = orderQueue(queued("a", "b", "c"), [
      { id: "b", position: 0 },
      { id: "a", position: 0 },
    ]);
    expect(out).toEqual(["a", "b", "c"]);
  });

  it("clamps a pin position that is out of range", () => {
    expect(orderQueue(queued("a", "b", "c"), [{ id: "a", position: 99 }])).toEqual(["b", "c", "a"]);
    expect(orderQueue(queued("a", "b", "c"), [{ id: "c", position: -5 }])).toEqual(["c", "a", "b"]);
  });

  it("ignores a pin for an unknown id", () => {
    expect(orderQueue(queued("a", "b"), [{ id: "zzz", position: 0 }])).toEqual(["a", "b"]);
  });

  it("gives each id exactly once", () => {
    const items = queued("a", "b", "c", "d", "e", "f");
    const pins: Pin[] = [
      { id: "f", position: 0 },
      { id: "e", position: 0 },
      { id: "a", position: 5 },
      { id: "b", position: 5 },
    ];
    const out = orderQueue(items, pins);
    expect([...out].sort()).toEqual(["a", "b", "c", "d", "e", "f"]);
  });

  it("is idempotent: the same input gives the same order, and the order is stable", () => {
    const items = queued("a", "b", "c", "d");
    const pins: Pin[] = [{ id: "c", position: 0 }];
    const first = orderQueue(items, pins);
    expect(orderQueue(items, pins)).toEqual(first);
    expect(orderQueue(first.map(q), pins)).toEqual(first);
  });

  it("is stable when the output is fed back with a slot item", () => {
    const items: OrderItem[] = [q("a"), { id: "run", state: "spec", position: 1 }, q("b")];
    const first = orderQueue(items, []);
    const again = orderQueue(
      first.map((id, i) => (id === "run" ? { id, state: "spec" as const, position: i } : q(id))),
      [],
    );
    expect(again).toEqual(first);
  });

  it("does not change its input", () => {
    const items = Object.freeze(queued("a", "b").map((i) => Object.freeze(i)));
    const pins = Object.freeze([Object.freeze({ id: "b", position: 0 })]);
    expect(orderQueue(items, pins)).toEqual(["b", "a"]);
  });

  it("throws RangeError for a duplicate id", () => {
    expect(() => orderQueue(queued("a", "a"), [])).toThrow(RangeError);
  });
});
