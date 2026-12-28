# CONT-1: Clean test container

```yaml
slice: s3-clean-container
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR."
checks:
  - id: CONT-1-A1
    says: "The clean container runs on the internal network only, with no credential, no home mount and no docker.sock, and reports ok, timeout or error."
    kind: test
    targets: [factory/test/container/clean.test.ts]
```

## Why

S3 must show that the acceptance tests fail before the code commit and pass after
it. The tests run in a clean container, started by the orchestrator (not by the
runner), with the same limits as the runner: the tests must not be able to reach
the network, steal a credential, or read the host. The container call goes through
an injected executor, so the tests assert on the built argv and environment and
never start Docker.

## What

- Module `factory/src/container/clean.ts` with `buildCleanContainerArgv`,
  `buildCleanContainerEnv` and `runCleanContainer`.
- `buildCleanContainerArgv` builds one `docker run` argv: `--rm`, `--name <name>`,
  `--network <network>` (default `factory-runner-net`), `--read-only`,
  `--workdir /work`, `-v <mountDir>:/work`, the image, then the command. It adds
  no `--env` flag, no `--privileged`, no `docker.sock` mount and no home mount.
- `buildCleanContainerEnv` returns an empty object: the container gets no
  credential and no key.
- `runCleanContainer` runs the built argv through the injected `CleanExec` with
  `timeoutMs = timeoutMin * 60_000` (default 60 minutes) and maps the result:
  `timedOut` gives `timeout`; exit code 0 gives `ok`; any other exit code, a null
  exit code, or a thrown error gives `error`.

## Limits

- The argv builder is pure. The executor is injected; this module never imports
  `child_process` and never starts Docker itself.
- The container mounts only `mountDir`. The orchestrator stages the spec files
  (fail-before run) and then the spec files plus the code files (pass-after run)
  into that directory.
- A timeout takes precedence over an exit code.

## Rollback

Revert the PR. No other item is merged before it.

## Formal spec

S3 has no OpenJML or TLA+ file. These invariants are checked by the unit tests.

### Files

`src/container/clean.ts`. Imports in tests use no file extension.

```ts
export type CleanRunResultKind = "ok" | "timeout" | "error";

export interface CleanRunOptions {
  name: string;
  image: string;
  mountDir: string;
  network?: string; // default "factory-runner-net"
  timeoutMin?: number; // default 60
  command: readonly string[];
}

export interface CleanExecResult {
  exitCode: number | null;
  timedOut: boolean;
}

export type CleanExec = (
  argv: readonly string[],
  o: { timeoutMs: number },
) => Promise<CleanExecResult>;

export interface CleanRunResult {
  kind: CleanRunResultKind;
  exitCode: number | null;
}

export function buildCleanContainerArgv(o: CleanRunOptions): string[];
export function buildCleanContainerEnv(): Record<string, string>;
export function runCleanContainer(
  o: CleanRunOptions,
  exec: CleanExec,
): Promise<CleanRunResult>;
```

Invariants:

1. The argv starts with `"run"`, contains `--rm`, `--name` followed by `name`,
   `--network` followed by the network (default `factory-runner-net`), `--read-only`,
   `--workdir` followed by `/work`, `-v` followed by `<mountDir>:/work`, then the
   image, then the command entries in order.
2. The argv contains no `--env`, no `--privileged`, no `docker.sock`, and no path
   other than `mountDir` and `/work` in a `-v` entry.
3. `buildCleanContainerEnv()` returns `{}`: no key name of a credential
   (`GITHUB_TOKEN`, `ANTHROPIC_API_KEY`, `OLLAMA_API_KEY`, `AWS_*`) appears.
4. `runCleanContainer` calls `exec` once with the argv from invariant 1 and
   `timeoutMs` equal to `timeoutMin * 60_000` (default `3_600_000`).
5. `runCleanContainer` maps: `timedOut: true` (any exit code) to
   `{ kind: "timeout", exitCode }`; `exitCode: 0` and not timed out to
   `{ kind: "ok", exitCode: 0 }`; any other exit code or `null` to
   `{ kind: "error", exitCode }`; a thrown error to `{ kind: "error", exitCode: null }`.
