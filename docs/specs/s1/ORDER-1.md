# ORDER-1: Pure functions for splitting, ordering and pin detection

```yaml
slice: s1-one-issue-queue
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR."
checks:
  - id: ORDER-1-A1
    says: "One issue gives one set of sub-issue drafts, and the same issue twice gives the same drafts."
    kind: test
    targets: [factory/test/order/split.test.ts]
  - id: ORDER-1-A2
    says: "A new order keeps all pins, does not move an item in a slot, and the same input gives the same order."
    kind: test
    targets: [factory/test/order/queue.test.ts]
  - id: ORDER-1-A3
    says: "A change of the order by the owner is detected, and only the moved items are reported."
    kind: test
    targets: [factory/test/order/pins.test.ts]
```

Covers S1-A1 (split and order, same event twice) and S1-A3 (pins kept, owner moves detected).

## Why
The orchestrator must split an issue and order the queue the same way each time, or a repeated event would create different sub-issues or move pinned items. Pure functions with no I/O are easy to test and cannot call GitHub.

## What
Three modules in `factory/src/order`. They import only types from `core` and `ports`.
- `split.ts`: `splitIssue(issue)` gives sub-issue drafts `{ key, title, body }`. Each unchecked top-level task line (`- [ ] text`, or `* [ ] text`) is one draft; its indented lines are its body. Checked tasks are skipped. An issue with no task gives one draft with the issue title and body. A title is trimmed, has single spaces, and has 80 characters maximum. Each body ends with `Parent: <repo>#<number>`. Keys are `task-1`, `task-2`, … in the order of the lines. 20 drafts maximum.
- `queue.ts`: `orderQueue(items, pins)` gives the ids in the new order. `items` are in the order that the agent proposes.
- `pins.ts`: `detectOwnerMoves(lastWrittenOrder, currentProjectOrder)` gives the items that the owner moved.

## Limits
- No I/O, no clock, no random value. No input is changed.
- The functions never create HTML. Text stays plain text; the page and GitHub render it.
- The order gives no permission (author ID, door rules and owner approval do).
- Pin storage, Project writes and the hourly comparison belong to TRACK-1 and ORCH-1.

## Rollback
Revert the PR. Nothing else calls these functions before ORCH-1.

## Formal spec
S1 has no OpenJML or TLA+ file. The unit tests check these signatures and invariants.

```ts
type SubIssueDraft = { key: string; title: string; body: string };
type OrderItem = { id: string; state: ItemState; position?: number }; // position: current queue index
type Pin = { id: string; position: number };                          // position: 0-based index in the whole order
type OwnerMove = { id: string; from: number; to: number };          // indexes in the two input lists

splitIssue(issue: Pick<Issue, "repo" | "number" | "title" | "body">): SubIssueDraft[]
orderQueue(items: readonly OrderItem[], pins: readonly Pin[]): string[]
detectOwnerMoves(lastWrittenOrder: readonly string[], currentProjectOrder: readonly string[]): OwnerMove[]
```

**orderQueue.** Let n = `items.length`. A pin for an unknown id is ignored. A pin position is clamped to `0..n-1`. An item is *fixed* if it is pinned, or if `usesSlot(state)` and it has a `position`. A pinned item uses its pin position, also when it is in a slot. Other items are *free*. Fixed items take their position, in this order of priority: pins by (position, id), then slot items by (position, id). If a position is taken, the item takes the nearest free position after it, else the nearest before it. The free items fill the remaining positions in the order of `items`. Two items with the same id throw `RangeError`.

**detectOwnerMoves.** Only ids in both lists count; others are ignored. A moved item is an item outside a longest common subsequence of the two lists, restricted to common ids. If more than one such subsequence exists, the choice is fixed, so the result has the minimum size and is always the same. The result follows `currentProjectOrder`. `from` and `to` are the indexes in the full input lists.

Invariants:
1. **Pure and idempotent.** Each function gives equal output for equal input, and does not change its input. `orderQueue(orderQueue(x))`, with the items in the output order and the same pins, gives the same order.
2. **Permutation.** `orderQueue` returns each input id exactly once.
3. **Pins kept.** For each pin on a known id, the id is at its (clamped) pin position, unless another pin wants the same position. The pinned items never move because of the agent.
4. **The agent orders only unpinned items.** The free items keep the relative order of `items`. A change of the proposal moves no fixed item.
5. **A slot item does not move.** An item in a slot keeps its `position`, unless a pin wants that position.
6. **No move without change.** `detectOwnerMoves(x, x)` is empty. A list that the owner did not change gives no pin.
7. **Same event twice.** `splitIssue` on the same issue gives deep-equal drafts, with the same keys.
