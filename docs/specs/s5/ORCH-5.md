# ORCH-5: The orchestrator runs the formal checks and rejects JML `assume`

```yaml
slice: s5-formal-checks
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR."
checks:
  - id: ORCH-5-A1
    says: "A code commit that puts a JML `assume` in a Java file is rejected, and when the formal checks are armed the item reaches ready only when each formal file passes and each broken example fails."
    kind: test
    targets: [factory/test/orchestrator/orchestrator.test.ts]
```

## Why
KIND-1 lets a spec name `jml` and `tla` checks, FORMAL-1 runs the checkers, and
JML-1 gives the `assume` rule. A kind that nothing runs is a claim, and a rule that
nothing applies is a wish. ORCH-5 joins the three in the build half: the JML-1 rule
applies to each agent-supplied Java file, and the formal checks run on the spec's
formal files after the clean-container tests. Without these, a spec could declare a
contract and pass without ever proving it.

## What
- `OrchestratorDeps` gains an optional `formalRun?: (file: FileChange) =>
  Promise<FormalRunResult>`. The formal checks run only when it is given, as with
  `cleanRun`.
- In `finishBuild`, before the code commit is pushed, each agent-supplied file that
  `rejectsJmlAssume` accepts the file's path and content is rejected with the
  existing `code` failure: no push, no clean run, no auto-merge.
- After the clean-container fail-before / pass-after checks, when `formalRun` is
  given:
  - each formal file of the spec (`formalFilesOf`) must run `ok`, else the attempt
    fails with a new `formal` reason;
  - each broken example (`brokenExampleFilesOf`) must satisfy
    `brokenExampleFails`, else the attempt fails with the same `formal` reason.
  - a spec with no formal files is unchanged.
- `formalRun` is not given by `main.ts` yet: the formal-check image does not exist.
  Until then the build half behaves exactly as in S3.

## Limits
- The formal checks judge the spec's formal files only. They do not read the
  README, do not decide the door and do not change `readyUp`.
- A `formalRun` error (an exec error, a timeout) fails the attempt the same way a
  failing check does. A timeout on a broken example does not count as the example
  failing (FORMAL-1).
- The JML rule scans agent-supplied Java files only. It does not scan the spec
  files, which the agent also writes, because the spec run has its own checks.

## Rollback
Revert the PR. No other item is merged before it.

## Formal spec
S5 is the first slice with formal checks, but the wiring is TypeScript.
It is checked by the unit tests in `factory/test/orchestrator/orchestrator.test.ts`.

### Files
`factory/src/orchestrator/index.ts` (and the `formalRun` passthrough in the test's
`setupBuild`). The formal helpers come from `factory/src/formal`.

### Rules (`factory/src/orchestrator/index.ts`)
```ts
export interface OrchestratorDeps {
  // ... existing fields
  formalRun?: (file: FileChange) => Promise<FormalRunResult>;
}
```

Invariants:
1. A build run whose files include a Java file with a JML `assume` annotation is
   rejected before `pushFilesToPr`: the item goes to `blocked` (or back to
   `queued_for_build` while attempts remain), `cleanRun` is not called and no
   auto-merge is turned on.
2. When `formalRun` is given and the spec has formal files, `finishBuild` runs each
   formal file through `formalRun`. A result that is not `ok` fails the attempt
   with reason `formal`.
3. When `formalRun` is given, each broken example runs through `formalRun`. A
   result that does not satisfy `brokenExampleFails` fails the attempt with reason
   `formal`.
4. When `formalRun` is not given, the build half is unchanged from S3: no formal
   run happens and a spec with formal files can reach `ready`.
5. The formal checks run after the clean-container fail-before / pass-after checks
   and before the reviewer.