// In-memory doubles for the ports. No network, no GitHub, no Docker.
import { canTransitionAll, IllegalTransitionError, usesSlot, type ItemState } from "../core/states";
import type {
  Agent,
  AgentTask,
  Comment,
  Egress,
  EgressRequest,
  EgressResponse,
  FactoryPullRequest,
  FileChange,
  Intake,
  IntakeEvent,
  Issue,
  Page,
  PageRequest,
  PageResponse,
  QueueEntry,
  RunResult,
  Store,
  Tracker,
  WorkItem,
} from "../ports";

const clone = <T>(v: T): T => structuredClone(v);

/** The fake has no bot account, so sub-issues it creates carry this author ID. */
const FAKE_BOT_AUTHOR_ID = 0;

/** Returns sorted copies. Throws on a duplicate itemId or on positions that are not 0..n-1. */
function normalizeQueue(entries: readonly QueueEntry[]): QueueEntry[] {
  const sorted = entries.map((e) => ({ ...e })).sort((a, b) => a.position - b.position);
  const seen = new Set<string>();
  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i]!;
    if (seen.has(e.itemId)) throw new Error(`duplicate queue item ${e.itemId}`);
    seen.add(e.itemId);
    if (e.position !== i) {
      throw new Error(`queue positions must be dense: expected ${i} for ${e.itemId}, got ${e.position}`);
    }
  }
  return sorted;
}

export function createMemoryStore(): Store {
  const items = new Map<string, WorkItem>();
  const seen = new Set<string>();
  let queue: QueueEntry[] = [];
  // Pending intake events, keyed by event key. Map keeps insertion order.
  const events = new Map<string, IntakeEvent>();
  // Every key ever enqueued, so that an acknowledged key stays seen.
  const eventKeys = new Set<string>();

  return {
    async create(item) {
      if (item.state !== "queued" || item.attempts !== 0) {
        throw new Error(`new item ${item.id} must be queued with 0 attempts`);
      }
      if (items.has(item.id)) return false;
      items.set(item.id, clone(item));
      return true;
    },

    async get(id) {
      const it = items.get(id);
      return it === undefined ? undefined : clone(it);
    },

    async list() {
      return [...items.values()].map(clone);
    },

    async transition(id, to, patch = {}) {
      const cur = items.get(id);
      if (cur === undefined) throw new Error(`unknown item ${id}`);
      if (!canTransitionAll(cur.state, to)) throw new IllegalTransitionError(cur.state, to);

      const next: WorkItem = { ...cur, state: to };
      if (cur.state === "blocked" && to === "queued") next.attempts = 0;
      else if (patch.attempts !== undefined) next.attempts = patch.attempts;
      if (patch.prNumber !== undefined) next.prNumber = patch.prNumber;
      if (patch.pinned !== undefined) next.pinned = patch.pinned;

      items.set(id, next);
      return clone(next);
    },

    async saveQueue(entries) {
      queue = normalizeQueue(entries);
    },

    async loadQueue() {
      return queue.map((e) => ({ ...e }));
    },

    async topQueued() {
      for (const e of queue) {
        const it = items.get(e.itemId);
        if (it?.state === "queued") return clone(it);
      }
      return undefined;
    },

    async slotsInUse() {
      let n = 0;
      for (const it of items.values()) if (usesSlot(it.state)) n++;
      return n;
    },

    async markSeen(key) {
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    },

    async enqueueEvent(e) {
      if (eventKeys.has(e.key)) return false;
      eventKeys.add(e.key);
      events.set(e.key, clone(e));
      return true;
    },

    async pendingEvents() {
      return [...events.values()].map(clone);
    },

    async ackEvent(key) {
      events.delete(key);
    },
  };
}

export type FakeTracker = Tracker & {
  subIssues: Issue[];
  prs: { itemId: string; number: number }[];
  comments: { repo: string; issueNumber: number; body: string }[];
  states: Map<string, ItemState>;
  /** Each pushFilesToPr call, in order. */
  pushes: { itemId: string; branch: string; message: string; files: FileChange[] }[];
  /** Each markReady call, by PR number, in order. */
  readyUps: number[];
  /** Each enableAutoMerge call, by PR number, in order. */
  autoMerges: number[];
  /** What listFactoryPullRequests returns (copies). Empty by default. */
  factoryPullRequests: FactoryPullRequest[];
};

export function createFakeTracker(seed: { issues?: Issue[]; comments?: Comment[] } = {}): FakeTracker {
  const issues: Issue[] = (seed.issues ?? []).map(clone);
  const seeded: Comment[] = (seed.comments ?? []).map(clone);
  const subIssues: Issue[] = [];
  const subByKey = new Map<string, Issue>();
  const prs: { itemId: string; number: number }[] = [];
  const prByItem = new Map<string, { number: number; url: string }>();
  const comments: { repo: string; issueNumber: number; body: string }[] = [];
  const states = new Map<string, ItemState>();
  const pushes: FakeTracker["pushes"] = [];
  const readyUps: number[] = [];
  const autoMerges: number[] = [];
  const factoryPullRequests: FactoryPullRequest[] = [];
  let queue: QueueEntry[] = [];
  // Issues and PRs share one number space, as on GitHub.
  let nextNumber = Math.max(0, ...issues.map((i) => i.number)) + 1;

  return {
    subIssues,
    prs,
    comments,
    states,
    pushes,
    readyUps,
    autoMerges,
    factoryPullRequests,

    async listOpenIssues(repo) {
      return issues.filter((i) => i.open && i.repo === repo).map(clone);
    },

    async listComments(repo) {
      return seeded.filter((c) => c.repo === repo).map(clone);
    },

    // The list is not keyed by repository: the fake holds the PRs of one target repo.
    async listFactoryPullRequests() {
      return factoryPullRequests.map(clone);
    },

    async createSubIssues(parent, drafts) {
      const out: Issue[] = [];
      for (const d of drafts) {
        const k = `${parent.repo}#${parent.number}:${d.key}`;
        let issue = subByKey.get(k);
        if (issue === undefined) {
          issue = {
            repo: parent.repo,
            number: nextNumber++,
            title: d.title,
            body: d.body,
            authorId: FAKE_BOT_AUTHOR_ID,
            labels: [],
            open: true,
          };
          subByKey.set(k, issue);
          subIssues.push(issue);
          issues.push(issue);
        }
        out.push(clone(issue));
      }
      return out;
    },

    async readQueue() {
      return queue.map((e) => ({ ...e }));
    },

    async writeQueue(entries) {
      queue = normalizeQueue(entries);
    },

    async setState(itemId, state) {
      states.set(itemId, state);
    },

    async openDraftPr(a) {
      const existing = prByItem.get(a.itemId);
      if (existing !== undefined) return { ...existing };
      const number = nextNumber++;
      const pr = { number, url: `https://github.com/${a.targetRepo}/pull/${number}` };
      prByItem.set(a.itemId, pr);
      prs.push({ itemId: a.itemId, number });
      return { ...pr };
    },

    async comment(repo, issueNumber, body) {
      comments.push({ repo, issueNumber, body });
    },

    async pushFilesToPr(a) {
      if (!prByItem.has(a.itemId)) throw new Error(`no draft PR for ${a.itemId}`);
      pushes.push({ itemId: a.itemId, branch: a.branch, message: a.message, files: a.files.map((f) => ({ ...f })) });
    },

    async markReady(prNumber) {
      readyUps.push(prNumber);
    },

    async enableAutoMerge(prNumber) {
      autoMerges.push(prNumber);
    },
  };
}

export type FakeAgent = Agent & { tasks: AgentTask[] };

type RunScript = (t: AgentTask) => Promise<RunResult> | RunResult;

export function createFakeAgent(
  script: RunScript = () => ({ outcome: "ok", files: [], log: "" }),
): FakeAgent {
  const tasks: AgentTask[] = [];
  // One resolver per in-flight run. killAll calls each one with outcome "killed".
  const inflight = new Set<(r: RunResult) => void>();

  return {
    tasks,

    async run(task) {
      tasks.push({ ...task });
      let release!: (r: RunResult) => void;
      const killed = new Promise<RunResult>((resolve) => {
        release = resolve;
      });
      inflight.add(release);
      try {
        return await Promise.race([Promise.resolve(script({ ...task })), killed]);
      } finally {
        inflight.delete(release);
      }
    },

    async killAll() {
      for (const release of inflight) release({ outcome: "killed", files: [], log: "" });
    },
  };
}

export type FakeIntake = Intake & { emit(e: IntakeEvent): Promise<void> };

export function createFakeIntake(): FakeIntake {
  let handler: ((e: IntakeEvent) => Promise<void>) | undefined;
  let running = false;

  return {
    async start(onEvent) {
      handler = onEvent;
      running = true;
    },

    async stop() {
      running = false;
    },

    async emit(e) {
      if (!running || handler === undefined) throw new Error("intake is not running");
      await handler(e);
    },
  };
}

export type FakeEgress = Egress & {
  forwarded: { method: string; path: string; headers: Record<string, string> }[];
};

/** Strips the query. Rejects a ".." segment (also percent-encoded). */
function isAllowedPath(allowed: readonly { method: string; path: string }[], method: string, path: string): boolean {
  const q = path.indexOf("?");
  const bare = q === -1 ? path : path.slice(0, q);
  if (bare.split("/").some((seg) => seg === ".." || seg.toLowerCase() === "%2e%2e")) return false;
  return allowed.some((a) => a.method === method && a.path === bare);
}

export function createFakeEgress(allowed: { method: string; path: string }[]): FakeEgress {
  const forwarded: FakeEgress["forwarded"] = [];

  return {
    forwarded,

    async handle(r: EgressRequest): Promise<EgressResponse> {
      if (!isAllowedPath(allowed, r.method, r.path)) return { status: 403 };
      forwarded.push({ method: r.method, path: r.path, headers: { ...r.headers } });
      return { status: 200 };
    },
  };
}

const TEXT = "text/plain; charset=utf-8";

/** Titles are untrusted. Newlines are folded so that one item is one line. The text is never HTML. */
const oneLine = (s: string): string => s.replace(/[\r\n]+/g, " ");

function renderQueue(items: readonly WorkItem[]): string {
  if (items.length === 0) return "queue is empty\n";
  return (
    items
      .map((it, i) => `${i + 1}. ${it.id} [${it.state}]${it.pinned ? " pinned" : ""} ${oneLine(it.title)}`)
      .join("\n") + "\n"
  );
}

export function createFakePage(o: { ownerLogin: string; items: () => Promise<WorkItem[]> }): Page {
  let stopped = false;

  return {
    async handle(r: PageRequest): Promise<PageResponse> {
      if (!r.login || r.login !== o.ownerLogin) return { status: 403, contentType: TEXT, body: "" };
      if (r.method === "GET" && r.path === "/") {
        return { status: 200, contentType: TEXT, body: renderQueue(await o.items()) };
      }
      if (r.method === "POST" && r.path === "/stop") {
        stopped = true;
        return { status: 200, contentType: TEXT, body: "stopped\n" };
      }
      return { status: 404, contentType: TEXT, body: "" };
    },

    isStopped() {
      return stopped;
    },
  };
}
