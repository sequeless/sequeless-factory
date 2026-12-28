# PAGE-2: The private page in local mode

```yaml
slice: s4-page-local
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR."
checks:
  - id: PAGE-2-A1
    says: "In local mode the page needs no Tailscale identity header, listens only on loopback, refuses a foreign host name or a different site, and a fetch button runs the fetch and shows its result as plain text."
    kind: test
    targets: [factory/test/page/page.test.ts]
```

## Why

In local mode there is no Tailscale, so `tailscale serve` sets no identity
header. The page must still refuse anyone but the owner on this computer, and
the owner must be able to start a fetch from the page. The page keeps all its
other rules: no script, issue and agent text as plain text, and the stop
switch.

## What

- `PageOptions` gains two optional fields: `mode?: FactoryMode` (default
  `"gcp"`) and `fetchNow?: () => Promise<string>`. `ownerLogin` is still
  validated; in local mode the header is ignored.
- **gcp mode is unchanged.** `handle` requires the identity header to equal
  `ownerLogin`, and a cross-site write is refused. `POST /fetch` is 404.
- **Local mode:**
  - `handle` makes no identity check. `GET /`, `POST /stop` and `POST /resume`
    work with no login.
  - `POST /fetch` (only when `fetchNow` is given) calls it and returns a
    notice page with its result. The result is plain text: HTML-escaped, like
    every other text from outside. Without `fetchNow` it is 404.
  - `GET /` shows a "Fetch now" form only in local mode with `fetchNow` given.
  - `serve` refuses (403, empty body) a request whose `Host` header is missing
    or is not `127.0.0.1`, `localhost` or `[::1]`, with an optional `:port`.
  - `serve` refuses (403) a request with a `Sec-Fetch-Site` header that is not
    `same-origin` or `none`, for every method, not only writes.
  - `listen` throws when the host is not loopback (`127.0.0.1`, `::1` or
    `localhost`) or `0.0.0.0`. The default host stays `127.0.0.1`.
    `0.0.0.0` is allowed for the container: Docker forwards a
    loopback-published port to the container IP, so a loopback-only bind
    inside the container would refuse it. The compose file publishes only on
    the host loopback, and `serve` still refuses a foreign `Host` header.

## Limits

- The page still holds no GitHub credential. `fetchNow` is a callback: the
  page never reads GitHub itself.
- Local mode trusts the loopback address plus the Host and site checks. A
  process on the same computer can still call the page; that is the same trust
  as any local service.
- The fetch result is one string from the caller. The page does not parse it.

## Rollback

Revert the PR. No other item is merged before it.

## Formal spec

S4 has no OpenJML or TLA+ file. These invariants are checked by the unit tests.

### Files

`src/page/page.ts`. Imports in tests use no file extension.

```ts
export interface PageOptions {
  ownerLogin: string;
  items: () => Promise<WorkItem[]>;
  stopFile: string;
  agent: Pick<Agent, "killAll">;
  /** Default "gcp". In local mode the identity header is ignored. */
  mode?: FactoryMode;
  /** Local mode only. Returns one plain-text line about the fetch. */
  fetchNow?: () => Promise<string>;
}
```

Invariants:

1. In gcp mode (the default), every existing behaviour holds: no login or a
   wrong login gives 403 with an empty body, and `POST /fetch` gives 404.
2. In local mode, `handle` serves `GET /` and `POST /stop` with no login, and
   `POST /stop` still writes the STOP file and kills the agent.
3. In local mode with `fetchNow`, `POST /fetch` calls it once and returns 200
   with its result HTML-escaped; `GET /` contains a form posting to `/fetch`.
   Without `fetchNow`, `POST /fetch` gives 404 and `GET /` has no fetch form.
4. Over HTTP in local mode, a request with a `Host` of `evil.example` or no
   `Host` gives 403; `127.0.0.1:<port>` and `localhost:<port>` give 200. A
   `Sec-Fetch-Site` of `cross-site` gives 403 for `GET /` and `POST /fetch`;
   `same-origin` gives 200.
5. In local mode, `listen(0, "192.0.2.1")` rejects and `listen(0)` and
   `listen(0, "0.0.0.0")` bind.
