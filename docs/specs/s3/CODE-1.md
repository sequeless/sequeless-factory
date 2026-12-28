# CODE-1: Pure code-commit rules

```yaml
slice: s3-code-commit
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR."
checks:
  - id: CODE-1-A1
    says: "A code commit that changes a spec file, a build file or a .github file is rejected, and one that changes only source files passes."
    kind: test
    targets: [factory/test/code/rules.test.ts]
```

## Why

S3 adds a code commit to the draft PR that the spec commit opened. The spec commit is
locked: the code commit must not change the spec, the acceptance tests, a build file or
anything in `.github/`, because an agent that can change its own checks can make its
work pass (limit 5 and limit 6). The rules are pure functions, so they are one place,
need no network or GitHub, and are checked by the orchestrator before the code commit
is pushed.

## What

- Module `factory/src/code/rules.ts` with one exported function and one exported type:
  `checkCodeCommit(specPaths, changedPaths)` returns `{ ok, violations }`.
- A changed path is a violation when, after stripping one leading `./`:
  - it is one of the `specPaths` (the spec lock, which includes the acceptance tests);
  - its base name is a build file: `pom.xml`, `package.json`, `package-lock.json`,
    `build.gradle`, `build.gradle.kts`, `Makefile`, `CMakeLists.txt`, `Cargo.toml`,
    `Cargo.lock`, `go.mod`, `go.sum`;
  - its first segment is `.github`;
  - it is absolute, or has a `.` or `..` segment.
- `ok` is true only when `violations` is empty. Each violation is one plain-text
  sentence that names the path and the rule.

## Limits

- Pure: no network, no clock, no state, no input mutation. The same input twice gives
  the same result.
- The rules never edit GitHub and never read files. The orchestrator gives them the
  paths from the spec commit and from the code commit.
- The build-file list is by base name only, at any depth. A file named `pom.xml.bak`
  is not a build file.

## Rollback

Revert the PR. No other item is merged before it.

## Formal spec

S3 has no OpenJML or TLA+ file. These invariants are checked by the unit tests.

### Files

`src/code/rules.ts`. Imports in tests use no file extension.

```ts
export interface CodeCommitCheck {
  /** True only when `violations` is empty. */
  ok: boolean;
  /** One plain-text sentence per rejected path, in `changedPaths` order. */
  violations: readonly string[];
}

export function checkCodeCommit(
  specPaths: readonly string[],
  changedPaths: readonly string[],
): CodeCommitCheck;
```

Invariants:

1. `checkCodeCommit` gives `ok === true` and `violations === []` when every changed
   path is an ordinary source file (for example `src/main/java/org/sequeless/App.java`).
2. A changed path that appears in `specPaths` (after stripping one leading `./` from
   both lists) gives exactly one violation for that path, naming the path.
3. A changed path whose base name is in the build-file list gives a violation naming
   the path, at any depth (`pom.xml`, `build/pom.xml`, `package.json`).
4. A changed path whose first segment is `.github` gives a violation naming the path,
   including the path `.github` itself.
5. An absolute path, or a path with a `.` or `..` segment, gives a violation naming
   the path.
6. A path that breaks more than one rule gives one violation per broken rule is not
   required; one violation for that path is enough. `ok` is false when any violation
   exists.
7. An empty `changedPaths` list passes. Neither input is changed.
