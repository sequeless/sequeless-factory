# ORCH-3: Orchestrator runs the build half of S3

```yaml
slice: s3-orchestrator-build
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR."
checks:
  - id: ORCH-3-A1
    says: "A queued_for_build item gets a code commit, fails before and passes after in the clean container, passes the reviewer and the code rules, and becomes ready with auto-merge on; a bad code commit, a missing fail-before, a failing container or a reviewer send-back stops or retries it."
    kind: test
    targets: [factory/test/orchestrator/orchestrator.test.ts]
```

## Why

S1 takes an item to `queued_for_build` and stops. S3 continues it: one build run
adds a code commit to the draft PR, the clean container shows the tests fail before
and pass after, the reviewer has one send-back, and the gates then mark the PR
ready and turn on auto-merge. This item wires CODE-1, CONT-1, REV-1 and MERGE-1
into the orchestrator. The stores accept the S3 transitions, and the Tracker gains
the three calls the build half needs.

## What

- `OrchestratorDeps` gains two optional dependencies:
  - `reviewer?: Reviewer` — default: every review passes.
  - `cleanRun?: (files: FileChange[]) => Promise<CleanRunResult>` — the clean
    container for one set of staged files. The build half is armed only when
    `cleanRun` is given; without it, `queued_for_build` items wait, exactly as in
    S1. `main.ts` wires `cleanRun` onto CONT-1's `runCleanContainer`.
- The scheduler scans the queue in order. A slot item in `queued` gets a spec run
  (as in S1); the first item in `queued_for_build` gets a build run, when armed.
  The STOP file stops both.
- A build run transitions to `build`, runs the agent with `buildPrompt`, and then:
  1. a non-`ok` outcome follows the spec-run rules: `killed`/`unreachable` go back
     to `queued_for_build`, `timeout`/`error` count as an attempt;
  2. the returned files are checked with `checkCodeCommit` against the spec files
     remembered from the spec run (paths under `docs/specs/` count as spec files
     when no spec run is remembered, for example after a restart);
  3. the code commit is pushed with `tracker.pushFilesToPr`;
  4. `cleanRun(specFiles)` must not be `ok` (fail before) and
     `cleanRun(specFiles + codeFiles)` must be `ok` (pass after);
  5. `reviewer.review` runs with the one-send-back limit. A `send-back` goes back
     to `queued_for_build` with no attempt counted;
  6. the item goes `build -> gates`, and `readyUp` (MERGE-1) marks the PR ready and
     turns on auto-merge, then `gates -> ready`. Any error in the gates blocks the
     item.
- An attempt failure increments `attempts`; at `settings.attempts` the item goes to
  `blocked` with one comment, as in S1.
- Startup recovery sends items found in `build` back to `queued_for_build`.
- `handleMerged(itemId)` moves `ready -> merged` and records the merge;
  `handleReverted(itemId)` records a revert (auto-merge off) without changing the
  state. `merges()` returns the records in order.
- `Tracker` gains `pushFilesToPr`, `markReady` and `enableAutoMerge`, implemented
  by the real adapter and the fake. The memory and SQLite stores accept the S3
  transitions (`canTransitionAll`).

## Limits

- The build half never approves, merges or releases. The bot only turns on
  auto-merge; CI decides the door.
- The spec files remembered in memory are lost on restart; the `docs/specs/`
  fallback keeps the spec lock conservative. Evidence is the clean container and
  CI, never agent text.
- The real Tracker methods are exercised through the fake in S3, as with the other
  live paths; the live GitHub calls are untested here.

## Rollback

Revert the PR. No other item is merged before it.

## Formal spec

S3 has no OpenJML or TLA+ file. These invariants are checked by the unit tests.

### Files

`src/orchestrator/index.ts`, `src/orchestrator/spec.ts`, `src/ports/tracker.ts`,
`src/doubles/index.ts` and `src/orchestrator/sqlite-store.ts`. Imports in tests
use no file extension.

```ts
// OrchestratorDeps additions
reviewer?: Reviewer;
cleanRun?: (files: FileChange[]) => Promise<CleanRunResult>;

// Orchestrator additions
handleMerged(itemId: string): Promise<void>;
handleReverted(itemId: string): Promise<void>;
merges(): MergeRecord[];
```

Invariants:

1. Without `cleanRun`, a `queued_for_build` item never starts a build run, and all
   S1 behaviour is unchanged.
2. With `cleanRun`, a `queued_for_build` item with a free slot and no STOP file
   transitions to `build`, runs the agent once, and — when the code commit passes
   the rules, fails before and passes after in the clean container, and passes the
   review — transitions `build -> gates -> ready`, calling `markReady` before
   `enableAutoMerge` with the item's `prNumber`.
3. A code commit that changes a spec file, a build file or a `.github` file blocks
   the item (at the default `attempts: 1`) and never reaches the clean container
   or the reviewer.
4. `cleanRun(specFiles)` returning `ok` blocks the item; `cleanRun(specFiles +
   codeFiles)` returning anything but `ok` counts as an attempt and blocks at the
   attempt limit.
5. A first reviewer `send-back` returns the item to `queued_for_build` with
   `attempts` unchanged; the next build run can reach `ready`.
6. `handleMerged` moves a `ready` item to `merged` and appends a `merged` record;
   `handleReverted` appends a `reverted` record with `autoMergeEnabled: false`
   and leaves the state unchanged.
7. Startup recovery sends an item found in `build` to `queued_for_build`.
