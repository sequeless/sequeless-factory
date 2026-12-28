# LOCAL-1: One command starts the factory on one computer

```yaml
slice: s4-local-start
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR. Run `docker compose down` in infra/local."
checks:
  - id: LOCAL-1-A1
    says: "A local compose project builds one factory image and one egress image, starts the factory with the bot token and no webhook secret, and the page is reachable only on the loopback address."
    kind: test
    targets: [factory/test/egress/main.test.ts, infra/local/test/smoke.sh]
  - id: LOCAL-1-A2
    says: "The owner starts the factory with one command, opens the page on http://127.0.0.1:8088, and fetches one issue into the queue."
    kind: owner
```

## Why

S4 needs one command to start the factory on one computer, without GCP,
Tailscale or a webhook. The repository has no Dockerfile at all, and the
egress proxy has no entry point, so neither the factory nor the proxy could
run as a container. This item adds the build and the local compose project,
and the owner steps to use them.

## What

- `factory/Dockerfile` (build context `factory/`): a build stage compiles
  `src/` with `tsconfig.build.json` (the main tsconfig is type-check only).
  Two targets:
  - `factory`: node, the `docker` CLI, `dist/` and `config/settings.json`.
    Runs `node dist/main.js`. No runtime dependencies: the package has none.
  - `egress`: the same runtime. Runs `node dist/egress/main.js`.
- `factory/src/egress/main.ts`: the egress entry point. `parseEgressEnv`
  reads `FACTORY_OLLAMA_BASE` (required, the upstream) and
  `FACTORY_EGRESS_PORT` (default `8080`, a port number), then the proxy
  listens on `0.0.0.0` and stops on SIGINT/SIGTERM. The proxy itself is
  unchanged: only `/api/` paths, no key added.
- `infra/local/docker-compose.yml`: project `factory-local`, two services.
  - `factory`: built from the `factory` target. `FACTORY_LIVE=1`, the state
    volume `factory-local-data`, the git-ignored `./settings.local.json`
    mounted read-only (it carries `mode: "local"` and the owner values), the
    bot token as a file secret, `FACTORY_PROXY_URL=http://egress:8080`, and
    the host `docker.sock` mounted so the orchestrator can start runner and
    clean containers on the host daemon. Port 8088 is published on
    `127.0.0.1` only. No webhook secret, no webhook port.
  - `egress`: built from the `egress` target. Upstream from
    `FACTORY_OLLAMA_BASE` (default `http://host.docker.internal:11434`),
    `host.docker.internal` resolved to the host gateway, and no published
    port.
  - `factory-runner-net` is `internal: true`, as in DEPLOY-1.
- `infra/local/.gitignore`: `secrets/` and `settings.local.json` are never
  committed.

## Limits

- The factory container mounts `docker.sock`. This is the one place the
  factory holds Docker access; the runner containers it starts still get no
  socket, no home mount and no credential (AGENT-1). The GCP project keeps
  the no-socket rule.
- The runner and clean images are not built by this item. The compose names
  them through `FACTORY_RUNNER_IMAGE` and `FACTORY_CLEAN_IMAGE`, defaulting
  to local tags the owner builds. Until then, fetches, the queue and the
  page work, but no run starts.
- The sources use extensionless imports, which `tsc` leaves unchanged and
  Node's ESM loader rejects. The Dockerfile rewrites relative imports in
  `dist/` to add `.js` (or `/index.js`). Giving the sources explicit
  extensions is the cleaner fix, for a later item.
- The smoke test is static. It never starts a container. The live start is
  the owner check LOCAL-1-A2.

## Owner steps

1. Copy `factory/config/settings.json` to `infra/local/settings.local.json`
   (mode 600). Add `"mode": "local"` and the owner values (`ownerLogin`,
   `authorIds`, `botId`, `projectNumber`, `ollamaBase`), as in S1.
2. Put the bot token in `infra/local/secrets/github-token` (mode 600). No
   webhook secret is needed.
3. In `infra/local`, run `docker compose up --build -d`.
4. Open `http://127.0.0.1:8088` and press "Fetch now". An open issue with
   the label `factory` appears in the queue.
5. To stop: `docker compose down` in `infra/local`.

## Rollback

Revert the PR. Run `docker compose down` in `infra/local`, and add `-v` only
after a backup of the state volume.

## Formal spec

S4 has no OpenJML or TLA+ file. These invariants are checked by the unit tests.

### Files

`factory/tsconfig.build.json`, `factory/Dockerfile`,
`factory/src/egress/main.ts`, `infra/local/docker-compose.yml`,
`infra/local/.gitignore`, `infra/local/test/smoke.sh`. Imports in tests use
no file extension.

```ts
export interface EgressEnv {
  upstream: string;
  port: number;
}

export function parseEgressEnv(env: NodeJS.ProcessEnv): EgressEnv;
```

Invariants:

1. `parseEgressEnv` throws when `FACTORY_OLLAMA_BASE` is missing or blank,
   and when `FACTORY_EGRESS_PORT` is not a port number. It defaults the port
   to `8080` and returns the upstream unchanged.
2. The compose file defines `factory` and `egress`, publishes `8088` on
   `127.0.0.1` only, names no webhook secret, mounts `settings.local.json`
   read-only, mounts `docker.sock` only in the `factory` service, and marks
   `factory-runner-net` internal. `docker compose config -q` passes when
   Docker is available.
3. The Dockerfile has a `factory` target running `dist/main.js` and an
   `egress` target running `dist/egress/main.js`, both from the `tsc` build
   of `src/`.
