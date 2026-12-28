# ORCH-4: Local-mode orchestration

```yaml
slice: s4-orchestrator-local
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR."
checks:
  - id: ORCH-4-A1
    says: "In local mode the orchestrator starts no receiver and no hourly comparison, a fetchNow runs the fetch under the orchestrator lock and reports its result, and only one instance can hold the state-directory lock."
    kind: test
    targets: [factory/test/orchestrator/orchestrator.test.ts, factory/test/orchestrator/lock.test.ts]
```

## Why

MODE-1 adds the `mode` setting, FETCH-1 adds the fetch, and PAGE-2 adds the
fetch button. This item wires them into the orchestrator and the entry point:
in local mode GitHub is read only when the owner asks, a merged PR finishes an
item, a closed PR blocks it, and a build can continue after a restart because
the fetch restores its spec files. One lock file keeps a local and a GCP
instance from using the GitHub Project at the same time.

## What

- The orchestrator branches on `settings.mode`.
  - `start()` in local mode does the startup recovery, processes pending
    events and schedules, but does not start the intake and does not set the
    hourly reconcile timer. In gcp mode it is unchanged. `stop()` stops the
    intake only when it was started.
  - `reconcile()` in local mode runs the FETCH-1 fetch, with callbacks wired
    into the orchestrator, then the usual tail: write the order, write each
    state to the Project, process events, schedule. In gcp mode it is
    unchanged (the poller only).
  - `fetchNow(): Promise<string>` is new. In local mode it runs the same
    local pass as `reconcile()` under the orchestrator lock and returns one
    plain-text summary line: `fetched: <n> events, <n> merged, <n> blocked,
    <n> restored`. In gcp mode it throws.
  - The fetch callbacks act inside the pass, under the lock:
    - `onMerged` does the work of `handleMerged`: `ready -> merged`, the
      merge record, and the Project state.
    - `onBlocked` moves `ready -> blocked` with one comment on the sub-issue
      (the same text as a blocked run) and the Project state.
    - `onSpecRestored` remembers the files in the in-memory spec map, so the
      next build run of that item finds its spec instead of `lost-spec`.
- `src/orchestrator/lock.ts` adds `acquireInstanceLock(lockFile)`: it creates
  the file exclusively (`wx`) and writes the process ID, throwing
  `InstanceLockError` when the file exists. It returns a release function
  that closes and removes the file; releasing twice is harmless.
- `main.ts` wiring:
  - The SQLite file is `dbFileForMode(stateDir, settings.mode)` and the STOP
    file is `join(stateDir, settings.mode, "run", "STOP")`.
  - It acquires the instance lock at `join(stateDir, ".factory.lock")` before
    starting and releases it on shutdown. The lock is per state directory,
    not per mode.
  - In local mode it passes a no-op intake, does not read the webhook secret,
    and gives the page `mode: "local"` and `fetchNow: () => orch.fetchNow()`.
    In gcp mode it is as before.

## Limits

- `main.ts` is not unit-tested. Its wiring is checked by the type checker and
  by the orchestrator and page tests.
- The lock is a file on the state directory. It does not lock across
  computers; the owner still stops the GCP instance first when both use one
  Project.
- The fetch callbacks run only for the decisions of FETCH-1. A failed fetch
  throws out of `fetchNow`, and the page shows its 500 notice.

## Rollback

Revert the PR. No other item is merged before it.

## Formal spec

S4 has no OpenJML or TLA+ file. These invariants are checked by the unit tests.

### Files

`src/orchestrator/index.ts`, `src/orchestrator/lock.ts`, `src/main.ts`.
Imports in tests use no file extension.

```ts
// Orchestrator addition
fetchNow(): Promise<string>;

// src/orchestrator/lock.ts
export class InstanceLockError extends Error {}
export function acquireInstanceLock(lockFile: string): () => void;
```

Invariants:

1. In local mode, `start()` resolves without starting the intake (an emit
   through it throws "intake is not running"), and `stop()` still resolves.
   In gcp mode, `start()` starts the intake as before.
2. `fetchNow()` in gcp mode throws. In local mode it returns
   `fetched: <n> events, <n> merged, <n> blocked, <n> restored`, with the
   counts of the fetch report.
3. In local mode, `reconcile()` enqueues and processes a new issue without
   the intake.
4. In local mode, a ready item whose PR merged becomes `merged` with one
   merge record; a ready item whose PR was closed unmerged becomes `blocked`
   with exactly one comment on its sub-issue.
5. In local mode, after `fetchNow()`, a `queued_for_build` item whose PR
   carries spec files builds with those files in its prompt and reaches
   `ready` (it does not fail with `lost-spec`).
6. `acquireInstanceLock` creates the file and returns a release that removes
   it; a second acquire while the first is held throws `InstanceLockError`,
   and after release a new acquire succeeds.
