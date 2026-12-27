# GATE-3: Probes and reactions

```yaml
slice: s2-gate-checks
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR. Delete any probe branch by hand."
checks:
  - id: GATE-3-A1
    says: "A probe is due when the workflow changed or the last probe run is old or missing, CI must reject the known-bad patch for the probe to pass, and any failure alerts the owner and stops automatic merges."
    kind: test
    targets: [factory/test/gate/probe.test.ts]
```

## Why
A green check can be a false pass. The check can be broken, or the workflow can be changed to accept bad work. So each day, and after each change to a workflow, the factory sends one known-bad patch for each required check. CI must reject it. A rejection is the pass. When a check fails or a probe does not get rejected, the factory sends an alert and stops automatic merges, so bad work cannot merge before the owner looks.

## What
- Module `factory/src/gate/probe.ts` with four exported functions: `makeBadPatch`, `dueForProbe`, `probePassed` and `createProbeRunner`.
- The runner uses the `Gate` port and the injected ports `sendProbe`, `alert` and `stopAutoMerge`.

## Limits
- The runner holds no credential. `alert` and `stopAutoMerge` are injected ports, so this item never calls GitHub or the orchestrator directly.
- The alert and stop text is plain text. It holds no secret and no token.
- The module is pure, except for the injected ports. `dueForProbe` and `probePassed` have no clock and no state.
- The patch body holds no real code. It is a known-bad marker that CI must reject.

## Rollback
Revert the PR. Delete any probe branch by hand.

## Formal spec

S2 has no OpenJML or TLA+ file. These invariants are checked by the unit tests.

### Files
`src/gate/probe.ts`. Imports in tests use no file extension. The types `Gate`, `GateVerdict`, `ProbeResult` come from `src/gate/contract.ts`.

### Exports (`src/gate/probe.ts`)
```ts
export function makeBadPatch(checkId: string): string;
export function dueForProbe(input: {
  lastRunMs: number | null;
  nowMs: number;
  intervalMs: number;
  workflowChanged: boolean;
}): boolean;
export function probePassed(result: ProbeResult): boolean;
export function createProbeRunner(deps: ProbeRunnerDeps): ProbeRunner;

export interface ProbeRunnerDeps {
  gate: Gate;
  required: readonly string[];
  sendProbe: (checkId: string) => Promise<ProbeResult>;
  alert: (text: string) => Promise<void>;
  stopAutoMerge: (text: string) => Promise<void>;
  nowMs: () => number;
  intervalMs: number;
}
export interface ProbeRunner {
  runOnce(): Promise<{ verdict: GateVerdict; probes: ProbeResult[]; reacted: boolean }>;
}
```

Invariants:
1. `makeBadPatch(checkId)` gives a deterministic known-bad patch body for the check. The body is plain text, one line per `checkId`, and it is always the same output for the same input. It is never empty.
2. `dueForProbe(input)` is true when `workflowChanged` is true, or when `lastRunMs` is `null`, or when `nowMs - lastRunMs >= intervalMs`. In all other cases it is false. The function is pure; it takes `nowMs` as input and has no clock of its own.
3. `probePassed(result)` is true only when `result.rejected` is true. CI rejecting the known-bad patch is the pass.
4. `runOnce()` does these steps in order:
   - (1) `verdict = await gate.inspect()`;
   - (2) for each id in `deps.required`, `probe = await sendProbe(id)`. A probe runs for every required check even when the verdict is already ok, so the owner sees all results;
   - (3) `failure` = any check in `verdict.checks` with `ok` false, or any probe with `rejected` false;
   - (4) when there is failure: `await alert(text)` and then `await stopAutoMerge(text)` with the same plain text that summarises the failures, and `reacted` is true;
   - (5) when there is no failure: no alert, no stop, and `reacted` is false.
5. `runOnce` never throws for a failed probe. A `sendProbe` call that rejects is turned into `ProbeResult { checkId, rejected: false, detail: "the probe could not run" }`, and this counts as failure.