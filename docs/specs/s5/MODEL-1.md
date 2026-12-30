# MODEL-1: A TLA+ model of the item state machine and the auto-merge decision

```yaml
slice: s5-formal-checks
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR."
checks:
  - id: MODEL-1-A1
    says: "The factory ships a TLA+ model of the item state machine whose safety property forbids auto-merge unless the item is ready and both the spec and the code diff are two-way, and a broken example that enables auto-merge unconditionally."
    kind: test
    targets: [factory/test/formal/model.test.ts]
```

## Why
S5 says: try the new kinds on one critical decision class. The most safety-critical
design in the factory is the auto-merge decision: the bot turns on auto-merge only
for two-way work, and GitHub merges only when all required checks pass. A wrong
answer lets the factory merge work the owner never approved. This model makes that
decision checkable: it states the item states and the door rule, and states the
safety property as an invariant TLC can prove. The broken example is the same model
with the door check removed, so a green TLC run on the good model is evidence, not
a claim.

## What
- `factory/formal/FactoryState.tla`: the item states `queued`, `spec`,
  `queued_for_build`, `build`, `ready` and `merged`, with the transitions the
  factory makes. `ReadyUp` enables auto-merge only when `specTwoWay` and
  `codeTwoWay` are both true. The safety property is:
  `autoMergeOn => state in {"ready", "merged"}` and
  `autoMergeOn => (specTwoWay /\ codeTwoWay)`.
- `factory/formal/FactoryStateBroken.tla`: the broken example. `ReadyUp` sets
  `autoMergeOn` unconditionally, so the safety property fails.
- `factory/formal/FactoryState.cfg` and `factory/formal/FactoryStateBroken.cfg`:
  TLC model-checking configs.
- `factory/test/formal/model.test.ts`: structural tests. The good model guards the
  enable with both two-way flags; the broken model does not; the state names match
  the master spec's state table.

## Limits
- TLC does not run in this repository's test suite: no Docker, no TLC in the unit
  tests. The structural tests prove the artifacts exist and encode the door rule;
  they do not prove the invariant. FORMAL-1 runs TLC when the formal-check image
  exists, and the broken-example rule makes a non-failing broken example a failure.
- The model covers the two-way auto-merge path only. One-way work merges by hand
  and is out of this model.
- The model does not include `blocked`, `gates`, `awaiting_signature` or attempts;
  those do not affect the auto-merge decision.

## Rollback
Revert the PR. No other item is merged before it.

## Formal spec
This item is the formal spec itself. The tests are structural: they read the model
files from disk and check the door rule is encoded, and that the broken example
drops it.

### Files
`factory/formal/FactoryState.tla`, `factory/formal/FactoryState.cfg`,
`factory/formal/FactoryStateBroken.tla`, `factory/formal/FactoryStateBroken.cfg`.
The test imports no production module; it reads the files with `node:fs`.

Invariants:
1. `FactoryState.tla` defines `Init`, `Next` and a `Safety` property over the
   variables `state`, `specTwoWay`, `codeTwoWay` and `autoMergeOn`.
2. The state names in `FactoryState.tla` are a subset of the master spec's item
   states, and include `queued`, `spec`, `queued_for_build`, `build`, `ready` and
   `merged`.
3. The `ReadyUp` action in `FactoryState.tla` sets `autoMergeOn'` to
   `(specTwoWay /\ codeTwoWay)`; in `FactoryStateBroken.tla` it sets `autoMergeOn'`
   to `TRUE` unconditionally.
4. Each `.cfg` file names its model and its `INIT` and `NEXT` constants.