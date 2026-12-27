# HOME-1: llm-proxy

```yaml
slice: s1-one-issue-queue
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR. Run `docker compose down` in infra/llm-proxy and remove the llm-proxy node in the Tailscale admin console."
checks:
  - id: HOME-1-A1
    says: "infra/llm-proxy/docker-compose.yml defines a forwarder and a Tailscale node llm-proxy with tag:llm-proxy, and .env.example holds a TS_AUTHKEY= placeholder."
    kind: test
    targets: [infra/llm-proxy/test/smoke.sh]
  - id: HOME-1-A2
    says: "From factory-host, TCP 11434 on llm-proxy reaches the owner's Ollama, and no other node or port does."
    kind: owner
```

## Why
The factory runs on a GCP instance and needs a model. The model (Ollama) runs on the owner's Mac. The Mac must not be exposed to the internet or to the whole tailnet. A tagged Tailscale node that forwards one port gives the instance a narrow, revocable path.

## What
A compose project `llm-proxy` in `infra/llm-proxy/`: a Tailscale node named `llm-proxy` with `tag:llm-proxy`, and a forwarder that relays TCP 11434 on that node to Ollama on the Mac. The tailnet policy (owner step 4) grants `tag:factory` to `tag:llm-proxy` on TCP 11434 only. The owner starts it with `docker compose up -d`.

## Limits
- The auth key is only in `infra/llm-proxy/.env` (mode 600), as `TS_AUTHKEY=<key>`. `.env` is never committed. `.env.example` carries a placeholder only.
- The forwarder listens on 11434 and forwards to Ollama only. It adds no key and no other port.
- The node is tagged. It is not an exit node, and it does not advertise routes or SSH.
- Tailscale state lives in a named volume, so a restart keeps the node identity.
- No code of the factory reads or writes this project. Tests never start Docker or reach a network.

## Rollback
Revert the PR. Run `docker compose down` (add `-v` to drop the node state), then remove the `llm-proxy` node in the Tailscale admin console and expire its key.

## Formal spec

- `infra/llm-proxy/docker-compose.yml` has the project name `llm-proxy` and at least two services:
  - `llm-proxy`: the Tailscale node. Hostname `llm-proxy`. `TS_AUTHKEY` comes from `.env`. `TS_EXTRA_ARGS` includes `--advertise-tags=tag:llm-proxy`. State is a named volume.
  - `forwarder`: shares the network of `llm-proxy` (`network_mode: service:llm-proxy`) and relays TCP 11434 to `host.docker.internal:11434`.
- `infra/llm-proxy/.env.example` contains the line `TS_AUTHKEY=` with a placeholder value, and a comment that the real key goes in `.env` with mode 600.
- `.env` is git-ignored.
- `infra/llm-proxy/test/smoke.sh` (bash, `set -euo pipefail`) exits non-zero until the compose file exists. It checks that:
  1. `docker-compose.yml` exists;
  2. the services `llm-proxy` and `forwarder` are present;
  3. the file contains `tag:llm-proxy`;
  4. `.env.example` exists and contains `TS_AUTHKEY=`;
  5. `docker compose config -q` passes, only if `docker` is available (otherwise this check is skipped with a message).
