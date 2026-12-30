# JML-1: The gate rejects JML `assume` in an agent's Java file

```yaml
slice: s5-formal-checks
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR."
checks:
  - id: JML-1-A1
    says: "A Java file from the agent that contains a JML `assume` annotation is rejected, and a file without one, or a non-Java file, is not."
    kind: test
    targets: [factory/test/code/jml.test.ts]
```

## Why
S5 adds the `jml` kind. An `assume` annotation tells the checker to take a statement
as given instead of proving it, so an agent could hide an error behind one and still
get a green OpenJML result. Evidence must come from the factory or CI, never from
agent text. JML-1 gives the gate a pure rule that rejects any Java file from the
agent that contains a JML `assume` annotation.

## What
- `factory/src/code/jml.ts` (new), pure:
  - `findJmlAssume(content)` is true when the content has a JML `assume` annotation:
    inside a block annotation `/*@ ... @*/` (including across lines) or a line
    annotation `//@ ...`, as a whole word.
  - `rejectsJmlAssume(filePath, content)` is true only when `filePath` ends in
    `.java` (case-insensitive) and `findJmlAssume(content)` is true.
  - ORCH-5 calls `rejectsJmlAssume` on each agent-supplied Java file.

## Limits
- This item scans text only. It does not run OpenJML and does not parse Java.
- `checkCodeCommit` is path-based and stays unchanged. This rule needs content, so
  it is a separate function.
- A plain comment that uses the word `assume` is not a JML annotation and does not
  trigger the rule. Only `/*@ ... @*/` and `//@ ...` regions count.

## Rollback
Revert the PR. No other item is merged before it.

## Formal spec
S5 is the first slice with formal checks, but this rule is TypeScript.
It is checked by the unit tests.

### Files
`factory/src/code/jml.ts`. Tests import from `../../src/code/jml`, with no file
extension.

### Rules (`factory/src/code/jml.ts`)
```ts
export function findJmlAssume(content: string): boolean;
export function rejectsJmlAssume(filePath: string, content: string): boolean;
```

Invariants:
1. `findJmlAssume` is true for `/*@ assume x > 0; @*/`, for `//@ assume x > 0;`, and
   for a block annotation that spans lines and contains `assume` as a whole word.
2. `findJmlAssume` is false for a plain comment `// we assume x > 0`, for a plain
   block comment `/* assume x > 0; */`, and for content with no `assume`.
3. `rejectsJmlAssume` is true only when the path ends in `.java` (case-insensitive)
   and `findJmlAssume(content)` is true.
4. Each function is pure. It does not change its input and never throws.