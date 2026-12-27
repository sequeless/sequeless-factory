# TRACK-1: createTracker over GitHub REST and GraphQL

```yaml
slice: s1-one-issue-queue
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR. Nothing else calls createTracker before ORCH-1."
checks:
  - id: TRACK-1-A1
    says: "The same sub-issue drafts twice give the same public sub-issues, and the bot is the author of each."
    kind: test
    targets: [factory/test/tracker/tracker.test.ts]
  - id: TRACK-1-A2
    says: "The Project holds the order, the pins and the item states, and an owner move is visible when the order is read again."
    kind: test
    targets: [factory/test/tracker/tracker.test.ts]
  - id: TRACK-1-A3
    says: "If GitHub refuses a Project write, the tracker fails with a typed error and writes nothing public."
    kind: test
    targets: [factory/test/tracker/tracker.test.ts]
  - id: TRACK-1-A4
    says: "One spec commit gives one draft PR, and the same call twice gives the same PR."
    kind: test
    targets: [factory/test/tracker/tracker.test.ts]
```

Covers S1-A1 (sub-issues, same event twice), S1-A3 (Project order and pins) and S1-A4 (one draft PR with one commit).

## Why
The orchestrator needs GitHub behind the `Tracker` port. The real adapter must be idempotent, keep the order private, and never hold a credential in the port.

## What
`createTracker(opts)` in `factory/src/tracker`. It implements `Tracker` with an injected `GitHubClient`. The client holds the token and does the HTTP calls with `fetch`; tests inject a fake. A live client sits behind an env flag and is skipped by default.
- Sub-issues: REST, in the intake repository. Each one is linked to its parent. A hidden marker in the body makes the call idempotent.
- Project: GraphQL, on the organization Project. It holds the order, `Pinned` and `Factory state`.
- Draft PR: REST git data API. One commit that has the spec files, one branch, one draft PR.
- Comments and open issues: REST, with pagination.

## Limits
- No token, log or secret in the port or in an error text.
- Text from issues is sent and returned as plain text. The tracker never builds HTML.
- The tracker does not read SQLite and does not decide. A Project refusal is an error for the caller.
- If an issue is created but its link to the parent fails, a retry does not find it. This is rare and the owner can close it.
- Not in scope: owner-move detection (ORDER-1), the hourly comparison (ORCH-1), a PR for code (S3).

## Rollback
Revert the PR. To undo the effects, close the sub-issues and the draft PRs.

## Formal spec

Names in the port: `writeProjectOrder` is `writeQueue`, `readProjectOrder` is `readQueue`. `setState` writes `Factory state`. The port file is unchanged.

```ts
interface GitHubClient {
  /** Resolves for each HTTP status. Rejects only for a network failure. */
  rest(req: { method: "GET"|"POST"|"PATCH"|"PUT"|"DELETE"; path: string;
              query?: Record<string, string|number>; body?: unknown }): Promise<{ status: number; data: unknown }>;
  /** Variables are always in `variables`, never inlined. */
  graphql(query: string, variables?: Record<string, unknown>): Promise<{ data?: unknown; errors?: { message: string }[] }>;
}
createTracker(o: { client: GitHubClient; org: string; projectNumber: number; botId: number }): Tracker
class TrackerError extends Error { status?: number }          // unexpected status or GraphQL error
class ProjectWriteRefused extends TrackerError {}               // GraphQL `errors` on a Project mutation
```

| Method | Contract |
|---|---|
| `listOpenIssues(repo)` | `GET /repos/{repo}/issues?state=open`, pages of 100 until a short page. Pull requests (`pull_request` key) are left out. `authorId` is `user.id`. |
| `listComments(repo)` | `GET /repos/{repo}/issues/comments`, paged. `issueNumber` comes from `issue_url`. |
| `createSubIssues(parent, drafts)` | Lists `GET .../issues/{n}/sub_issues`. A sub-issue is reused only if `user.id === botId` and its body has `<!-- factory:key=<key> -->`. Each other draft: `POST /repos/{repo}/issues` with the body plus the marker, then `POST .../sub_issues {sub_issue_id: id}`. Gives the issues in draft order, with the marker removed from `body`. |
| `writeQueue(entries)` | Rejects a duplicate `itemId` or non-dense positions before any request. Then: add missing items (`addProjectV2ItemById`), move each item after its predecessor (`updateProjectV2ItemPosition`), write `Pinned` (`updateProjectV2ItemFieldValue` with `text: "pinned"`, or `clearProjectV2ItemFieldValue`), delete other items (`deleteProjectV2Item`). Same input twice gives the same Project. |
| `readQueue()` | Reads the Project items in order. Content that is not an issue is skipped. `pinned` is a non-empty `Pinned` text. |
| `setState(itemId, s)` | Writes `Factory state` text `s`. Rejects with `TrackerError` if the item is not in the Project. |
| `openDraftPr(a)` | Finds `pulls?head={owner}:{branch}&state=all`; if found, gives it. Else: if the branch is missing, read the default branch, create one tree with `files`, one commit (message `a.title`, one parent), the ref; then `POST /pulls` with `draft: true`. Gives `{number, url}`. |
| `comment(repo, n, body)` | `POST /repos/{repo}/issues/{n}/comments {body}`, unchanged text. |

GraphQL calls: the query `organization(login: $org){ projectV2(number: $number){ id fields{nodes{id name}} items(first:100, after:$after){ nodes{ id content{ ...on Issue{number repository{nameWithOwner}} } pinned: fieldValueByName(name:"Pinned"){...on ProjectV2ItemFieldTextValue{text}} state: fieldValueByName(name:"Factory state"){...on ProjectV2ItemFieldTextValue{text}} } pageInfo{hasNextPage endCursor} } } }`, and five mutations, each with `variables.input`.

**Invariants**
1. Sub-issues are public. `createSubIssues` makes no GraphQL call, and no REST body has an order, a pin or a state.
2. The Project holds the order, `Pinned` and `Factory state`. Public places hold none of them.
3. If GitHub refuses a Project write, the tracker rejects with `ProjectWriteRefused`. The order stays in SQLite, and the factory comments on each parent issue with `comment`. The tracker does not retry and does not comment by itself.
4. Bot events never re-trigger intake. The bot creates each sub-issue, so `authorId === botId`; the receiver ignores that ID.
5. `createSubIssues` and `openDraftPr` are idempotent. The second call makes no create request.
6. A pull request has one commit from the spec files. It is a draft.
