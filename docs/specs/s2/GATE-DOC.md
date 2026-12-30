# GATE-DOC: Owner steps for the S2 gate checks

```yaml
slice: s2-gate-checks
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Remove the branch protection and the workflow pins by hand. The gate code is inert until the owner wires it."
checks:
  - id: GATE-DOC-A1
    says: "The owner has set the branch protection, the workflow pins and the token permission that the S2 gate checks need."
    kind: owner
```

## Why
The S2 code (GATE-1, GATE-2, GATE-3) judges the target repository, but it changes nothing there.
Three things must exist on GitHub before the gate can pass, and only the owner can do them:
the branch protection, the pinned workflows, and the token permission. The spec
(`docs/specs/software-factory.md` in `sequeless-home`, section S2) says the gate check program has read access only,
so every write below is an owner step.

## Steps

Do these steps on the target repository (`sequeless/sequeless-prototype`) before the first
build item runs.

1. Branch protection on `main`:
   - Require the listed CI checks as status checks. The list must match the `required`
     setting that the gate reads (GATE-2).
   - Permit rebase merges. Squash removes the spec commit, so it stays off.
   - Do not require an approving review. A required review stops auto-merge from ever
     starting; the GATE-1 `review-setting` check fails on it.
2. Pin the called workflows by commit SHA:
   - In `.github/workflows/`, change every `uses:` line from a movable ref
     (for example the tag `workflows-v0.1.5` of `sequeless/sequeless-build`) to a full
     40-hex commit SHA. A tag can move; a SHA cannot.
   - Record the SHA of the pinned `sequeless-build` commit. When that repository releases
     a new tag, the owner moves the pin by hand; the GATE-1 `workflow-pins` check fails on
     any movable ref.
3. Token permission:
   - The bot token keeps its S1 permissions. The gate reads with read access only, so no
     new write permission is needed for GATE-2. If the owner later lets the gate open
     probe branches, that is a separate permission decision for the owner.

## What is outside this item
- The gate never writes to GitHub. It reads, judges, and reacts through the ports of
  GATE-3 (alert and stop auto-merge).
- Wiring the gate into the orchestrator (before each build item) is a later step; S2 ships
  the gate program and these owner steps first.
- The daily probe schedule and the alert channel are set by the owner when the probe runner
  is wired (GATE-3 ports).

## Rollback
Remove the branch protection and restore the workflow refs by hand. The gate code is inert
until the owner wires it, so removing these settings breaks nothing in the factory.