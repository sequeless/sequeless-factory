# GATE-2: a read-only gate adapter

```yaml
slice: s2-gate-checks
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR."
checks:
  - id: GATE-2-A1
    says: "The adapter reads branch protection and the workflow files with read-only GET requests, builds the facts, calls the three rules and combines their checks, and returns one gate-error verdict instead of throwing when a request fails."
    kind: test
    targets: [factory/test/gate/adapter.test.ts]
```

## Why
Slice S2 must judge the work before each build item. The rules of GATE-1 are pure, but the facts must come from GitHub. This adapter gets the facts with read access only and gives them to the rules. It must never change GitHub, never throw at the caller, and never put a credential in a text.

## What
`createGateAdapter(deps)` in `factory/src/gate/adapter.ts`. It implements the `Gate` port from `factory/src/gate/contract.ts`. A test injects a fake `fetchImpl`; the adapter has no network of its own in the tests.

- One `inspect()` call reads two kinds of data with GET requests: the branch protection of the target branch, then the workflow files of `.github/workflows/`.
- From the protection JSON it builds `BranchProtectionFacts`: the required checks, the allowed merge methods and the review setting.
- From each workflow file it collects every `uses:` line as `WorkflowUse[]`. It does this with a plain line scan. There is no YAML parser.
- It calls the three rules from `deps.rules` and returns `combineChecks([...])`.
- If any request fails, `inspect()` gives one `gate-error` check with `ok: false`. It never throws.

## Limits
- Read-only. The adapter sends GET requests only. It never writes to GitHub.
- No credential in any output text. The error detail never holds a token or a header value.
- The rules come from `deps`. This item never imports the GATE-1 module.
- The workflow scan is pure string parsing of lines. The adapter has no YAML dependency.
- The adapter holds no token of its own in this item. A caller may pass headers, but the adapter never logs them and never puts them in a `detail`.
- Not in scope: the known-bad probes and the reactions (GATE-3), the rules themselves (GATE-1), any schedule.

## Rollback
Revert the PR. Nothing else calls `createGateAdapter` until GATE-3 and the orchestrator wire it in.

## Formal spec

The module is `factory/src/gate/adapter.ts`. It imports the types from `factory/src/gate/contract.ts` only.

```ts
export interface GateAdapterDeps {
  /** Injected in tests. Resolves for each HTTP status. Never logs. */
  fetchImpl: (url: string, init?: { headers?: Record<string, string> }) =>
    Promise<{ status: number; text(): Promise<string> }>;
  owner: string;
  repo: string;
  branch: string;
  /** The check contexts that the build item must pass, from the spec or the settings. */
  required: readonly string[];
  rules: GateRules;
}
export function createGateAdapter(deps: GateAdapterDeps): Gate;
```

**Requests of one `inspect()` call.** The adapter sends GET requests only, in this order:

1. `https://api.github.com/repos/{owner}/{repo}/branches/{branch}/protection`
2. `https://api.github.com/repos/{owner}/{repo}/contents/.github/workflows`
3. For each entry of that list whose `name` ends in `.yml` or `.yaml`: a GET of the entry's `download_url`. All other entries are skipped. This keeps the number of requests small and deterministic.

**Facts from the protection JSON.** The adapter reads the standard fields only:

| Field of `BranchProtectionFacts` | Source in the JSON |
|---|---|
| `requiredChecks` | `required_status_checks.contexts`; an empty list when the field is missing or null |
| `allowedMergeMethods` | `["merge", "squash", "rebase"]`, keeping each one whose matching flag is `true`: `allow_merge_commit`, `allow_squash_merge`, `allow_rebase_merge` |
| `requiresApprovingReview` | `true` when `required_pull_request_reviews` is present and not null; else `false` |

**Workflow uses.** For each workflow file, the adapter scans the text line by line. On each line it finds the first `uses:` and the token that follows it. It splits the token at the last `@`: the part before is `repo`, the part after is `ref`. The `path` is the path of the file, for example `.github/workflows/ci.yml`. A line with no `uses:` token is ignored. There is no YAML parser.

**Verdict.** The adapter calls, in this order:

```ts
rules.branchProtection(facts, deps.required)
rules.workflowPins(uses)
rules.reviewSetting(facts)
```

and returns `combineChecks([bp, pins, review])`.

**Failure rule.** If any request fails, the adapter must NOT throw:

- a non-2xx status, or
- an error that `fetchImpl` throws.

In these cases `inspect()` returns:

```ts
combineChecks([{ id: "gate-error", ok: false, detail }])
```

The `detail` is plain text that names the failing step, for example "read branch protection" or "read .github/workflows/ci.yml", and the HTTP status when there is one. The `detail` never holds a token and never holds a header value. A failure never crashes the caller.

**Invariants**
1. The adapter sends GET requests only. It never writes GitHub.
2. `inspect()` never throws. Every path gives a `GateVerdict`.
3. No output text holds a credential, a token or a header value.
4. The adapter imports `contract.ts` and nothing else from the factory, and never imports the GATE-1 module.