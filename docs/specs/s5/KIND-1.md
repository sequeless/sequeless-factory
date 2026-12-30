# KIND-1: Spec validation accepts the kinds `jml` and `tla`

```yaml
slice: s5-formal-checks
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR."
checks:
  - id: KIND-1-A1
    says: "A spec whose checks use the kinds `jml` and `tla` validates, an unknown kind is still rejected, and a spec with no `kind: test` check is still rejected."
    kind: test
    targets: [factory/test/orchestrator/spec.test.ts]
```

## Why
S5 adds the kinds `jml` (OpenJML contract) and `tla` (TLC model) to the spec format.
Until S5 the validator knows only `test` and `owner` and rejects any other kind, so a
spec that uses the new kinds fails validation and the run goes back to `queued`.
KIND-1 teaches the validator the two new kinds without opening the door to unknown
kinds, and without changing the rule that a spec has at least one `kind: test` check.

## What
- `factory/src/orchestrator/spec.ts`:
  - `KINDS` gains `"jml"` and `"tla"` (still `test`, `owner`).
  - `specPrompt` names the kinds as "test, owner, jml or tla".
  - Everything else in `validateSpecFiles` is unchanged: an unknown kind is still an
    error, and a spec with no `kind: test` check is still an error.

## Limits
- Formal checks are additive. A spec that uses a formal kind still needs at least one
  `kind: test` check. The "weakest check that is sufficient" rule applies to which
  kinds an agent chooses, not to dropping the test minimum.
- This item does not run OpenJML or TLC. That is FORMAL-1. It does not check the
  `formal/` directory or any broken example.
- `validateSpecFiles` stays pure: it reads no network, no file system and no clock.

## Rollback
Revert the PR. No other item is merged before it.

## Formal spec
S5 is the first slice with formal checks, but the validator itself is TypeScript.
This item is checked by the unit tests. The formal-check runner is FORMAL-1.

### Files
`factory/src/orchestrator/spec.ts`. Tests import `validateSpecFiles` and `specPrompt`
from `../../src/orchestrator/spec`, with no file extension.

### Rules (`factory/src/orchestrator/spec.ts`)
```ts
export function validateSpecFiles(files: readonly FileChange[]): string[];
export function specPrompt(
  item: Pick<WorkItem, "id" | "title" | "body">,
  targetRepo: string,
): string;
```

Invariants:
1. `validateSpecFiles` accepts a spec whose checks use `kind: jml` or `kind: tla`
   (each next to at least one `kind: test` check), returning no errors.
2. A check with any other kind (for example `kind: bogus`) gives the error
   `"a check has an unknown kind"`.
3. A spec whose checks use only `jml` and `tla`, with no `kind: test` check, gives
   the error `"no check with kind: test"`.
4. `specPrompt` names the kinds as `test, owner, jml or tla`.
5. `validateSpecFiles` is pure: it does not change its input and never throws.