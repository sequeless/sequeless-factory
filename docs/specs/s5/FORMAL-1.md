# FORMAL-1: Formal-check runner behind a port

```yaml
slice: s5-formal-checks
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR."
checks:
  - id: FORMAL-1-A1
    says: "A formal check builds the OpenJML or TLC argv with no credential and no home mount, maps the exec outcome to ok, timeout or error, and a broken example passes the rule only when the checker completes and rejects it."
    kind: test
    targets: [factory/test/formal/formal.test.ts]
```

## Why
S5 adds the kinds `jml` and `tla`. A kind is a promise: `jml` means OpenJML checked the
contract, `tla` means TLC checked the model. FORMAL-1 runs those checkers in a clean
container, behind a port, the same way CONT-1 runs the tests. The orchestrator starts it,
not the runner, and the check gets no credential. A formal check also needs a broken
example that must fail; the rule below is what makes the promise have teeth.

## What
- `factory/src/formal/index.ts` (new), mirroring `factory/src/container/clean.ts`:
  - `FormalCheckKind = "jml" | "tla"`.
  - `buildFormalCheckArgv(o)` builds one `docker run` argv: `--rm`, `--network`
    (default `factory-runner-net`), `--read-only`, `--workdir /work`, one `-v`
    mount, then the image and the checker command.
    - `jml`: `["jml", "-check", o.file]` (OpenJML).
    - `tla`: `["java", "-jar", "/opt/tla2tools.jar", "-modelcheck", o.file]` (TLC).
  - `buildFormalCheckEnv()` returns `{}`: no credential enters the check.
  - `runFormalCheck(o, exec)` runs the argv through the injected `FormalExec` and maps
    the outcome: exit 0 is `ok`; a timeout is `timeout`; any other exit or an exec
    error is `error`. The module never imports `child_process`.
  - `brokenExampleFails(result)` is the broken-example rule: true only when the
    checker completed and rejected the example (`kind` is `error` with a non-null
    `exitCode`). An `ok`, a `timeout` or an exec error does not count.
  - `formalFilesOf(files)` and `brokenExampleFilesOf(files)` pick the formal files
    out of a spec's files: a path `docs/specs/<name>/formal/<base>.jml` or
    `docs/specs/<name>/formal/<base>.tla` is a formal file of the matching kind. A
    base that ends in `Broken` is a broken example; the others are formal checks.

## Limits
- The container image is not built by this item. The image provides `jml` and
  `/opt/tla2tools.jar`; ORCH-5 names it through an env var, as with
  `FACTORY_RUNNER_IMAGE` and `FACTORY_CLEAN_IMAGE`. Until then, no formal check runs
  live.
- The argv is exercised only through the injected executor in tests. No test invokes
  Docker, OpenJML or TLC.
- The runner judges the formal file only. It does not read the spec README and does
  not decide the door.

## Rollback
Revert the PR. No other item is merged before it.

## Formal spec
S5 is the first slice with formal checks, but the runner itself is TypeScript.
This item is checked by the unit tests.

### Files
`factory/src/formal/index.ts`. Tests import from `../../src/formal`, with no file
extension.

### Rules (`factory/src/formal/index.ts`)
```ts
export type FormalCheckKind = "jml" | "tla";

export interface FormalCheckOptions {
  kind: FormalCheckKind;
  name: string;
  image: string;
  mountDir: string;
  network?: string;     // default "factory-runner-net"
  timeoutMin?: number;  // default 60
  file: string;         // formal file inside /work
}

export interface FormalExecResult {
  exitCode: number | null;
  timedOut: boolean;
}

export type FormalExec = (
  argv: readonly string[],
  o: { timeoutMs: number },
) => Promise<FormalExecResult>;

export interface FormalRunResult {
  kind: "ok" | "timeout" | "error";
  exitCode: number | null;
}

export function buildFormalCheckArgv(o: FormalCheckOptions): string[];
export function buildFormalCheckEnv(): Record<string, string>;
export async function runFormalCheck(
  o: FormalCheckOptions,
  exec: FormalExec,
): Promise<FormalRunResult>;
export function brokenExampleFails(result: FormalRunResult): boolean;

export interface FormalFile {
  kind: FormalCheckKind;
  file: FileChange;
}

export function formalFilesOf(files: readonly FileChange[]): FormalFile[];
export function brokenExampleFilesOf(files: readonly FileChange[]): FormalFile[];
```

Invariants:
1. `buildFormalCheckArgv` gives one argv: `run`, `--rm`, `--name`, `--network`,
   `--read-only`, `--workdir /work`, one `-v` mount of `mountDir` to `/work`, the
   image, then the checker command. It adds no `--env`, `--privileged`, home mount
   or `docker.sock`.
2. The checker command is `["jml", "-check", o.file]` for `kind: "jml"` and
   `["java", "-jar", "/opt/tla2tools.jar", "-modelcheck", o.file]` for
   `kind: "tla"`.
3. `buildFormalCheckEnv` returns `{}`.
4. `runFormalCheck` passes `timeoutMs = (timeoutMin ?? 60) * 60_000` to the exec. A
   result with `timedOut` is `timeout`; exit code 0 is `ok`; any other exit code is
   `error`; an exec that throws is `error` with `exitCode` null.
5. `brokenExampleFails` is true only when `result.kind` is `"error"` and
   `result.exitCode` is not null. `ok`, `timeout` and `error` with a null exit code
   give false.
6. Each function is pure or exec-injected. It does not change its input and imports
   no `child_process`.
7. `formalFilesOf` returns, in input order, each file whose path matches
   `docs/specs/<name>/formal/<base>.jml` or `.tla` and whose base does not end in
   `Broken`, with `kind` `jml` or `tla` to match the extension. `brokenExampleFilesOf`
   returns the same matches whose base ends in `Broken`. Other paths give nothing.