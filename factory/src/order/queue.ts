import { usesSlot, type ItemState } from "../core/states";

/** A queue item. `position` is its current queue index; it counts only in a slot state. */
export interface OrderItem {
  id: string;
  state: ItemState;
  position?: number;
}

/** The owner wants `id` at `position` (0-based; clamped to the queue). */
export interface Pin {
  id: string;
  position: number;
}

type Placement = [id: string, at: number];

/**
 * Orders the queue. Pinned items and slot items keep their positions; the agent's proposal
 * (`items` order) fills the rest. Pure: no I/O, and the input is not changed.
 */
export function orderQueue(items: readonly OrderItem[], pins: readonly Pin[]): string[] {
  const n = items.length;
  const byId = indexItems(items);
  if (n === 0) return [];

  const pinned = pinnedPositions(byId, pins, n);

  // Fixed items: pins first, then slot items. Each group is placed by (position, id).
  const pinPlacements: Placement[] = [...pinned].sort(byPositionThenId);
  const slotPlacements: Placement[] = [];
  for (const item of items) {
    if (pinned.has(item.id) || !usesSlot(item.state) || item.position === undefined) continue;
    slotPlacements.push([item.id, clampPosition(item.position, n)]);
  }
  slotPlacements.sort(byPositionThenId);

  const placed: (string | undefined)[] = new Array<string | undefined>(n).fill(undefined);
  const fixedIds = new Set<string>();
  for (const [id, want] of [...pinPlacements, ...slotPlacements]) {
    placed[nearestFree(placed, want)] = id;
    fixedIds.add(id);
  }

  // Free items keep the order of `items` and fill the positions that are left.
  const free = items.filter((item) => !fixedIds.has(item.id)).map((item) => item.id);
  const order: string[] = [];
  let next = 0;
  for (let p = 0; p < n; p++) {
    const id = placed[p] ?? free[next++];
    if (id === undefined) throw new Error("orderQueue: unfilled position");
    order.push(id);
  }
  return order;
}

/** Maps each item ID to its item. Throws on a duplicate ID. */
function indexItems(items: readonly OrderItem[]): Map<string, OrderItem> {
  const byId = new Map<string, OrderItem>();
  for (const item of items) {
    if (byId.has(item.id)) throw new RangeError(`duplicate queue item: ${item.id}`);
    byId.set(item.id, item);
  }
  return byId;
}

/** The pins of items in the queue, each with its clamped position. Throws on a duplicate pin. */
function pinnedPositions(byId: ReadonlyMap<string, OrderItem>, pins: readonly Pin[], n: number): Map<string, number> {
  const pinned = new Map<string, number>();
  for (const pin of pins) {
    if (!byId.has(pin.id)) continue;
    if (pinned.has(pin.id)) throw new RangeError(`duplicate pin: ${pin.id}`);
    pinned.set(pin.id, clampPosition(pin.position, n));
  }
  return pinned;
}

/** The position itself if free, else the nearest free one after it, else the nearest before it. */
function nearestFree(placed: readonly (string | undefined)[], want: number): number {
  for (let p = want; p < placed.length; p++) {
    if (placed[p] === undefined) return p;
  }
  for (let p = want - 1; p >= 0; p--) {
    if (placed[p] === undefined) return p;
  }
  throw new Error("orderQueue: no free position");
}

function clampPosition(position: number, n: number): number {
  if (Number.isNaN(position)) throw new RangeError("queue position is NaN");
  return Math.min(n - 1, Math.max(0, Math.trunc(position)));
}

function byPositionThenId(a: Placement, b: Placement): number {
  return a[1] - b[1] || compareText(a[0], b[0]);
}

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
