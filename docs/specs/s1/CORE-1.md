# CORE-1: TypeScript package, ports and in-memory doubles

```yaml
slice: s1-one-issue-queue
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR."
checks:
  - id: CORE-1-A1
    says: "Settings load from committed defaults, an optional local file overrides them, and owner values are required only for live paths."
    kind: test
    targets: [factory/test/core/settings.test.ts]
  - id: CORE-1-A2
    says: "Each port has an in-memory double that obeys the port contract, and the Store double allows only the S1 transitions."
    kind: test
    targets: [factory/test/core/ports.test.ts]
```

## Why
Every other S1 item (TRACK-1, ORDER-1, AGENT-1, INTAKE-1, EGRESS-1, PAGE-1, ORCH-1) needs the same types, ports and test doubles. One shared base lets them work in parallel and keeps tests free of network, GitHub and Docker.

## What
- Package `factory` (TypeScript strict, vitest, Node major in `factory/.nvmrc`).
- Types `ItemState`, `Issue`, `Comment`, `WorkItem`, `QueueEntry`, `Settings`, `LiveSettings`, and the transition table of S1.
- Six ports in `factory/src/ports`: `Tracker`, `Agent`, `Store`, `Intake`, `Egress`, `Page`.
- One in-memory double for each port in `factory/src/doubles`.
- Settings loader in `factory/src/core/settings.ts`.

## Limits
- No real adapter, no SQLite, no network. Rules of intake, order and isolation belong to their own items.
- A port has no credential field. An agent task never carries a token.
- The Page double renders issue text as plain text only.

## Rollback
Revert the PR. No other item is merged before it.

## Formal spec
S1 has no OpenJML or TLA+ file. These invariants are checked by the unit tests.

### Files
`src/core/states.ts`, `src/core/settings.ts`, `src/ports/{types,tracker,agent,store,intake,egress,page,index}.ts`, `src/doubles/index.ts`. Imports in tests use no file extension.

### States (`src/core/states.ts`)
```ts
export type ItemState = "queued"|"spec"|"awaiting_signature"|"queued_for_build"|"build"|"gates"|"ready"|"merged"|"blocked";
export const ITEM_STATES: readonly ItemState[];          // all 9, in master-spec order
export const SLOT_STATES: readonly ItemState[];          // ["spec","build"]
export const S1_TRANSITIONS: ReadonlyArray<readonly [ItemState, ItemState]>;
//   queued>spec, spec>queued_for_build, spec>queued, spec>blocked, blocked>queued
export function canTransition(from: ItemState, to: ItemState): boolean;  // true iff pair in S1_TRANSITIONS
export function usesSlot(s: ItemState): boolean;         // true iff s in SLOT_STATES
export class IllegalTransitionError extends Error { from: ItemState; to: ItemState }
```

### Types (`src/ports/types.ts`)
```ts
interface Issue { repo: string; number: number; title: string; body: string; authorId: number; labels: readonly string[]; open: boolean }
interface Comment { id: number; repo: string; issueNumber: number; authorId: number; body: string }
interface WorkItem { id: string /* `${issueRepo}#${issueNumber}` */; issueRepo: string; issueNumber: number; parentNumber: number;
  title: string; body: string; targetRepo: string; state: ItemState; attempts: number; pinned: boolean; prNumber: number | null }
interface QueueEntry { itemId: string; position: number /* 0-based, unique, dense */; pinned: boolean }
interface FileChange { path: string; content: string }
type IntakeEvent = { key: string; kind: "issue_opened"|"issue_edited"|"issue_comment"; repo: string; issue: Issue; comment?: Comment; senderId: number }
```

### Ports (all methods return `Promise`)
```ts
interface Tracker {
  listOpenIssues(repo: string): Promise<Issue[]>;                       // open only
  listComments(repo: string): Promise<Comment[]>;
  createSubIssues(parent: {repo: string; number: number}, drafts: {key: string; title: string; body: string}[]): Promise<Issue[]>;
                                                                        // idempotent per (parent, key); same input twice => same issues, none new
  readQueue(): Promise<QueueEntry[]>;                                   // sorted by position
  writeQueue(entries: QueueEntry[]): Promise<void>;                     // replaces all; rejects duplicate itemId or non-dense positions
  setState(itemId: string, state: ItemState): Promise<void>;
  openDraftPr(a: {itemId: string; targetRepo: string; branch: string; title: string; body: string; files: FileChange[]}): Promise<{number: number; url: string}>;
                                                                        // idempotent per itemId
  comment(repo: string, issueNumber: number, body: string): Promise<void>;
}
type RunOutcome = "ok"|"killed"|"timeout"|"error"|"unreachable";
interface Agent {
  run(task: {itemId: string; prompt: string; model: string; timeoutMin: number}): Promise<{outcome: RunOutcome; files: FileChange[]; log: string}>;
  killAll(): Promise<void>;                                             // in-flight runs resolve with outcome "killed"
}
interface Store {
  create(item: WorkItem): Promise<boolean>;     // false if id exists (no overwrite); throws unless state="queued" and attempts=0
  get(id: string): Promise<WorkItem | undefined>;   // returns a copy
  list(): Promise<WorkItem[]>;                      // copies, insertion order
  transition(id: string, to: ItemState, patch?: {attempts?: number; prNumber?: number | null; pinned?: boolean}): Promise<WorkItem>;
                                                // throws IllegalTransitionError unless canTransition; unknown id throws; failure changes nothing;
                                                // blocked>queued forces attempts=0 whatever the patch says
  saveQueue(entries: QueueEntry[]): Promise<void>;  loadQueue(): Promise<QueueEntry[]>;
  topQueued(): Promise<WorkItem | undefined>;   // first by queue position whose state is "queued"; items outside the queue are not eligible
  slotsInUse(): Promise<number>;                // count of items where usesSlot(state)
  markSeen(key: string): Promise<boolean>;      // true the first time, false after
}
interface Intake { start(onEvent: (e: IntakeEvent) => Promise<void>): Promise<void>; stop(): Promise<void> }
interface Egress { handle(r: {method: string; path: string; headers: Record<string,string>}): Promise<{status: 200|403}> }
                                                // 200 only for an allowed method+path (query ignored, no ".." segment); forwards headers unchanged
interface Page { handle(r: {method: string; path: string; login?: string}): Promise<{status: 200|403|404; contentType: string; body: string}>;
                 isStopped(): boolean }
                                                // login !== ownerLogin or absent => 403, empty body; owner GET "/" => text/plain; POST "/stop" => isStopped() true
```

### Doubles (`src/doubles/index.ts`)
```ts
createMemoryStore(): Store
createFakeTracker(seed?: {issues?: Issue[]; comments?: Comment[]}): Tracker & {subIssues: Issue[]; prs: {itemId: string; number: number}[]; comments: {repo: string; issueNumber: number; body: string}[]; states: Map<string, ItemState>}
createFakeAgent(script?: (t: AgentTask) => Promise<RunResult> | RunResult): Agent & {tasks: AgentTask[]}   // default script: outcome "ok"
createFakeIntake(): Intake & {emit(e: IntakeEvent): Promise<void>}    // emit throws if not started or stopped
createFakeEgress(allowed: {method: string; path: string}[]): Egress & {forwarded: {method: string; path: string; headers: Record<string,string>}[]}
createFakePage(o: {ownerLogin: string; items: () => Promise<WorkItem[]>}): Page
```

### Settings (`src/core/settings.ts`)
```ts
interface Settings { org: string; intakeRepo: string; targetRepo: string; label: string; slots: number; attempts: number; runTimeoutMin: number; model: string;
  ownerLogin?: string; authorIds?: number[]; botId?: number; projectNumber?: number; ollamaBase?: string }
type LiveSettings = Settings & Required<Pick<Settings, "ownerLogin"|"authorIds"|"botId"|"projectNumber"|"ollamaBase">>;
class SettingsError extends Error { missing: readonly string[]; issues: readonly string[] }
function resolveSettings(defaults: unknown, local: unknown | undefined, opts: {live: true}): LiveSettings;
function resolveSettings(defaults: unknown, local?: unknown, opts?: {live?: false}): Settings;
function loadSettings(opts?: {configDir?: string; live?: boolean}): Settings;   // reads settings.json, then optional settings.local.json
```
Invariants:
1. Result = defaults overlaid by local, key by key (shallow). Inputs are never mutated. The result is frozen.
2. A missing `settings.local.json` is not an error. A missing or malformed `settings.json`, or malformed local JSON, throws `SettingsError`.
3. An unknown key, or a wrong type, throws `SettingsError` (`issues` names the key). `slots`, `attempts`, `runTimeoutMin` are integers >= 1; strings are non-empty; `authorIds` is a non-empty array of integers when present.
4. Without `live`, owner values may be absent. With `live: true`, each absent owner value throws `SettingsError` and `missing` lists exactly the absent names.
5. The committed `factory/config/settings.json` holds exactly the eight defaults (org, intakeRepo, targetRepo, label, slots, attempts, runTimeoutMin, model) and no owner value.
6. `.gitignore` lists `factory/config/settings.local.json` and `node_modules/`.
