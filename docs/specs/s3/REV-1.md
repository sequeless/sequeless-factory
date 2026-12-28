# REV-1: Reviewer behind a port

```yaml
slice: s3-reviewer
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR."
checks:
  - id: REV-1-A1
    says: "A different model reviews the code commit, can send the work back once, and can never make the work pass."
    kind: test
    targets: [factory/test/review/review.test.ts]
```

## Why

S3 lets a different model review the code commit before the gates open. The reviewer
is advisory only: it can send the work back one time, it can never make the work pass
(limit 6 — evidence comes from the factory or CI, never from the text of a model).
The reviewer sits behind a port, so the first adapter can use a different Ollama
model and a later one can use Claude Code. The adapter takes the model client by
injection, so the tests need no network.

## What

- Port `factory/src/ports/reviewer.ts`, exported from `factory/src/ports/index.ts`:
  `Reviewer`, `ReviewRequest`, `ReviewResult`, `ReviewVerdict` and the injected
  `ReviewClient`.
- Adapter `factory/src/review/index.ts` with `createReviewer({ client, model,
  builderModel })`. It throws when `model === builderModel`: the reviewer must be a
  different model than the builder.
- The adapter sends one prompt that contains the item id, the spec summary and the
  diff, and asks for one line `verdict: pass` or `verdict: send-back`. The rest of
  the reply becomes `notes`.
- An unparseable reply gives `send-back` (fail safe). When the request already used
  its one send-back (`sendBacksUsed >= 1`), a `send-back` verdict is clamped to
  `pass` and the notes say the send-back limit was reached.
- An error from the client propagates to the caller.

## Limits

- The reviewer never edits GitHub, never approves, never merges and never reads a
  credential. Its text is evidence of nothing.
- The adapter has no network of its own: the client is injected.
- The one-send-back limit is enforced in the adapter, not left to the caller.

## Rollback

Revert the PR. No other item is merged before it.

## Formal spec

S3 has no OpenJML or TLA+ file. These invariants are checked by the unit tests.

### Files

`src/ports/reviewer.ts` and `src/review/index.ts`. Imports in tests use no file
extension.

```ts
// src/ports/reviewer.ts
export type ReviewVerdict = "pass" | "send-back";

export interface ReviewRequest {
  itemId: string;
  diff: string;
  specSummary: string;
  /** How many times the reviewer has already sent this item back. */
  sendBacksUsed: number;
}

export interface ReviewResult {
  verdict: ReviewVerdict;
  notes: string;
}

export interface Reviewer {
  review(request: ReviewRequest): Promise<ReviewResult>;
}

/** The model client. Injected, so the adapter never talks to a network itself. */
export interface ReviewClient {
  complete(prompt: string): Promise<string>;
}

// src/review/index.ts
export function createReviewer(opts: {
  client: ReviewClient;
  model: string;
  builderModel: string;
}): Reviewer;
```

Invariants:

1. `createReviewer` throws when `model === builderModel`, and gives a `Reviewer`
   otherwise.
2. `review` calls `client.complete` once with a prompt that contains the request's
   `itemId`, `diff` and `specSummary`.
3. A reply with a line matching `verdict: pass` (case-insensitive, white space
   allowed) gives `{ verdict: "pass", notes }`; `verdict: send-back` gives
   `{ verdict: "send-back", notes }`. `notes` is the reply without the verdict
   line, trimmed.
4. A reply with no verdict line gives `{ verdict: "send-back", notes }` with
   non-empty notes that say the reply was unparseable.
5. When `sendBacksUsed >= 1` and the parsed verdict is `send-back`, the result is
   `pass` and the notes contain `send-back limit reached`. When `sendBacksUsed`
   is 0, a `send-back` verdict stays `send-back`.
6. A thrown error from `client.complete` propagates unchanged.
