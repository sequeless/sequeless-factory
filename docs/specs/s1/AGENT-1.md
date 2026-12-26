# AGENT-1: createOpencodeAgent

```yaml
slice: s1-one-issue-queue
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR. Nothing else calls the adapter before ORCH-1."
checks:
  - id: AGENT-1-A1
    says: "The docker run argv for one runner has only the internal network factory-runner-net, no mount, no docker.sock, no published port, no privilege and no host namespace."
    kind: test
    targets: [factory/test/agent/isolation.test.ts]
  - id: AGENT-1-A2
    says: "The container environment is a fixed list of names with no credential, whatever the environment of the host holds."
    kind: test
    targets: [factory/test/agent/isolation.test.ts]
  - id: AGENT-1-A3
    says: "The adapter passes the prompt by stdin, and the run timeout is runTimeoutMin minutes, to the injected Docker client."
    kind: test
    targets: [factory/test/agent/isolation.test.ts]
```

Covers the part of S1-A5 that concerns the runner: no credential, only the egress proxy as network, and the run timeout. The stop switch and the end-to-end part stay in EGRESS-1, PAGE-1 and ORCH-1.

## Why
The agent runs model-written commands. If the runner has a credential, a mount or a route to the tailnet, one bad prompt can reach them. The limits must be in the command line, so a test can check them without Docker.

## What
Code in `factory/src/agent` (`index.ts`), with in-memory tests only.
- `buildRunArgv(task, opts)`: the pure argv builder (without the `docker` word).
- `buildKillArgv(name)` and `runnerName(itemId)`.
- `createOpencodeAgent({ docker, image, proxyUrl })`: implements the `Agent` port. It builds the argv, calls the injected `DockerClient`, and maps the result.
- The runner image and its entrypoint (opencode with the Ollama model) are outside this item. The live path sits behind `FACTORY_LIVE=1` and is skipped by default.

## Limits
- The container has no credential: not in the environment, not in a file, not in the argv.
- Its only network is `factory-runner-net`. The egress proxy is the only other member. No tailnet, no published port.
- No home directory mount, no `docker.sock`, no other mount. The work directory is a `tmpfs`.
- The prompt is passed by stdin. It is never in the argv.
- The agent never approves, merges or releases. The result holds files and a log. It is not evidence.

## Rollback
Revert the PR. Remove containers with the label `factory.runner=1`.

## Formal spec

**Port.** `Agent.run(task: AgentTask): Promise<RunResult>` and `Agent.killAll(): Promise<void>` (existing, in `ports/agent.ts`). `AgentTask` has no credential field.

**Constants.** `RUNNER_NETWORK = "factory-runner-net"`.

**`buildRunArgv(task: AgentTask, opts: { image: string; proxyUrl: string }): string[]`**
- Pure. It reads no `process.env`. It throws if `image` is empty, or if `proxyUrl` is not an `http(s)` URL, has user info, or has a `.ts.net` or `100.64.0.0/10` host.
- Order: `run`, `--rm`, `-i`, `--name <runnerName>`, `--label factory.runner=1`, `--label factory.item=<id>`, `--network factory-runner-net` (exactly one `--network`), `--cap-drop ALL`, `--security-opt no-new-privileges`, `--read-only`, `--user 1000:1000`, `--tmpfs /work`, `--tmpfs /tmp`, `--workdir /work`, then the `-e NAME=value` pairs, then `image` as the last element.
- Never present: `-v`, `--volume`, `--mount`, `-p`, `-P`, `--publish`, `--privileged`, `--cap-add`, `--device`, `--env-file`, `--link`, `--add-host`, a host namespace (`--pid`, `--ipc`, `--uts`, `--userns` with `host`), and any element that contains `docker.sock`, `/Users`, `/home`, `$HOME` or `~`.
- Environment: exactly `OLLAMA_BASE_URL=<proxyUrl>`, `FACTORY_MODEL=<task.model>`, `FACTORY_ITEM_ID=<task.itemId>`. Each `-e` has `NAME=value`. A bare `-e NAME` is never used, because it copies the host value.
- `runnerName(itemId)` = `factory-runner-` + `itemId` with each character outside `[A-Za-z0-9_.-]` replaced by `-`. It is deterministic and safe as one argv element.

**`buildKillArgv(name: string): string[]`** = `["kill", name]`.

**`DockerClient`** (injected; the real one spawns `docker` with `execFile`, never a shell):
`exec(argv: string[], o: { stdin: string; timeoutMs: number }): Promise<{ exitCode: number | null; stdout: string; timedOut: boolean; killed: boolean }>`, and `kill(name: string): Promise<void>`, `killAllRunners(): Promise<void>` (by label).

**`createOpencodeAgent(deps)` result kinds.** The adapter calls `exec(buildRunArgv(...), { stdin: task.prompt, timeoutMs: task.timeoutMin * 60_000 })`. The orchestrator owns the stop: after the timeout the client kills the container by name.

| Condition | `outcome` |
|---|---|
| `killed` (by `killAll`) | `killed` |
| `timedOut` | `timeout` |
| exit code 0 and valid result JSON on stdout | `ok`, with `files` and `log` |
| exit code 75 (the runner could not reach the model) | `unreachable` |
| any other exit code, invalid JSON, or a client error | `error` |

`killed` wins over `timedOut`. `run` never rejects. `killAll()` calls `killAllRunners()`, and in-flight runs resolve `killed`.
