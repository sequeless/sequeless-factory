# FETCH-1: Manual fetch of issues, comments and factory PRs

```yaml
slice: s4-fetch
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR."
checks:
  - id: FETCH-1-A1
    says: "One fetch reads the open issues and comments once (a second fetch repeats no intake work), and reads each factory PR's CI result, merge state and spec files, acting only on a ready item whose PR merged or was closed, or restoring spec files for an item that is in flight."
    kind: test
    targets: [factory/test/intake/fetch.test.ts, factory/test/tracker/tracker.test.ts, factory/test/core/ports.test.ts]
```

## Why

In local mode there is no webhook and no hourly comparison. The factory reads
GitHub only when the owner starts a fetch. A fetch must do what the receiver
and the poller do (issues and comments, same rules and event keys, so a second
fetch repeats no work), and it must also read the factory PRs of the target
repository, so that an item can continue after a restart: a merged PR finishes
a `ready` item, a closed PR stops it, and the spec files of an in-flight item
come back from the PR head.

## What

- `Tracker` gains `listFactoryPullRequests(repo)`. It returns one
  `FactoryPullRequest` for each PR whose head branch starts with `factory/`:
  `{ number, state, merged, ci, specFiles }`. `ci` is `"success" | "failure" |
  "pending" | "unknown"`, from the check runs of the head commit: any
  conclusion `failure`, `cancelled`, `timed_out` or `action_required` gives
  `"failure"`; else any run queued or in progress gives `"pending"`; else no
  check runs gives `"unknown"`; else `"success"`. `specFiles` are the files
  under `docs/specs/` at the PR head, read as blobs, in the order the file
  list gives them; a file whose status is `removed` is skipped.
- `src/intake/fetch.ts` adds the pure decision `decidePrAction(pr, item)` and
  `createFetch({ tracker, store, rules, targetRepo, onMerged?, onBlocked?,
  onSpecRestored? })` with one method `fetch()`:
  1. It runs the poller's `reconcile()` (the same rules and event keys as the
     receiver), and reports how many events were newly enqueued.
  2. It lists the factory PRs of `targetRepo` and matches each one to the
     item whose `prNumber` it is. The decision is:
     - merged PR, item `ready` → `merged`;
     - closed, not merged, item `ready` → `blocked` (the owner closed the PR);
     - open, unmerged PR, item in `spec`, `queued_for_build`, `build` or
       `gates`, and the PR has spec files → `restoreSpec` with those files;
     - anything else (open PR, item in another state, PR number mismatch, no
       item, no spec files) → `none`. The CI result never changes an item: CI
       decides, not the fetch.
  3. It calls the matching callback (`onMerged`, `onBlocked`, `onSpecRestored`)
     and returns a `FetchReport` of `{ eventsAdded, merged, blocked, restored }`
     (item IDs, in PR order). The fetch makes no store transition itself: the
     caller owns the state change (ORCH-4 wires `onMerged` to the orchestrator).
- The fake tracker gains a settable `factoryPullRequests` list, and the real
  tracker reads GitHub through the existing `pages`/`call` helpers.

## Limits

- The fetch is read-only on GitHub. It never writes an issue, a PR or the
  Project, and it never approves or merges.
- A second fetch enqueues no intake event (the store dedupes by key) and fires
  no `merged` or `blocked` callback again (the item has left `ready`).
  `restoreSpec` may fire again with the same files; restoring the same files
  is harmless.
- A PR for which no item has its number is ignored. The store is correct when
  GitHub and the store disagree.
- The real tracker reads one page of 100 PRs and one page of 100 check runs
  and files per PR. A GitHub error throws `TrackerError`, and the fetch stops.

## Rollback

Revert the PR. No other item is merged before it.

## Formal spec

S4 has no OpenJML or TLA+ file. These invariants are checked by the unit tests.

### Files

`src/ports/types.ts`, `src/ports/tracker.ts`, `src/intake/fetch.ts`,
`src/tracker/tracker.ts`, `src/doubles/index.ts`. Imports in tests use no file
extension.

```ts
export type CiResult = "success" | "failure" | "pending" | "unknown";

export interface FactoryPullRequest {
  number: number;
  state: "open" | "closed";
  merged: boolean;
  ci: CiResult;
  specFiles: readonly FileChange[];
}

// Tracker addition
listFactoryPullRequests(repo: string): Promise<FactoryPullRequest[]>;

export type PrAction =
  | { kind: "merged" }
  | { kind: "blocked" }
  | { kind: "restoreSpec"; files: FileChange[] }
  | { kind: "none" };

export function decidePrAction(pr: FactoryPullRequest, item: WorkItem | undefined): PrAction;

export interface FetchReport {
  eventsAdded: number;
  merged: string[];
  blocked: string[];
  restored: string[];
}

export function createFetch(o: FetchOptions): { fetch(): Promise<FetchReport> };
```

Invariants:

1. `decidePrAction` gives `merged` only for a merged PR and a `ready` item
   with that `prNumber`; `blocked` only for a closed, unmerged PR and a
   `ready` item; `restoreSpec` only for an open, unmerged PR, an in-flight
   item (`spec`, `queued_for_build`, `build`, `gates`) with that `prNumber`
   and a non-empty `specFiles`; `none` in every other case, including a CI
   failure on an open PR or a merged or closed PR for an in-flight item.
2. `fetch()` enqueues each new issue/comment event once, using the intake
   rules and the receiver's keys. A second fetch returns `eventsAdded: 0` and
   fires no `merged`/`blocked` callback again.
3. `fetch()` fires each callback only for its decision, in PR order, and the
   report names exactly the items that were acted on.
4. `listFactoryPullRequests` returns only PRs on `factory/*` branches, with
   `ci` mapped as in What, and `specFiles` holding only `docs/specs/` paths
   that were not removed.
