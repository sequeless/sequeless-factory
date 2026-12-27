# DEPLOY-1: Instance compose project

```yaml
slice: s1-one-issue-queue
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR. Run `docker compose down` in infra/deploy on the instance, and run `tailscale funnel reset`."
checks:
  - id: DEPLOY-1-A1
    says: "infra/deploy/docker-compose.yml defines the orchestrator, the page and the egress services, with an internal factory-runner-net and no docker.sock."
    kind: test
    targets: [infra/deploy/test/smoke.sh]
  - id: DEPLOY-1-A2
    says: "From the second tailnet login, the page gives no private content, and the public receiver on port 8443 accepts only a correctly signed webhook."
    kind: owner
```

## Why
The factory runs on one Compute Engine instance. The orchestrator, the page and the egress proxy must start together, restart together, and keep the same limits each time. One compose project gives one place that defines those limits.

## What
One compose project in `infra/deploy/` that runs three services: `orchestrator`, `page` (port 8088) and `egress`. The runner container is started by the orchestrator, not by compose. It joins only `factory-runner-net`, an internal network where the egress proxy is the only other member. Tailscale Funnel exposes the receiver on port 8443. Tailscale Serve exposes the page to the tailnet only. The owner starts the project with `docker compose up -d`, which `factory-gcp deploy` runs.

## Limits
- No service mounts `docker.sock`, and no file of the project mentions it.
- `factory-runner-net` is `internal: true`. It has no route to the internet or to the host.
- Only the receiver is public. The page and the egress proxy are not published to the internet.
- No secret is in the compose file or in an image. The bot token and the webhook secret reach the orchestrator only, as files from Secret Manager.
- The runner gets no credential, no home mount and no volume of this project.
- Two named volumes: one for the SQLite database, one for the STOP file. The page can write the STOP file. The runner cannot see either volume.
- Tests never start Docker or reach a network.

## Rollback
Revert the PR. Run `docker compose down` on the instance (add `-v` to drop the data, only after a backup of the database). Run `tailscale funnel reset` to close the public port. Stop the instance with `factory-gcp stop`.

## Formal spec

- `infra/deploy/docker-compose.yml` is one compose project with these services:
  - `orchestrator`: runs the orchestrator, which includes the receiver. It mounts the volume `factory-data` (SQLite database) and the volume `factory-control` (STOP file). It is the only service that holds the bot token. It listens for webhooks on port 8443 on the host loopback, and Tailscale Funnel forwards the public port 8443 to it.
  - `page`: the private page, port 8088, bound to the host loopback so that `tailscale serve --https` can publish it to the tailnet only. It mounts `factory-control` and reads the queue from the orchestrator.
  - `egress`: the egress proxy. It is a member of `factory-runner-net` and of a second, non-internal network `factory-egress-net` that reaches the Ollama endpoint on the tailnet.
- Networks: `factory-runner-net` has `internal: true`. The runner joins it only at run time. `factory-egress-net` is the only network with outside access, and only `egress` joins it.
- Volumes: `factory-data` and `factory-control`, both named volumes.
- No service has a bind mount or a volume whose source contains `docker.sock`. The string `docker.sock` is not in the file.
- `infra/deploy/test/smoke.sh` (bash, `set -euo pipefail`) exits non-zero until the compose file exists. It checks that:
  1. `docker-compose.yml` exists;
  2. the services `orchestrator`, `page` and `egress` are present;
  3. `factory-runner-net` is defined and has `internal: true`;
  4. the string `docker.sock` is not in the file;
  5. `docker compose config -q` passes, only if `docker` is available (otherwise this check is skipped with a message).
