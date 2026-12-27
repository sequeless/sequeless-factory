import { describe, expect, it } from "vitest";
import { detectOwnerMoves } from "../../src/order/pins";

const ids = (moves: { id: string }[]) => moves.map((m) => m.id);

describe("detectOwnerMoves", () => {
  it("gives no move for equal orders", () => {
    expect(detectOwnerMoves(["a", "b", "c"], ["a", "b", "c"])).toEqual([]);
    expect(detectOwnerMoves([], [])).toEqual([]);
  });

  it("reports one item moved to the top", () => {
    expect(detectOwnerMoves(["a", "b", "c", "d"], ["c", "a", "b", "d"])).toEqual([
      { id: "c", from: 2, to: 0 },
    ]);
  });

  it("reports one item moved to the bottom", () => {
    expect(detectOwnerMoves(["a", "b", "c", "d"], ["b", "c", "d", "a"])).toEqual([
      { id: "a", from: 0, to: 3 },
    ]);
  });

  it("reports one item moved down in the middle", () => {
    expect(detectOwnerMoves(["a", "b", "c", "d", "e"], ["a", "c", "d", "b", "e"])).toEqual([
      { id: "b", from: 1, to: 3 },
    ]);
  });

  it("reports two items moved, in the current order", () => {
    const moves = detectOwnerMoves(["a", "b", "c", "d", "e", "f"], ["e", "b", "c", "d", "a", "f"]);
    expect(ids(moves)).toEqual(["e", "a"]);
    expect(moves).toEqual([
      { id: "e", from: 4, to: 0 },
      { id: "a", from: 0, to: 4 },
    ]);
  });

  it("reports a minimal set for an adjacent swap, and always the same one", () => {
    const first = detectOwnerMoves(["a", "b", "c"], ["b", "a", "c"]);
    expect(first).toHaveLength(1);
    expect(["a", "b"]).toContain(first[0]?.id);
    expect(detectOwnerMoves(["a", "b", "c"], ["b", "a", "c"])).toEqual(first);
  });

  it("ignores an item that is only in the current order (added)", () => {
    expect(detectOwnerMoves(["a", "b"], ["a", "x", "b"])).toEqual([]);
  });

  it("ignores an item that is only in the last order (removed)", () => {
    expect(detectOwnerMoves(["a", "gone", "b", "c"], ["c", "a", "b"])).toEqual([
      { id: "c", from: 3, to: 0 },
    ]);
  });

  it("reports no move for a pure insertion or removal", () => {
    expect(detectOwnerMoves(["a", "b", "c"], ["b", "c"])).toEqual([]);
    expect(detectOwnerMoves(["a", "b"], ["new", "a", "b", "new2"])).toEqual([]);
  });

  it("reports all items of a full reversal except one", () => {
    const moves = detectOwnerMoves(["a", "b", "c", "d"], ["d", "c", "b", "a"]);
    expect(moves).toHaveLength(3);
  });

  it("reports the moved item with indexes in the full input lists", () => {
    expect(detectOwnerMoves(["a", "x", "b", "c"], ["c", "a", "y", "b"])).toEqual([
      { id: "c", from: 3, to: 0 },
    ]);
  });

  it("gives equal output for equal input and does not change its input", () => {
    const last = Object.freeze(["a", "b", "c", "d"]);
    const cur = Object.freeze(["d", "a", "b", "c"]);
    const r1 = detectOwnerMoves(last, cur);
    const r2 = detectOwnerMoves([...last], [...cur]);
    expect(r1).toEqual(r2);
    expect(r1).toEqual([{ id: "d", from: 3, to: 0 }]);
  });
});
