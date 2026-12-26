# INTAKE-1: Receiver

```yaml
slice: s1-one-issue-queue
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR. Nothing else calls the receiver before ORCH-1."
checks:
  - id: INTAKE-1-A1
    says: "The signature check accepts only a correct HMAC-SHA256 of the exact body."
    kind: test
    targets: [factory/test/intake/receiver.test.ts]
  - id: INTAKE-1-A2
    says: "An event with a bad secret, from the bot, from an author not on the list, without the label, or from another account in a comment is dropped and enqueues nothing."
    kind: test
    targets: [factory/test/intake/rules.test.ts, factory/test/intake/receiver.test.ts]
  - id: INTAKE-1-A3
    says: "The receiver accepts issues and issue_comment events (also on pull requests), and only puts them in the durable queue of the Store."
    kind: test
    targets: [factory/test/intake/receiver.test.ts]
  - id: INTAKE-1-A4
    says: "The hourly poll processes only issues and comments that SQLite has not seen, with the same rules."
    kind: test
    targets: [factory/test/intake/poll.test.ts]
```

Covers S1-A2. The end-to-end part of S1-A2 stays in `factory/test/orchestrator/orchestrator.test.ts` (ORCH-1).

## Why
GitHub events start all work, so the intake is the only public part. It must accept an event only from the owner, and it must hold no credential. GitHub does not send a failed event again, so a poll closes the gap.

## What
Code in `factory/src/intake`, with in-memory tests only (no network).
- `signature.ts`, `rules.ts`, `receiver.ts`, `poll.ts`.
- The `Store` port gets a durable event queue: `enqueueEvent`, `pendingEvents`, `ackEvent`. The memory double and the SQLite adapter implement it.
- The worker of ORCH-1 reads `pendingEvents` and calls `ackEvent`. INTAKE-1 does not write that worker.

## Limits
- The receiver has no GitHub token. It does not call the Tracker. It only verifies, decides and enqueues.
- An event never starts work by itself. The worker decides.
- Text of issues and comments is stored as it came, and is shown as plain text, never as HTML.
- The poll only reads. It needs no access to webhook settings.
- Sub-issues that the factory creates must carry the label `factory`, or an owner comment on them is dropped. TRACK-1 and ORCH-1 own this.

## Rollback
Revert the PR. Remove the webhook from `sequeless-home`.

## Formal spec

**`verifyWebhookSignature(secret: string, body: Buffer | string, header: string | undefined): boolean`**
- Computes `"sha256=" + hex(HMAC_SHA256(secret, body))` on the raw bytes.
- Compares it with `header` using `crypto.timingSafeEqual`, after a length check, so the compare never throws.
- Returns `false` for an empty secret, a missing header, a prefix other than `sha256=`, a non-hex or wrong-length value, and a wrong secret or body. It never throws.

**`evaluate(e: IntakeEvent, r: IntakeRules): Decision`**, with `IntakeRules = { intakeRepo, label, authorIds, botId }`. Checks run in this order. The first failure drops the event, with this reason:
1. `repo`: `e.repo !== r.intakeRepo`.
2. `bot`: `e.senderId === r.botId`, or the comment author is the bot.
3. `author`: for `issue_opened` and `issue_edited`, `issue.authorId` is not in `authorIds` (so an edit by another writer has an effect only on an issue of the owner). For `issue_comment`, `comment.authorId` is not in `authorIds` (a comment from another account is dropped, also on an issue of the owner). An empty list drops everything.
4. `label`: `issue.labels` has no label equal to `r.label`.

Otherwise `{ accept: true }`. `rulesFromSettings(s: LiveSettings)` builds the rules.

**`commentHasEffect(item: WorkItem | undefined): boolean`**: `true` only if `item.state === "blocked"`. For all other states, and for no item, it is `false`. The worker uses it. A comment on a draft PR changes nothing in S1.

**`createReceiver({ secret, rules, store })`** returns `{ handle({ headers, body }): Promise<{ status: number }> }`. Header names are case-insensitive. Steps:
1. Bad or missing `x-hub-signature-256`: `401`. Nothing is parsed or stored.
2. Missing `x-github-event` or `x-github-delivery`, or JSON that is not valid: `400`.
3. Event `issues` with action `opened` or `edited`, or `issue_comment` with action `created`, maps to an `IntakeEvent`. A comment on a pull request is an `issue_comment` and is accepted. Other events and actions (`ping`, `pull_request`, `closed`, `deleted`): `200`, nothing stored.
4. `evaluate` drops: `200`, nothing stored.
5. Accepted: `store.enqueueEvent(e)`. New event: `202`. Key already seen: `200`, no second entry. A Store error: `500`.

Keys: `issue:<repo>#<n>` (opened), `comment:<repo>#<commentId>`, `issue-edited:<repo>#<n>:<delivery>`. The poll uses the same keys, so a webhook event and a poll event of the same thing give one entry.

**Store queue.** `enqueueEvent(e): Promise<boolean>` is atomic and durable: `false` if `e.key` was enqueued before (also after `ackEvent`). `pendingEvents()` returns copies in insertion order. `ackEvent(key)` removes the entry and keeps the key as seen.

**`createPoller({ tracker, store, rules, intervalMs = 3_600_000 })`** returns `{ intervalMs, reconcile(), start(), stop() }`.
- `reconcile()` calls only `tracker.listOpenIssues(rules.intakeRepo)` and `tracker.listComments(rules.intakeRepo)`. For each open issue it builds an `issue_opened` event (`senderId` = author). For each comment on an open issue it builds an `issue_comment` event (`senderId` = comment author). A comment on an issue that is not open is skipped. It applies `evaluate`, then `enqueueEvent`. It returns the number of new entries. A dropped item is not marked as seen, so a later label makes it count.
- `start()` runs `reconcile` every `intervalMs`, first run after one interval. An error is caught, and the next run still happens. `stop()` clears the timer.
