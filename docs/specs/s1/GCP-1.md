# GCP-1: factory-gcp CLI

```yaml
slice: s1-one-issue-queue
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR. Run `factory-gcp stop`, or delete the instance and the three secrets by hand."
checks:
  - id: GCP-1-A1
    says: "The script passes bash -n, --help lists up, status, deploy, stop and resume, and an unknown subcommand exits non-zero."
    kind: test
    targets: [infra/gcp/test/smoke.sh]
  - id: GCP-1-A2
    says: "The five subcommands call the right gcloud operations, and a secret value never appears in an argument, in output or in a log."
    kind: owner
```

## Why
The owner must create, inspect, update, stop and resume the one Compute Engine instance of the factory with one command, without console clicks. The three secrets (Tailscale key, GitHub token, webhook secret) must reach the instance only through Secret Manager.

## What
One bash script, `infra/gcp/factory-gcp`, and one smoke test, `infra/gcp/test/smoke.sh`. The smoke test never calls `gcloud`. The live behavior of the subcommands is checked by the owner (GCP-1-A2) with the owner steps 5 and 6 of S1.

## Limits
- Secrets come only from files (`--tailscale-key-file`, `--github-token-file`). A file must have mode 600. The script never prints a secret, never puts one in argv, and reads it with `--data-file`.
- `factory-webhook-secret` is generated on the first `up` and never printed or saved to a file. A later `up` adds a version only for the secrets that have a flag.
- The instance has no public IP for the receiver and no external credential. The service account has only `secretmanager.secretAccessor` on these three secrets.
- `stop` suspends the instance, and does not delete it or its disk. Nothing in the script deletes data.
- The script never approves, merges or releases, and has no GitHub permission.
- The project, zone and instance name come from flags or the environment (`FACTORY_GCP_PROJECT`, `FACTORY_GCP_ZONE`), with no default for the project.

## Rollback
Revert the PR. Run `factory-gcp stop` to stop cost. To remove the factory, delete the instance and the three secrets by hand.

## Formal spec

`infra/gcp/factory-gcp` is an executable bash script (`set -euo pipefail`), invoked as `factory-gcp [--project P] [--zone Z] <subcommand> [flags]`.

| Subcommand | Behavior |
|---|---|
| `up [--tailscale-key-file F] [--github-token-file F]` | Creates the instance if it does not exist. Creates the secrets `factory-tailscale-key`, `factory-github-token` and `factory-webhook-secret` if absent. Adds a new version from each given file. Generates the webhook secret on first creation. Safe to run again. |
| `status` | Prints the instance state (`RUNNING`, `SUSPENDED`, `TERMINATED` or `NOT_FOUND`). Exits 0 for any of these. |
| `deploy` | On the instance (over `gcloud compute ssh`), pulls the latest image and runs `docker compose up -d` for the factory project. |
| `stop` | Suspends the instance. Does nothing if it is not running. |
| `resume` | Resumes a suspended instance. Does nothing if it is running. |

- `--help` (or `-h`, or no arguments) prints usage that lists `up`, `status`, `deploy`, `stop` and `resume`, and exits 0.
- An unknown subcommand prints usage to stderr and exits 2, with no `gcloud` call.
- A missing, unreadable or non-600 secret file exits 1 before any `gcloud` call.
- Any `gcloud` failure exits non-zero with its message.

**Smoke test** (`infra/gcp/test/smoke.sh`, bash). It fails until the script exists and is executable. It puts a stub `gcloud` first on `PATH` that records any call and exits 99, so any `gcloud` call fails the test. Checks: (1) the script exists and is executable; (2) `bash -n` passes; (3) `--help` exits 0 and lists all five names; (4) `bogus` exits non-zero, but not 126 or 127.
