# GATE-1: Pure gate rules

```yaml
slice: s2-gate-checks
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR."
checks:
  - id: GATE-1-A1
    says: "branchProtection passes only when every required check is present and rebase is allowed, workflowPins passes only when every workflow ref is a 40-hex commit SHA, and reviewSetting passes only when an approving review is not required."
    kind: test
    targets: [factory/test/gate/rules.test.ts]
```

## Why
The S2 gate checks judge the target repository before each build item. GATE-2 reads the raw facts from GitHub with read access only, and GATE-3 runs the probes and reacts. All of them need the same decision rules. Pure functions give the rules one place, and the tests need no network, no GitHub and no clock. GATE-2 and GATE-3 can then be built in parallel against the same contract.

## What
- Module `factory/src/gate/rules.ts` with three exported functions: `branchProtection`, `workflowPins` and `reviewSetting`.
- The functions satisfy the `GateRules` port of `factory/src/gate/contract.ts`. They return one `GateCheck` each.

## Limits
- The functions are pure. They have no network, no clock and no state. The same input twice gives the same result.
- The rules never edit GitHub. They only read the facts that GATE-2 gives them.
- The `detail` text holds no secret and no token. It names only checks, paths and refs.
- The read-only adapter (GATE-2) and the probes (GATE-3) are other work items. This spec covers the rules only.

## Rollback
Revert the PR. No other item is merged before it.

## Formal spec
S2 has no OpenJML or TLA+ file. These invariants are checked by the unit tests.

### Files
`src/gate/rules.ts`. Imports in tests use no file extension. The types come from `src/gate/contract.ts`.

### Rules (`src/gate/rules.ts`)
```ts
import { BranchProtectionFacts, GateCheck, WorkflowUse } from "./contract";
export function branchProtection(facts: BranchProtectionFacts, required: readonly string[]): GateCheck;
export function workflowPins(uses: readonly WorkflowUse[]): GateCheck;
export function reviewSetting(facts: BranchProtectionFacts): GateCheck;
```

Invariants:
1. `branchProtection` gives the check id `"branch-protection"`. `ok` is true only when every name in `required` appears in `facts.requiredChecks` AND `facts.allowedMergeMethods` includes `"rebase"`. When the check is not ok, `detail` is a non-empty plain-text sentence that names what is missing or wrong. When the check is ok, `detail` is empty or absent.
2. `workflowPins` gives the check id `"workflow-pins"`. `ok` is true only when every `use.ref` in `uses` matches `/^[0-9a-f]{40}$/` (exactly 40 lowercase hex characters). A movable tag, for example `"workflows-v0.1.5"`, or a branch name, for example `"main"`, fails. When the check is not ok, `detail` names the offending path and ref. An empty `uses` list passes.
3. `reviewSetting` gives the check id `"review-setting"`. `ok` is true only when `facts.requiresApprovingReview` is false, because a required approving review stops auto-merge from ever starting. When the check is not ok, `detail` is a non-empty sentence.
4. In every result, `ok` is a boolean, true or false, and `id` is the exact string of the rule.
5. Each function is pure. It does not change its input.