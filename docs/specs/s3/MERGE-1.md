# MERGE-1: Gates, ready and auto-merge

```yaml
slice: s3-merge
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR."
checks:
  - id: MERGE-1-A1
    says: "The gates open only when CI, the code-commit rules and the review all pass, auto-merge turns on only from ready, and a revert turns auto-merge off and is recorded."
    kind: test
    targets: [factory/test/merge/merge.test.ts]
```

## Why

After the code commit, the gates decide whether the PR becomes ready. The gates use
only factory and CI evidence: the code-commit rules (CODE-1), the clean container
(CONT-1), CI and the reviewer (REV-1). The bot then marks the PR ready and turns on
auto-merge; GitHub merges only when all required checks pass, with a rebase merge.
The factory records each automatic merge, and one revert turns auto-merge off until
the owner turns it on again. The decision rules are pure functions over injected
actions, so the tests need no GitHub.

## What

- `factory/src/core/states.ts` gains `S3_TRANSITIONS` and `canTransitionAll`, which
  accepts the S1 and S3 transitions. `canTransition` stays S1-only: its test
  enumerates all pairs. The S3 edges are `queued_for_build -> build`, `build ->
  gates`, `build -> queued_for_build`, `build -> blocked`, `gates -> ready`,
  `gates -> blocked`, `ready -> merged` and `ready -> blocked`.
- Module `factory/src/merge/index.ts`:
  - `gateDecision({ ciPassed, codeCommitOk, reviewOk })` gives `ready` only when all
    three are true, else `blocked`.
  - `shouldEnableAutoMerge(state)` is true only for `ready`.
  - `readyUp(actions, prNumber)` calls `actions.markReady(prNumber)` and then
    `actions.enableAutoMerge(prNumber)`. An error from `markReady` propagates and
    `enableAutoMerge` is not called.
  - `recordMerged(itemId, prNumber, autoMergeEnabled)` gives a `MergeRecord` with
    `result: "merged"`. `recordRevert(record)` gives a new record with
    `result: "reverted"` and `autoMergeEnabled: false`; the input is not changed.

## Limits

- The merge module never edits GitHub. The `MergeActions` it calls are injected;
  the real Tracker adapter implements them in ORCH-3.
- Auto-merge is enabled only from `ready`. Nothing in this module merges, approves
  or releases.
- A revert changes only the record: it turns `autoMergeEnabled` off. The owner
  turns it on again by hand.

## Rollback

Revert the PR. No other item is merged before it.

## Formal spec

S3 has no OpenJML or TLA+ file. These invariants are checked by the unit tests.

### Files

`src/merge/index.ts` and the `S3_TRANSITIONS` addition to `src/core/states.ts`.
Imports in tests use no file extension.

```ts
import type { ItemState } from "../core/states";

export interface MergeActions {
  markReady(prNumber: number): Promise<void>;
  enableAutoMerge(prNumber: number): Promise<void>;
}

export type GateDecision = "ready" | "blocked";

export function gateDecision(input: {
  ciPassed: boolean;
  codeCommitOk: boolean;
  reviewOk: boolean;
}): GateDecision;

export function shouldEnableAutoMerge(state: ItemState): boolean;

export interface MergeRecord {
  itemId: string;
  prNumber: number;
  result: "merged" | "reverted";
  autoMergeEnabled: boolean;
}

export function recordMerged(
  itemId: string,
  prNumber: number,
  autoMergeEnabled: boolean,
): MergeRecord;

export function recordRevert(record: MergeRecord): MergeRecord;

export function readyUp(actions: MergeActions, prNumber: number): Promise<void>;
```

Invariants:

1. `S3_TRANSITIONS` is exactly the eight edges listed in **What**, and
   `canTransitionAll` accepts every S1 and S3 edge and no other pair. `canTransition`
   still accepts only the five S1 edges.
2. `gateDecision` returns `ready` if and only if `ciPassed`, `codeCommitOk` and
   `reviewOk` are all true.
3. `shouldEnableAutoMerge` is true only for `"ready"`; it is false for the other
   eight states.
4. `readyUp` calls `markReady` before `enableAutoMerge`, once each, with the same
   `prNumber`. When `markReady` throws, `readyUp` rejects and `enableAutoMerge`
   is not called.
5. `recordMerged` returns a record with the given fields and `result: "merged"`.
   `recordRevert` returns a new object with the same `itemId` and `prNumber`,
   `result: "reverted"` and `autoMergeEnabled: false`, and does not change its input.
