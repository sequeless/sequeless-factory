# PAGE-1: Private page

```yaml
slice: s1-one-issue-queue
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR. Delete the STOP file by hand if it exists. Nothing else calls the page before DEPLOY-1."
checks:
  - id: PAGE-1-A1
    says: "A request without the header Tailscale-User-Login, or with a login other than settings.ownerLogin, gets 403 and an empty body, on every path and method, and nothing changes."
    kind: test
    targets: [factory/test/page/page.test.ts]
  - id: PAGE-1-A2
    says: "GET / from the owner shows the queue in order, with state and pin, and shows the text of issues as plain text: no markup from the text reaches the page."
    kind: test
    targets: [factory/test/page/page.test.ts]
  - id: PAGE-1-A3
    says: "POST /stop writes the STOP file and kills the running containers. POST /resume removes the file. isStopped() follows the file."
    kind: test
    targets: [factory/test/page/page.test.ts]
```

Covers S1-A3 (no page without the owner identity) and S1-A5 (the stop switch).

## Why
The owner must see the queue and stop all work from a phone, and nobody else may. The titles and bodies of issues come from outside and are not trusted. If the page ran their markup, an issue could act as the owner.

## What
Code in `factory/src/page/page.ts`, port `Page` (existing). `createPage` also serves HTTP on port 8088, behind `tailscale serve`, which sets the identity header.
- `GET /` shows the queue.
- `POST /stop` writes the STOP file, then calls `Agent.killAll()`.
- `POST /resume` removes the STOP file.
- The orchestrator (ORCH-1) reads `isStopped()` before it starts a run. The compose wiring is DEPLOY-1.

## Limits
- Only the owner login gets a page. The page holds no GitHub credential and never approves, merges or releases.
- Issue and agent text is escaped and shown as plain text. The server sends `X-Content-Type-Options: nosniff` and a CSP of `default-src 'none'`.
- No other route exists: they give 404 to the owner. No state-changing `GET`.
- No passkey before S6 (optional). The page trusts the identity header; the port must be reachable only through `tailscale serve`.

## Rollback
Revert the PR and stop the page. Delete the STOP file by hand to allow runs again.

## Formal spec

**`createPage(o: { ownerLogin: string; items: () => Promise<WorkItem[]>; stopFile: string; agent: Pick<Agent, "killAll"> }): Page & { listen(port?: number, host?: string): Promise<number>; close(): Promise<void> }`**. `items` returns the items in queue order. `listen` returns the bound port (`0` = ephemeral, default host `127.0.0.1`).

**Identity.** `handle` and the HTTP server give `403` with an empty body when `login` is undefined, empty, or not exactly equal to `ownerLogin` (case-sensitive). This is checked before the path or method. The HTTP server takes `login` from the header `Tailscale-User-Login`; a repeated header is not the owner.

**Routes** (owner only): `GET /` gives 200, `text/html; charset=utf-8`, the queue. `POST /stop` gives 200. `POST /resume` gives 200. Any other method or path gives 404 (for example `GET /stop`, `POST /`).

**Queue.** One entry per item, in the order given: its id, state, a `pinned` marker if pinned, and its title. An empty list shows `queue is empty`.

**Plain text.** Every value from an item (title, id, body) is escaped: `&`, `<`, `>`, `"`, `'` become entities. The body of the response holds no `<` that comes from item text.

**Stop switch.** `POST /stop`: create `stopFile` (and its missing parent directory), then `await agent.killAll()`. Repeated calls are safe. `POST /resume`: remove `stopFile`; missing file is not an error. `isStopped()` is true iff `stopFile` exists. A refused request (403) never writes or removes the file and never calls `killAll`.
