/** An item the owner moved. `from` and `to` are indexes in the two full input lists. */
export interface OwnerMove {
  id: string;
  from: number;
  to: number;
}

/**
 * Finds the items the owner moved in the Project. Only ids in both lists count. A moved item is
 * one outside a longest common subsequence of the two orders, so the result is the smallest set
 * of moves, and the same one every time. The result follows `currentProjectOrder`.
 */
export function detectOwnerMoves(
  lastWrittenOrder: readonly string[],
  currentProjectOrder: readonly string[],
): OwnerMove[] {
  const lastIndex = indexIds(lastWrittenOrder, "lastWrittenOrder");
  const currentIndex = indexIds(currentProjectOrder, "currentProjectOrder");

  const kept = keptIds(
    lastWrittenOrder.filter((id) => currentIndex.has(id)),
    currentProjectOrder.filter((id) => lastIndex.has(id)),
  );

  const moves: OwnerMove[] = [];
  for (const [to, id] of currentProjectOrder.entries()) {
    const from = lastIndex.get(id);
    if (from === undefined || kept.has(id)) continue;
    moves.push({ id, from, to });
  }
  return moves;
}

function indexIds(order: readonly string[], name: string): Map<string, number> {
  const index = new Map<string, number>();
  for (const [i, id] of order.entries()) {
    if (index.has(id)) throw new RangeError(`duplicate id in ${name}: ${id}`);
    index.set(id, i);
  }
  return index;
}

/**
 * The ids of one longest common subsequence of `a` and `b`, where both hold unique ids.
 * Ties go to skipping an item of `a`, so the same input always gives the same subsequence.
 */
function keptIds(a: readonly string[], b: readonly string[]): Set<string> {
  const n = a.length;
  const m = b.length;
  const width = m + 1;
  // suffix[i * width + j] = length of the longest common subsequence of a[i..] and b[j..]
  const suffix = new Array<number>((n + 1) * width).fill(0);
  const at = (i: number, j: number): number => suffix[i * width + j] ?? 0;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      suffix[i * width + j] =
        a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }

  const kept = new Set<string>();
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    const x = a[i] ?? "";
    if (x === b[j]) {
      kept.add(x);
      i++;
      j++;
    } else if (at(i + 1, j) >= at(i, j + 1)) {
      i++;
    } else {
      j++;
    }
  }
  return kept;
}
