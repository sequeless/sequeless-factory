# ORCH-1: Orchestrator

```yaml
slice: s1-one-issue-queue
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR. Stop the process. Delete the SQLite file and the STOP file by hand if needed."
checks:
  - id: ORCH-1-A1
    says: "One issue gives one set of sub-issues and one queue order, and the same event twice gives the same result."
    kind: test
    targets: [factory/test/orchestrator/orchestrator.test.ts]
  - id: ORCH-1-A2
    says: "The worker drops events from the bot, from unlisted authors, from other repositories and without the label, and a comment has an effect only on a blocked item."
    kind: test
    targets: [factory/test/orchestrator/orchestrator.test.ts]
  - id: ORCH-1-A3
    says: "An owner move in the Project pins the item, a new order keeps the pins, and the hourly comparison reads GitHub again."
    kind: test
    targets: [factory/test/orchestrator/orchestrator.test.ts]
  - id: ORCH-1-A4
    says: "Only with an open slot, no STOP file and a top queued item, the orchestrator runs the agent, and a good spec opens one draft PR."
    kind: test
    targets: [factory/test/orchestrator/orchestrator.test.ts]
  - id: ORCH-1-A5
    says: "Attempts, run timeout, kill, unreachable model, ciAccepted and startup recovery follow the S1 transition table."
    kind: test
    targets: [factory/test/orchestrator/orchestrator.test.ts]
```

Covers S1-A1 to S1-A5 end to end, with in-memory doubles only.

## Why
The adapters do nothing alone. One process must decide each step, keep the state in one place, and survive a crash. If it does not, an event can be lost, a run can start while the owner stopped the factory, or an item can stay in `spec` for ever.

## What
Code in `factory/src/orchestrator` (`index.ts`, `spec.ts`, `sqlite-store.ts`), and the entry `main.ts` that wires the real adapters.
- `createOrchestrator(deps)` joins `Store`, `Tracker`, `Agent`, `Intake` and `Page` (stop state only).
- `createSqliteStore(path)` implements `Store` with `node:sqlite`. No native dependency.
- `validateSpecFiles(files)` is the pure check of the agent output.

## Limits
- The orchestrator holds the only GitHub token, through the Tracker. The agent task has no credential, and its output is never evidence.
- It never approves, merges or releases. S1 makes only the transitions of the contract.
- Issue and comment text goes only into the agent prompt, SQLite and the plain-text page.
- Sub-issues must carry the label `factory` (TRACK-1). The worker accepts a comment on a known item without the label, but the receiver and poll of INTAKE-1 drop it. This gap is open.
- The SQLite adapter has no test here (no native code, no file in unit tests). It is exercised by the live check.

## Rollback
Revert the PR. Items already in `queued_for_build` stay valid. Close the draft PRs by hand.

## Formal spec

**`createOrchestrator(deps): Orchestrator`**. `deps = { settings: LiveSettings, store, tracker, agent, intake, page: Pick<Page,"isStopped">, ciAccepted(item, files): Promise<boolean>, reconcileIntervalMs? (default 3_600_000), onError? }`.
`Orchestrator = { start(), stop(), reconcile(), idle(), items() }`.

**Start.** In order: (1) `agent.killAll()`; (2) each item in `spec` goes to `queued`, attempts unchanged, and `tracker.setState` follows; (3) the pending events of the durable queue are processed; (4) `intake.start(onEvent)`; (5) the hourly timer starts; (6) the scheduler runs. `onEvent` calls `store.enqueueEvent` (a repeated key is a no-op), then wakes the worker, and resolves after the wake-up (not after the runs). `stop()` stops the intake and the timer only.

**Worker.** It reads `store.pendingEvents()` in order, one event at a time. For each event it acts, then `ackEvent`. A dropped event is acked. If the handling throws, the event stays pending, `onError` is called, and the event is tried again on the next `reconcile()` or start (not in the same pass).
1. `evaluate(e, rules)` (INTAKE-1). For an `issue_comment` on an item that `store.get(`${repo}#${number}`)` knows, the label rule counts as met. A drop has no other effect.
2. `issue_opened` and `issue_edited`: `splitIssue` gives drafts. `tracker.createSubIssues` gives sub-issues. For each: `store.create` of a WorkItem (`id`=`repo#number`, `issueRepo`=intakeRepo, `targetRepo`=settings, `parentNumber`, `queued`, attempts 0, not pinned). An existing id is not touched. Then `orderQueue` gives the order (existing items keep their order, new ones go last, pins and slot items keep their places). `store.saveQueue` and `tracker.writeQueue` write it, and `tracker.setState(id, "queued")` follows for each new item.
3. `issue_comment`: `commentHasEffect(item)`. For a blocked item: `blocked`>`queued`, attempts 0. In all other cases nothing changes (comments on a parent, on a PR, on a queued item).
4. If `writeQueue` is refused, the order stays in SQLite, one comment goes on each distinct parent issue, and the worker goes on.

**Scheduler.** It runs after each event pass, after each run, and after `reconcile`. It starts a run while all of these hold: `page.isStopped()` is false; `slotsInUse() < slots`; `topQueued()` exists. It does `queued`>`spec` (`setState`), then checks `isStopped()` again. If set, the item goes back to `queued` and no run starts. Else `agent.run({ itemId, prompt, model, timeoutMin: runTimeoutMin })`. The task has exactly these four keys. The prompt holds the title, body and target repo, and no credential or `ollamaBase`.

**Run end.** A timer of `runTimeoutMin` minutes calls `agent.killAll()` after it sets a timeout flag; the flag decides over `killed`. Mapping:
- `killed` or `unreachable`: `spec`>`queued`, attempts unchanged. After `unreachable` the scheduler starts no run until the next event, `reconcile()` or start (no hot loop).
- `timeout` or `error`, a validation failure, or a thrown tracker or store error: *attempt failed*.
- `ok`: `validateSpecFiles(files)` must return no error (else attempt failed). Then `ciAccepted(item, files) === true` (else `spec`>`blocked`, attempts unchanged). Then `tracker.openDraftPr({ itemId, targetRepo, branch: "factory/" + id with each character outside [A-Za-z0-9_.-] as "-", title: "spec: " + item title, body, files })`, and `spec`>`queued_for_build` with `prNumber`.
- *Attempt failed*: n = attempts+1. If n < `settings.attempts`: `spec`>`queued`, attempts n. Else `spec`>`blocked`, attempts n.
- Each move to `blocked` writes exactly one comment on the sub-issue. Each state change calls `tracker.setState`.

**`validateSpecFiles(files): string[]`** (errors; empty = valid). Pure. Errors: no file; a path that is absolute, has `..` or a backslash, or is in `.github/`; not exactly one `docs/specs/<name>/README.md`; its first non-empty line is not `# `; no `yaml` block; a `kind:` value other than `test` or `owner`; no `kind: test`.

**Reconcile** (hourly, and `reconcile()`). (1) `createPoller(...).reconcile()` enqueues each open issue and comment that was not seen. (2) `detectOwnerMoves(ids of store.loadQueue(), ids of tracker.readQueue())`: each moved item not in a slot state is pinned at its new position; a moved `blocked` item also goes `blocked`>`queued`. The new order is `orderQueue` with all pins, written to SQLite and the Project. (3) `tracker.setState` is written again for each item, because SQLite is correct. (4) The worker and scheduler run. `reconcile()` resolves without waiting for the runs. `idle()` resolves when no event is pending (except failed ones), no run is in flight, and the scheduler has nothing to start. `items()` gives the items in queue order, with `pinned` from the queue entries.
