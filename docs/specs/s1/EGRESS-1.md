# EGRESS-1: Egress proxy

```yaml
slice: s1-one-issue-queue
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR. Nothing else calls the proxy before DEPLOY-1."
checks:
  - id: EGRESS-1-A1
    says: "A request to a model path (/api/*, except model management) is forwarded to settings.ollamaBase with its method, query, body and streamed response, and the upstream status is returned."
    kind: test
    targets: [factory/test/egress/proxy.test.ts]
  - id: EGRESS-1-A2
    says: "Every other path, every path that escapes /api/ by dot segments, encoding or backslash, and every method other than GET, HEAD and POST gets 403, and the upstream receives nothing."
    kind: test
    targets: [factory/test/egress/proxy.test.ts]
  - id: EGRESS-1-A3
    says: "The proxy adds no key, and removes any Authorization, Cookie or proxy header from the request. An unreachable upstream gives 502."
    kind: test
    targets: [factory/test/egress/proxy.test.ts]
```

Covers the proxy part of S1-A5: the runner can reach the model, and nothing else.

## Why
The runner has no credential and no route to the tailnet. Its only network is `factory-runner-net`, and the proxy is the only other member. If the proxy forwards too much, the runner can reach other tailnet services, or change the models of the owner. The rules must be small and testable with local servers.

## What
Code in `factory/src/egress/proxy.ts`. It is a reverse proxy, not a CONNECT proxy: the runner sends plain HTTP to the proxy, and the proxy sends it to `settings.ollamaBase` only. The upstream host never comes from the request.
- `createEgressProxy({ upstream })`: implements the `Egress` port (`handle`) and adds `listen`, `close`.
- The compose wiring (two networks: `factory-runner-net` and one with the route to the tailnet) is DEPLOY-1.

## Limits
- Allowed: `GET`, `HEAD`, `POST` on `/api/<name>`, except the model-management names `pull`, `push`, `create`, `delete`, `copy`.
- Everything else gets 403: other paths, other methods, dot segments, encoded `.` `/` `\`, and a backslash.
- No key is added. `Authorization`, `Cookie` and `Proxy-*` headers from the runner are dropped.
- The proxy follows no redirect, opens no other upstream, and logs no body.
- The proxy never approves, merges or releases, and holds no GitHub credential.

## Rollback
Revert the PR. Stop the proxy container. The runner then has no network at all, which is safe.

## Formal spec

**Port.** `Egress.handle(r: EgressRequest): Promise<{ status: 200 | 403 }>` (existing). `200` means "would be forwarded".

**`isAllowed(method: string, rawTarget: string): boolean`** (pure). `rawTarget` is the request target as received (path and optional query).
- Let `p` be `rawTarget` up to the first `?`. `isAllowed` is true only if all of these hold:
  1. `method` is `GET`, `HEAD` or `POST` (case-sensitive).
  2. `p` matches `^/api/[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$` (no `%`, no `\`, no empty segment) and no segment is `.` or `..`.
  3. The first segment after `/api/` is not in `{pull, push, create, delete, copy}`.
- A model path is `/api/*` only. `/`, `/api`, `/api/`, `/v1/*`, `/API/x` are not allowed.

**`createEgressProxy(opts: { upstream: string }): EgressProxy`**
- Throws if `upstream` is not an absolute `http:` or `https:` URL, or has user info.
- `EgressProxy` = `Egress & { listen(port?: number, host?: string): Promise<number>; close(): Promise<void> }`. `listen` returns the bound port (`0` = ephemeral; default host `127.0.0.1`).
- For each request: if `!isAllowed(method, url)` respond `403` with a fixed plain text body and make no upstream call. Else send the same method, the target (path and query unchanged) and the body to `upstream` and stream the response (status, headers, body) back without buffering.
- Request headers forwarded: all except `host`, `connection`, `authorization`, `cookie`, `proxy-*`, `x-forwarded-*`, `forwarded`. `host` is the upstream host. The proxy sets no `Authorization` or key header.
- Upstream error or connection refused: `502`. Client abort: abort the upstream request.
- `handle({ method, path })` returns `{ status: 200 }` iff `isAllowed(method, path)`, else `{ status: 403 }`.
