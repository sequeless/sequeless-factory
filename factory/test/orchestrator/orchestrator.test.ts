// ORCH-1: covers S1-A1 to S1-A5 end to end. In-memory doubles only: no network, no GitHub, no Docker.
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LiveSettings } from "../../src/core/settings";
import {
  createFakeAgent,
  createFakeIntake,
  createFakePage,
  createFakeTracker,
  createMemoryStore,
} from "../../src/doubles";
import { createReceiver } from "../../src/intake/receiver";
import { rulesFromSettings } from "../../src/intake/rules";
import { createOrchestrator, validateSpecFiles } from "../../src/orchestrator";
import type { CleanRunResult } from "../../src/container/clean";
import type { FormalRunResult } from "../../src/formal";
import type { AgentTask, FileChange, IntakeEvent, Issue, Reviewer, RunResult, WorkItem } from "../../src/ports";

const REPO = "sequeless/sequeless-home";
const TARGET = "sequeless/sequeless-prototype";
const OWNER = 1001;
const OTHER = 2002;
const BOT = 3003;
const OWNER_LOGIN = "owner@example.com";
const HOUR = 3_600_000;

const base: LiveSettings = {
  org: "sequeless",
  intakeRepo: REPO,
  targetRepo: TARGET,
  label: "factory",
  slots: 1,
  attempts: 1,
  runTimeoutMin: 60,
  model: "qwen-agent:latest",
  mode: "gcp",
  ownerLogin: OWNER_LOGIN,
  authorIds: [OWNER],
  botId: BOT,
  projectNumber: 1,
  ollamaBase: "http://ollama.test:11434",
};

// ---------- fixtures ----------

const tasks = (n: number): string =>
  Array.from({ length: n }, (_, i) => `- [ ] task ${i + 1}`).join("\n");

function issue(number: number, over: Partial<Issue> = {}): Issue {
  return {
    repo: REPO,
    number,
    title: `issue ${number}`,
    body: tasks(2),
    authorId: OWNER,
    labels: ["factory"],
    open: true,
    ...over,
  };
}

const opened = (i: Issue, over: Partial<IntakeEvent> = {}): IntakeEvent => ({
  key: `issue:${i.repo}#${i.number}`,
  kind: "issue_opened",
  repo: i.repo,
  issue: i,
  senderId: i.authorId,
  ...over,
});

const commented = (i: Issue, id: number, authorId = OWNER, over: Partial<IntakeEvent> = {}): IntakeEvent => ({
  key: `comment:${i.repo}#${id}`,
  kind: "issue_comment",
  repo: i.repo,
  issue: i,
  comment: { id, repo: i.repo, issueNumber: i.number, authorId, body: "go on" },
  senderId: authorId,
  ...over,
});

function goodFiles(name = "demo"): FileChange[] {
  return [
    {
      path: `docs/specs/${name}/README.md`,
      content: [
        `# Spec ${name}`,
        "",
        "```yaml",
        "slice: demo",
        "door: two-way",
        "checks:",
        "  - id: DEMO-A1",
        '    says: "It works."',
        "    kind: test",
        "    targets: [factory/test/demo.test.ts]",
        "```",
        "",
      ].join("\n"),
    },
    { path: "factory/test/demo.test.ts", content: "// test\n" },
  ];
}

const okResult = (files: FileChange[] = goodFiles()): RunResult => ({ outcome: "ok", files, log: "" });
const outcome = (o: RunResult["outcome"]): RunResult => ({ outcome: o, files: [], log: "" });

function gate(): { promise: Promise<RunResult>; release: (r: RunResult) => void } {
  let release!: (r: RunResult) => void;
  const promise = new Promise<RunResult>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

const idOf = (i: Pick<Issue, "repo" | "number">): string => `${i.repo}#${i.number}`;

// ---------- harness ----------

type Script = (t: AgentTask) => Promise<RunResult> | RunResult;

interface Opts {
  settings?: Partial<LiveSettings>;
  script?: Script;
  issues?: Issue[];
  stopped?: boolean;
  ciAccepted?: (item: WorkItem, files: FileChange[]) => Promise<boolean>;
}

const made: Array<{ stop(): Promise<void> }> = [];

function setup(o: Opts = {}) {
  const store = createMemoryStore();
  const tracker = createFakeTracker({ issues: o.issues ?? [issue(1)] });
  const agent = createFakeAgent(o.script ?? (() => okResult()));
  const intake = createFakeIntake();
  const flag = { stopped: o.stopped ?? false };
  const errors: unknown[] = [];
  const ciAccepted = vi.fn(o.ciAccepted ?? (async () => true));
  let orch!: ReturnType<typeof createOrchestrator>;
  const page = createFakePage({ ownerLogin: OWNER_LOGIN, items: () => orch.items() });
  orch = createOrchestrator({
    settings: { ...base, ...o.settings },
    store,
    tracker,
    agent,
    intake,
    page: { isStopped: () => flag.stopped || page.isStopped() },
    ciAccepted,
    onError: (e: unknown) => errors.push(e),
  });
  made.push(orch);
  return { store, tracker, agent, intake, flag, errors, ciAccepted, page, orch };
}

type Env = ReturnType<typeof setup>;

afterEach(async () => {
  for (const o of made.splice(0)) await o.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function emit(env: Env, e: IntakeEvent): Promise<void> {
  await env.intake.emit(e);
  await env.orch.idle();
}

async function startedEnv(o: Opts = {}): Promise<Env> {
  const env = setup(o);
  await env.orch.start();
  return env;
}

/** Lets the in-memory doubles settle under fake timers. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(0);
}

const ids = (items: { id: string }[]): string[] => items.map((i) => i.id);
const queueIds = async (env: Env): Promise<string[]> => (await env.tracker.readQueue()).map((e) => e.itemId);

// ---------- S1-A1 ----------

describe("S1-A1: one issue gives one set of sub-issues and one order, and a repeated event gives the same result", () => {
  it("creates one sub-issue and one item for each task, and writes the queue to SQLite and the Project", async () => {
    const env = await startedEnv({ stopped: true });
    await emit(env, opened(issue(1)));

    expect(env.tracker.subIssues.map((s) => s.title)).toEqual(["task 1", "task 2"]);
    const items = await env.store.list();
    expect(ids(items)).toEqual(env.tracker.subIssues.map(idOf));
    for (const it of items) {
      expect(it).toMatchObject({
        issueRepo: REPO,
        parentNumber: 1,
        targetRepo: TARGET,
        state: "queued",
        attempts: 0,
        pinned: false,
        prNumber: null,
      });
      expect(env.tracker.states.get(it.id)).toBe("queued");
    }

    const projectQueue = await env.tracker.readQueue();
    expect(projectQueue.map((e) => e.itemId)).toEqual(ids(items));
    expect(projectQueue.map((e) => e.position)).toEqual([0, 1]);
    expect(await env.store.loadQueue()).toEqual(projectQueue);
    expect(await env.store.pendingEvents()).toEqual([]);
    expect(env.agent.tasks).toEqual([]);
  });

  it("gives the same result when the same event comes twice, and when an unchanged edit follows", async () => {
    const env = await startedEnv({ stopped: true });
    await emit(env, opened(issue(1)));
    const items = await env.store.list();
    const queue = await env.tracker.readQueue();

    await emit(env, opened(issue(1)));
    await emit(env, opened(issue(1), { key: "issue-edited:x:1", kind: "issue_edited" }));

    expect(env.tracker.subIssues).toHaveLength(2);
    expect(await env.store.list()).toEqual(items);
    expect(await env.tracker.readQueue()).toEqual(queue);
    expect(await env.store.loadQueue()).toEqual(queue);
    expect(env.tracker.comments).toEqual([]);
  });

  it("makes one sub-issue from an issue with no task, with the title of the issue", async () => {
    const env = await startedEnv({ stopped: true });
    await emit(env, opened(issue(1, { title: "Do the thing", body: "plain text" })));
    expect(env.tracker.subIssues.map((s) => s.title)).toEqual(["Do the thing"]);
    expect(await env.store.list()).toHaveLength(1);
  });

  it("puts the items of a new issue after the items that exist", async () => {
    const env = await startedEnv({ stopped: true });
    await emit(env, opened(issue(1)));
    const first = ids(await env.store.list());
    await emit(env, opened(issue(2, { body: tasks(1) })));

    const all = ids(await env.store.list());
    expect(all).toHaveLength(3);
    expect(await queueIds(env)).toEqual(all);
    expect(all.slice(0, 2)).toEqual(first);
    expect((await env.store.loadQueue()).map((e) => e.position)).toEqual([0, 1, 2]);
  });

  it("does not loop: the sub-issues of the factory start no new order", async () => {
    const env = await startedEnv({ stopped: true });
    await emit(env, opened(issue(1)));
    await env.orch.reconcile();
    await env.orch.idle();
    await env.orch.reconcile();
    await env.orch.idle();
    expect(env.tracker.subIssues).toHaveLength(2);
    expect(await env.store.list()).toHaveLength(2);
  });
});

// ---------- S1-A2 ----------

describe("S1-A2: the worker decides each event", () => {
  const dropped: Array<[string, () => IntakeEvent]> = [
    ["an issue from the bot", () => opened(issue(1, { authorId: BOT }))],
    ["an event with the bot as sender", () => opened(issue(1), { senderId: BOT })],
    ["an author who is not on the list", () => opened(issue(1, { authorId: OTHER }))],
    ["an issue without the label", () => opened(issue(1, { labels: [] }))],
    ["an issue with another label", () => opened(issue(1, { labels: ["bug"] }))],
    ["another repository", () => opened(issue(1, { repo: "sequeless/other" }))],
    ["an edit of an issue of an unlisted author, made by the owner", () =>
      opened(issue(1, { authorId: OTHER }), { kind: "issue_edited", key: "e1", senderId: OWNER })],
    ["a comment from another account", () => commented(issue(1), 5, OTHER)],
    ["a comment from the bot", () => commented(issue(1), 6, BOT)],
  ];

  it.each(dropped)("starts nothing for %s, and acknowledges the event", async (_name, make) => {
    const env = await startedEnv();
    await emit(env, make());
    expect(env.tracker.subIssues).toEqual([]);
    expect(await env.store.list()).toEqual([]);
    expect(await env.store.loadQueue()).toEqual([]);
    expect(await env.store.pendingEvents()).toEqual([]);
    expect(env.agent.tasks).toEqual([]);
    expect(env.tracker.comments).toEqual([]);
  });

  it("accepts an edit by another writer on an issue of the owner", async () => {
    const env = await startedEnv({ stopped: true });
    await emit(env, opened(issue(1), { kind: "issue_edited", key: "e2", senderId: OTHER }));
    expect(env.tracker.subIssues).toHaveLength(2);
  });

  it("does not start work from an event that came from the bot after the factory made sub-issues", async () => {
    const env = await startedEnv({ stopped: true });
    await emit(env, opened(issue(1)));
    const sub = env.tracker.subIssues[0]!;
    await emit(env, opened({ ...sub, labels: ["factory"], authorId: BOT }, { senderId: BOT }));
    expect(env.tracker.subIssues).toHaveLength(2);
  });

  it("lets a comment change work only for a blocked item", async () => {
    const env = await startedEnv({ script: () => outcome("error") });
    await emit(env, opened(issue(1, { body: tasks(1) })));
    const sub = env.tracker.subIssues[0]!;
    const id = idOf(sub);
    expect((await env.store.get(id))).toMatchObject({ state: "blocked", attempts: 1 });
    env.flag.stopped = true;
    const runs = env.agent.tasks.length;

    const unchanged = async (): Promise<void> => {
      expect(await env.store.get(id)).toMatchObject({ state: "blocked", attempts: 1 });
      expect(await env.store.list()).toHaveLength(1);
    };
    await emit(env, commented(sub, 10, OTHER)); // another account
    await emit(env, commented(sub, 11, BOT)); // the bot
    await emit(env, commented(issue(1), 12)); // the parent issue
    await emit(env, commented(issue(99, { title: "a draft PR" }), 13)); // a PR or an unknown issue
    await unchanged();

    // The owner, on the blocked sub-issue. The sub-issue has no label in the double: the worker still accepts it.
    await emit(env, commented(sub, 14));
    expect(await env.store.get(id)).toMatchObject({ state: "queued", attempts: 0 });
    expect(env.tracker.states.get(id)).toBe("queued");
    expect(env.agent.tasks).toHaveLength(runs);

    // The item is queued now, so a second comment changes nothing.
    await emit(env, commented(sub, 15));
    expect(await env.store.get(id)).toMatchObject({ state: "queued", attempts: 0 });
    expect(await env.store.list()).toHaveLength(1);
  });

  it("keeps an event that failed, tells onError, and handles it again at the next reconcile", async () => {
    const env = await startedEnv({ stopped: true });
    vi.spyOn(env.tracker, "createSubIssues").mockRejectedValueOnce(new Error("github is down"));

    await emit(env, opened(issue(1)));
    expect(env.errors).toHaveLength(1);
    expect((await env.store.pendingEvents()).map((e) => e.key)).toEqual([`issue:${REPO}#1`]);
    expect(await env.store.list()).toEqual([]);

    await env.orch.reconcile();
    await env.orch.idle();
    expect(await env.store.pendingEvents()).toEqual([]);
    expect(await env.store.list()).toHaveLength(2);
    expect(env.tracker.subIssues).toHaveLength(2);
  });

  it("processes events from the receiver through the durable queue, and refuses a bad signature", async () => {
    // No open issues: reconcile must find nothing, so only the signed event creates work.
    const env = await startedEnv({ stopped: true, issues: [] });
    const receiver = createReceiver({ secret: "s3cret", rules: rulesFromSettings(base), store: env.store });
    const body = JSON.stringify({
      action: "opened",
      repository: { full_name: REPO },
      sender: { id: OWNER },
      issue: { number: 1, title: "issue 1", body: tasks(2), user: { id: OWNER }, labels: [{ name: "factory" }], state: "open" },
    });
    const sign = (secret: string): string => "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
    const headers = (secret: string) => ({
      "x-hub-signature-256": sign(secret),
      "x-github-event": "issues",
      "x-github-delivery": "d-1",
    });

    expect((await receiver.handle({ headers: headers("wrong"), body })).status).toBe(401);
    await env.orch.reconcile();
    await env.orch.idle();
    expect(await env.store.list()).toEqual([]);

    expect((await receiver.handle({ headers: headers("s3cret"), body })).status).toBe(202);
    expect(await env.store.pendingEvents()).toHaveLength(1);
    await env.orch.reconcile();
    await env.orch.idle();
    expect(await env.store.pendingEvents()).toEqual([]);
    expect(env.tracker.subIssues).toHaveLength(2);
  });

  it("reads open issues again each hour and handles those that it did not see", async () => {
    vi.useFakeTimers();
    const env = await startedEnv({ stopped: true, issues: [issue(1)] });
    await settle();
    expect(env.tracker.subIssues).toEqual([]);

    await vi.advanceTimersByTimeAsync(HOUR - 1);
    await settle();
    expect(env.tracker.subIssues).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    await settle();
    await env.orch.idle();
    expect(env.tracker.subIssues).toHaveLength(2);
    expect(await env.store.list()).toHaveLength(2);

    // The next hour finds nothing new.
    await vi.advanceTimersByTimeAsync(HOUR);
    await settle();
    await env.orch.idle();
    expect(env.tracker.subIssues).toHaveLength(2);
  });

  it("stops the hourly timer and the intake on stop()", async () => {
    vi.useFakeTimers();
    const env = await startedEnv({ stopped: true, issues: [issue(1)] });
    await env.orch.stop();
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    await settle();
    expect(env.tracker.subIssues).toEqual([]);
    await expect(env.intake.emit(opened(issue(1)))).rejects.toThrow();
  });
});

// ---------- S1-A3 ----------

describe("S1-A3: the queue, the pins and the private page", () => {
  async function threeItems(o: Opts = {}): Promise<{ env: Env; a: string; b: string; c: string }> {
    const env = await startedEnv({ stopped: true, issues: [issue(1, { body: tasks(3) })], ...o });
    await emit(env, opened(issue(1, { body: tasks(3) })));
    const [a, b, c] = ids(await env.store.list()) as [string, string, string];
    return { env, a, b, c };
  }

  const project = (order: string[]) => order.map((itemId, position) => ({ itemId, position, pinned: false }));

  it("pins an item that the owner moved, and keeps the pin in a new order", async () => {
    const { env, a, b, c } = await threeItems();
    expect(await queueIds(env)).toEqual([a, b, c]);

    await env.tracker.writeQueue(project([c, a, b])); // the owner moves C to the top
    await env.orch.reconcile();
    await env.orch.idle();

    const stored = await env.store.loadQueue();
    expect(stored.map((e) => e.itemId)).toEqual([c, a, b]);
    expect(stored.map((e) => e.pinned)).toEqual([true, false, false]);
    expect(await env.tracker.readQueue()).toEqual(stored);

    await emit(env, opened(issue(2, { body: tasks(1) })));
    const after = await env.store.loadQueue();
    expect(after).toHaveLength(4);
    expect(after[0]).toMatchObject({ itemId: c, position: 0, pinned: true });
    expect(after.slice(1, 3).map((e) => e.itemId)).toEqual([a, b]);
    expect(await env.tracker.readQueue()).toEqual(after);
  });

  it("does not pin when the owner made no move", async () => {
    const { env } = await threeItems();
    await env.orch.reconcile();
    await env.orch.idle();
    expect((await env.store.loadQueue()).every((e) => !e.pinned)).toBe(true);
  });

  it("starts the pinned item first when a slot is open", async () => {
    const { env, a, c } = await threeItems();
    await env.tracker.writeQueue(project([c, a, (await queueIds(env))[1]!]));
    await env.orch.reconcile();
    await env.orch.idle();

    env.flag.stopped = false;
    await env.orch.reconcile();
    await vi.waitFor(() => expect(env.agent.tasks.length).toBeGreaterThan(0));
    expect(env.agent.tasks[0]!.itemId).toBe(c);
  });

  it("moves a blocked item to queued, with attempts 0, when the owner moves it in the Project", async () => {
    const { env, a, b, c } = await threeItems({ script: () => outcome("error"), stopped: false });
    // All three items ran and failed.
    expect((await env.store.list()).map((i) => [i.state, i.attempts])).toEqual([
      ["blocked", 1],
      ["blocked", 1],
      ["blocked", 1],
    ]);
    env.flag.stopped = true;

    await env.tracker.writeQueue(project([c, a, b]));
    await env.orch.reconcile();
    await env.orch.idle();

    expect(await env.store.get(c)).toMatchObject({ state: "queued", attempts: 0 });
    expect((await env.store.loadQueue())[0]).toMatchObject({ itemId: c, pinned: true });
    expect(await env.store.get(a)).toMatchObject({ state: "blocked", attempts: 1 });
    expect(await env.store.get(b)).toMatchObject({ state: "blocked", attempts: 1 });
  });

  it("keeps the order in SQLite, and comments on each parent issue once, when GitHub refuses the Project write", async () => {
    const env = await startedEnv({ stopped: true });
    vi.spyOn(env.tracker, "writeQueue").mockRejectedValue(new Error("project write refused"));

    await emit(env, opened(issue(1)));

    expect(await env.store.loadQueue()).toHaveLength(2);
    expect(await env.store.list()).toHaveLength(2);
    expect(await env.store.pendingEvents()).toEqual([]);
    expect(env.tracker.comments).toHaveLength(1);
    expect(env.tracker.comments[0]).toMatchObject({ repo: REPO, issueNumber: 1 });
  });

  it("writes the state to the Project again at the hourly comparison, because SQLite is correct", async () => {
    const { env, a, b } = await threeItems();
    env.tracker.states.set(a, "blocked");
    env.tracker.states.delete(b);
    await env.orch.reconcile();
    await env.orch.idle();
    expect(env.tracker.states.get(a)).toBe("queued");
    expect(env.tracker.states.get(b)).toBe("queued");
  });

  it("shows the queue only to the owner on the private page", async () => {
    const { env, a, b, c } = await threeItems();
    const get = (login?: string) => env.page.handle({ method: "GET", path: "/", login });

    for (const login of [undefined, "", "other@example.com"]) {
      expect(await get(login)).toMatchObject({ status: 403, body: "" });
    }
    const ok = await get(OWNER_LOGIN);
    expect(ok.status).toBe(200);
    expect(ok.contentType).toContain("text/plain");
    expect([a, b, c].map((id) => ok.body.indexOf(id))).toEqual([...[a, b, c].map((id) => ok.body.indexOf(id))].sort((x, y) => x - y));
    for (const id of [a, b, c]) expect(ok.body).toContain(id);
  });
});

// ---------- S1-A4 ----------

describe("S1-A4: a run starts only when a slot is open", () => {
  it("runs the top item in the open slot, keeps the other one queued, and opens one draft PR with only the spec files", async () => {
    const gates: Array<ReturnType<typeof gate>> = [];
    const env = await startedEnv({
      script: () => {
        const g = gate();
        gates.push(g);
        return g.promise;
      },
    });
    const pr = vi.spyOn(env.tracker, "openDraftPr");

    await env.intake.emit(opened(issue(1)));
    await vi.waitFor(() => expect(env.agent.tasks).toHaveLength(1));
    const [first, second] = await queueIds(env);

    expect(env.agent.tasks[0]!.itemId).toBe(first);
    expect(await env.store.get(first!)).toMatchObject({ state: "spec" });
    expect(await env.store.get(second!)).toMatchObject({ state: "queued" });
    expect(await env.store.slotsInUse()).toBe(1);
    expect(env.tracker.states.get(first!)).toBe("spec");

    await env.orch.reconcile(); // does not wait for the run, and starts no second run
    await env.intake.emit(opened(issue(1), { key: "issue-edited:1:again", kind: "issue_edited" }));
    expect(env.agent.tasks).toHaveLength(1);
    expect(env.tracker.prs).toEqual([]);

    gates[0]!.release(okResult());
    await vi.waitFor(() => expect(env.agent.tasks).toHaveLength(2)); // the slot is open again
    expect(env.agent.tasks[1]!.itemId).toBe(second);

    expect(env.tracker.prs).toHaveLength(1);
    expect(pr).toHaveBeenCalledTimes(1);
    const arg = pr.mock.calls[0]![0];
    expect(arg.itemId).toBe(first);
    expect(arg.targetRepo).toBe(TARGET);
    expect(arg.files).toEqual(goodFiles());
    expect(arg.branch).toBe("factory/" + first!.replace(/[^A-Za-z0-9_.-]/g, "-"));
    const item = (await env.store.get(first!))!;
    expect(arg.title).toBe(`spec: ${item.title}`);
    expect(item).toMatchObject({ state: "queued_for_build", attempts: 0, prNumber: env.tracker.prs[0]!.number });
    expect(env.tracker.states.get(first!)).toBe("queued_for_build");

    gates[1]!.release(okResult(goodFiles("second")));
    await env.orch.idle();
    expect(env.tracker.prs.map((p) => p.itemId)).toEqual([first, second]);
    expect(env.tracker.comments).toEqual([]);
  });

  it("with two slots, runs two items at the same time and not a third", async () => {
    const env = await startedEnv({
      settings: { slots: 2 },
      issues: [issue(1, { body: tasks(3) })],
      script: () => gate().promise,
    });
    await env.intake.emit(opened(issue(1, { body: tasks(3) })));
    await vi.waitFor(() => expect(env.agent.tasks).toHaveLength(2));
    await env.orch.reconcile();
    expect(env.agent.tasks).toHaveLength(2);
    expect(await env.store.slotsInUse()).toBe(2);
  });

  it("starts nothing while the STOP file exists, and starts after it is removed", async () => {
    const env = await startedEnv({ stopped: true });
    await emit(env, opened(issue(1)));
    await env.orch.reconcile();
    await env.orch.idle();
    expect(env.agent.tasks).toEqual([]);
    expect((await env.store.list()).map((i) => i.state)).toEqual(["queued", "queued"]);

    env.flag.stopped = false;
    await env.orch.reconcile();
    await env.orch.idle();
    expect(env.agent.tasks).toHaveLength(2);
    expect(env.tracker.prs).toHaveLength(2);
  });

  it("starts nothing after the stop switch of the private page", async () => {
    const env = await startedEnv();
    expect(await env.page.handle({ method: "POST", path: "/stop", login: OWNER_LOGIN })).toMatchObject({ status: 200 });
    await emit(env, opened(issue(1)));
    expect(env.agent.tasks).toEqual([]);
    expect((await env.store.list()).map((i) => i.state)).toEqual(["queued", "queued"]);
  });

  it("checks the STOP file again after it takes the item: a stop in between gives the item back and runs nothing", async () => {
    let calls = 0;
    const env = setup({ issues: [issue(1, { body: tasks(1) })] });
    // The first check passes. Each later check says "stopped".
    const orch = createOrchestrator({
      settings: base,
      store: env.store,
      tracker: env.tracker,
      agent: env.agent,
      intake: env.intake,
      page: { isStopped: () => ++calls > 1 },
      ciAccepted: async () => true,
    });
    made.push(orch);
    await orch.start();
    await env.intake.emit(opened(issue(1, { body: tasks(1) })));
    await orch.idle();

    expect(env.agent.tasks).toEqual([]);
    const [item] = await env.store.list();
    expect(item).toMatchObject({ state: "queued", attempts: 0 });
  });

  it("gives the agent a task with exactly four keys and no credential", async () => {
    const env = await startedEnv({ settings: { model: "m:1", runTimeoutMin: 7 }, issues: [issue(1, { body: "- [ ] fix it\n  more <b>text</b>" })] });
    await emit(env, opened(issue(1, { body: "- [ ] fix it\n  more <b>text</b>" })));

    const t = env.agent.tasks[0]!;
    expect(Object.keys(t).sort()).toEqual(["itemId", "model", "prompt", "timeoutMin"]);
    expect(t.model).toBe("m:1");
    expect(t.timeoutMin).toBe(7);
    expect(t.prompt).toContain("fix it");
    expect(t.prompt).toContain("more <b>text</b>"); // text goes to the agent as it is
    expect(t.prompt).toContain(TARGET);
    expect(JSON.stringify(t)).not.toContain(base.ollamaBase);
    expect(JSON.stringify(t).toLowerCase()).not.toMatch(/token|secret|password/);
  });
});

// ---------- S1-A5 ----------

describe("S1-A5: attempts, kill, timeout and recovery", () => {
  async function single(o: Opts = {}): Promise<{ env: Env; id: string }> {
    const body = tasks(1);
    const env = await startedEnv({ issues: [issue(1, { body })], ...o });
    await emit(env, opened(issue(1, { body })));
    return { env, id: idOf(env.tracker.subIssues[0]!) };
  }

  it.each(["error", "timeout"] as const)(
    "blocks the item with attempts 1 after a run result of %s, and writes one comment",
    async (kind) => {
      const { env, id } = await single({ script: () => outcome(kind) });
      expect(await env.store.get(id)).toMatchObject({ state: "blocked", attempts: 1, prNumber: null });
      expect(env.tracker.states.get(id)).toBe("blocked");
      expect(env.tracker.prs).toEqual([]);
      expect(env.agent.tasks).toHaveLength(1);
      expect(env.tracker.comments).toHaveLength(1);
      expect(env.tracker.comments[0]).toMatchObject({ repo: REPO, issueNumber: env.tracker.subIssues[0]!.number });
      expect(typeof env.tracker.comments[0]!.body).toBe("string");
    },
  );

  it("with attempts 2, queues the item again after the first failure, and blocks it after the second", async () => {
    const { env, id } = await single({ settings: { attempts: 2 }, script: () => outcome("error") });
    expect(env.agent.tasks).toHaveLength(2);
    expect(await env.store.get(id)).toMatchObject({ state: "blocked", attempts: 2 });
    expect(env.tracker.comments).toHaveLength(1);
  });

  it("with attempts 2, a second run can still succeed", async () => {
    let n = 0;
    const { env, id } = await single({
      settings: { attempts: 2 },
      script: () => (++n === 1 ? outcome("error") : okResult()),
    });
    expect(await env.store.get(id)).toMatchObject({ state: "queued_for_build", attempts: 1 });
    expect(env.tracker.prs).toHaveLength(1);
    expect(env.tracker.comments).toEqual([]);
  });

  const invalid: Array<[string, FileChange[]]> = [
    ["no file", []],
    ["a file in .github", [...goodFiles(), { path: ".github/workflows/x.yml", content: "x" }]],
    ["a path with ..", [...goodFiles(), { path: "docs/specs/demo/../../x", content: "x" }]],
    ["no README", [{ path: "factory/test/demo.test.ts", content: "x" }]],
    ["an unknown kind", [{ path: "docs/specs/demo/README.md", content: goodFiles()[0]!.content.replace("kind: test", "kind: magic") }]],
    ["no test check", [{ path: "docs/specs/demo/README.md", content: goodFiles()[0]!.content.replace("kind: test", "kind: owner") }]],
    ["no title", [{ path: "docs/specs/demo/README.md", content: goodFiles()[0]!.content.replace("# Spec demo", "Spec demo") }]],
  ];

  it.each(invalid)("counts a spec with %s as a failed attempt and opens no PR", async (_n, files) => {
    const { env, id } = await single({ script: () => okResult(files) });
    expect(await env.store.get(id)).toMatchObject({ state: "blocked", attempts: 1, prNumber: null });
    expect(env.tracker.prs).toEqual([]);
    expect(env.ciAccepted).not.toHaveBeenCalled();
    expect(env.tracker.comments).toHaveLength(1);
  });

  it("counts an error of the tracker in the spec path as a failed attempt", async () => {
    const body = tasks(1);
    const env = setup({ issues: [issue(1, { body })] });
    vi.spyOn(env.tracker, "openDraftPr").mockRejectedValue(new Error("github is down"));
    await env.orch.start();
    await emit(env, opened(issue(1, { body })));
    const id = idOf(env.tracker.subIssues[0]!);
    expect(await env.store.get(id)).toMatchObject({ state: "blocked", attempts: 1 });
    expect(env.tracker.comments).toHaveLength(1);
  });

  it("blocks the item, with attempts unchanged, when ciAccepted is not true", async () => {
    for (const verdict of [false, undefined, 1, "true"]) {
      const { env, id } = await single({
        settings: { attempts: 3 },
        ciAccepted: async () => verdict as unknown as boolean,
      });
      expect(env.ciAccepted).toHaveBeenCalledTimes(1);
      expect(await env.store.get(id)).toMatchObject({ state: "blocked", attempts: 0, prNumber: null });
      expect(env.tracker.prs).toEqual([]);
      expect(env.agent.tasks).toHaveLength(1);
      expect(env.tracker.comments).toHaveLength(1);
      await env.orch.stop();
    }
  });

  it("gives ciAccepted the item and the files, and opens the PR when it says true", async () => {
    const { env, id } = await single();
    expect(env.ciAccepted).toHaveBeenCalledTimes(1);
    const [item, files] = env.ciAccepted.mock.calls[0]!;
    expect(item.id).toBe(id);
    expect(files).toEqual(goodFiles());
  });

  it("queues the item again, with attempts unchanged, when the run was killed", async () => {
    const gates: Array<ReturnType<typeof gate>> = [];
    const env = await startedEnv({
      issues: [issue(1, { body: tasks(1) })],
      script: () => {
        const g = gate();
        gates.push(g);
        return g.promise;
      },
    });
    await env.intake.emit(opened(issue(1, { body: tasks(1) })));
    await vi.waitFor(() => expect(env.agent.tasks).toHaveLength(1));
    const id = idOf(env.tracker.subIssues[0]!);

    env.flag.stopped = true; // the stop switch writes the file, then kills
    await env.agent.killAll();
    await env.orch.idle();

    expect(await env.store.get(id)).toMatchObject({ state: "queued", attempts: 0 });
    expect(env.tracker.states.get(id)).toBe("queued");
    expect(env.tracker.comments).toEqual([]);
    expect(env.agent.tasks).toHaveLength(1);

    env.flag.stopped = false; // resume
    await env.orch.reconcile();
    await vi.waitFor(() => expect(env.agent.tasks).toHaveLength(2));
  });

  it("queues the item again, with attempts unchanged, when the model is unreachable, and does not start a loop", async () => {
    const { env, id } = await single({ settings: { attempts: 2 }, script: () => outcome("unreachable") });
    expect(await env.store.get(id)).toMatchObject({ state: "queued", attempts: 0 });
    expect(env.agent.tasks).toHaveLength(1);
    expect(env.tracker.comments).toEqual([]);

    await env.orch.reconcile(); // the next trigger tries once more
    await env.orch.idle();
    expect(env.agent.tasks).toHaveLength(2);
    expect(await env.store.get(id)).toMatchObject({ state: "queued", attempts: 0 });
  });

  it("does not run the same sub-issue twice at the same time", async () => {
    const env = await startedEnv({ issues: [issue(1, { body: tasks(1) })], script: () => gate().promise });
    await env.intake.emit(opened(issue(1, { body: tasks(1) })));
    await vi.waitFor(() => expect(env.agent.tasks).toHaveLength(1));
    await env.intake.emit(opened(issue(1, { body: tasks(1) }), { key: "edit-1", kind: "issue_edited" }));
    await env.orch.reconcile();
    expect(env.agent.tasks).toHaveLength(1);
  });

  describe("run timeout", () => {
    it("stops the run after runTimeoutMin minutes, and counts a failed attempt", async () => {
      vi.useFakeTimers();
      const body = tasks(1);
      const env = await startedEnv({ settings: { runTimeoutMin: 5 }, issues: [issue(1, { body })], script: () => gate().promise });
      const kill = vi.spyOn(env.agent, "killAll");
      await env.intake.emit(opened(issue(1, { body })));
      await settle();
      expect(env.agent.tasks).toHaveLength(1);
      expect(env.agent.tasks[0]!.timeoutMin).toBe(5);
      const id = idOf(env.tracker.subIssues[0]!);

      await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
      await settle();
      expect(kill).not.toHaveBeenCalled();
      expect(await env.store.get(id)).toMatchObject({ state: "spec" });

      await vi.advanceTimersByTimeAsync(1);
      await settle();
      expect(kill).toHaveBeenCalledTimes(1);
      expect(await env.store.get(id)).toMatchObject({ state: "blocked", attempts: 1 }); // a timeout, not "killed"
      expect(env.tracker.comments).toHaveLength(1);
    });

    it("with attempts 2, queues the item again after the timeout and starts the next attempt", async () => {
      vi.useFakeTimers();
      const body = tasks(1);
      const env = await startedEnv({ settings: { runTimeoutMin: 5, attempts: 2 }, issues: [issue(1, { body })], script: () => gate().promise });
      await env.intake.emit(opened(issue(1, { body })));
      await settle();
      const id = idOf(env.tracker.subIssues[0]!);

      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await settle();
      expect(env.agent.tasks).toHaveLength(2);
      expect(await env.store.get(id)).toMatchObject({ state: "spec", attempts: 1 });

      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await settle();
      expect(await env.store.get(id)).toMatchObject({ state: "blocked", attempts: 2 });
    });

    it("does not stop a run that ended before the timeout", async () => {
      vi.useFakeTimers();
      const body = tasks(1);
      const env = await startedEnv({ settings: { runTimeoutMin: 5 }, issues: [issue(1, { body })] });
      const kill = vi.spyOn(env.agent, "killAll");
      await env.intake.emit(opened(issue(1, { body })));
      await settle();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await settle();
      expect(kill).not.toHaveBeenCalled();
      expect(await env.store.get(idOf(env.tracker.subIssues[0]!))).toMatchObject({ state: "queued_for_build" });
    });
  });

  describe("startup recovery", () => {
    async function seed(env: Env, attempts: number): Promise<string> {
      const item: WorkItem = {
        id: `${REPO}#5`,
        issueRepo: REPO,
        issueNumber: 5,
        parentNumber: 1,
        title: "left in spec",
        body: "",
        targetRepo: TARGET,
        state: "queued",
        attempts: 0,
        pinned: false,
        prNumber: null,
      };
      await env.store.create(item);
      await env.store.saveQueue([{ itemId: item.id, position: 0, pinned: false }]);
      await env.store.transition(item.id, "spec", { attempts });
      return item.id;
    }

    it("puts each item found in spec back to queued, with attempts unchanged, and kills old runners first", async () => {
      const env = setup({ stopped: true });
      const id = await seed(env, 1);
      const kill = vi.spyOn(env.agent, "killAll");

      await env.orch.start();

      expect(kill).toHaveBeenCalled();
      expect(await env.store.get(id)).toMatchObject({ state: "queued", attempts: 1 });
      expect(env.tracker.states.get(id)).toBe("queued");
      expect(await env.store.slotsInUse()).toBe(0);
      expect(env.agent.tasks).toEqual([]);
    });

    it("runs the recovered item when no STOP file exists", async () => {
      const env = setup();
      const id = await seed(env, 0);
      await env.orch.start();
      await env.orch.idle();
      expect(env.agent.tasks.map((t) => t.itemId)).toEqual([id]);
      expect(await env.store.get(id)).toMatchObject({ state: "queued_for_build" });
    });

    it("handles events that the last process left in the durable queue, in order", async () => {
      const env = setup({ stopped: true, issues: [] });
      await env.store.enqueueEvent(opened(issue(1, { body: tasks(1) })));
      await env.store.enqueueEvent(opened(issue(2, { body: tasks(1) })));
      await env.orch.start();
      await env.orch.idle();

      expect(await env.store.pendingEvents()).toEqual([]);
      expect(env.tracker.subIssues.map((s) => s.title)).toEqual(["task 1", "task 1"]);
      expect(ids(await env.store.list())).toEqual(env.tracker.subIssues.map(idOf));
      expect(await queueIds(env)).toEqual(env.tracker.subIssues.map(idOf));
    });

    it("starts the intake, so that new events arrive", async () => {
      const env = setup({ stopped: true });
      await expect(env.intake.emit(opened(issue(1)))).rejects.toThrow();
      await env.orch.start();
      await expect(env.intake.emit(opened(issue(1)))).resolves.toBeUndefined();
    });
  });
});

// ---------- validateSpecFiles ----------

describe("validateSpecFiles", () => {
  it("accepts a spec directory with a README, a yaml block and one test check", () => {
    expect(validateSpecFiles(goodFiles())).toEqual([]);
    expect(validateSpecFiles(goodFiles("other-1.2"))).toEqual([]);
  });

  it("accepts the kind owner next to a test", () => {
    const readme = goodFiles()[0]!;
    const content = readme.content.replace(
      '    targets: [factory/test/demo.test.ts]\n',
      '    targets: [factory/test/demo.test.ts]\n  - id: DEMO-A2\n    says: "Read it."\n    kind: owner\n',
    );
    expect(validateSpecFiles([{ ...readme, content }])).toEqual([]);
  });

  it.each([
    ["no file", []],
    ["an absolute path", [...goodFiles(), { path: "/etc/x", content: "" }]],
    ["a backslash", [...goodFiles(), { path: "a\\b", content: "" }]],
    ["a dot-dot segment", [...goodFiles(), { path: "a/../b", content: "" }]],
    [".github", [...goodFiles(), { path: ".github/x", content: "" }]],
    ["a dot segment in front of .github", [...goodFiles(), { path: "./.github/workflows/x.yml", content: "" }]],
    ["a dot segment", [...goodFiles(), { path: "docs/./specs/x", content: "" }]],
    ["two READMEs", [...goodFiles(), { path: "docs/specs/two/README.md", content: goodFiles()[0]!.content }]],
    ["a README outside docs/specs", [{ path: "README.md", content: goodFiles()[0]!.content }]],
    ["no yaml block", [{ path: "docs/specs/demo/README.md", content: "# Title\n\ntext\n" }]],
    ["an unknown kind", [{ path: "docs/specs/demo/README.md", content: goodFiles()[0]!.content.replace("kind: test", "kind: bogus") }]],
  ] as Array<[string, FileChange[]]>)("rejects %s", (_n, files) => {
    expect(validateSpecFiles(files).length).toBeGreaterThan(0);
  });

  it("reads a kind with a trailing comment, and scans a long run of spaces in linear time", () => {
    const readme = goodFiles()[0]!;
    const commented = readme.content.replace("kind: test", "kind: test   # the check kind");
    expect(validateSpecFiles([{ ...readme, content: commented }])).toEqual([]);

    const padded = readme.content.replace("kind: test", `kind: test ${" ".repeat(50_000)}x`);
    const start = performance.now();
    expect(validateSpecFiles([{ ...readme, content: padded }])).toContain("a check has an unknown kind");
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("does not change its input and does not throw on odd text", () => {
    const files = goodFiles();
    const copy = structuredClone(files);
    validateSpecFiles(files);
    expect(files).toEqual(copy);
    expect(() => validateSpecFiles([{ path: "docs/specs/x/README.md", content: "\u0000".repeat(10) }])).not.toThrow();
  });
});

// ---------- S3: build half ----------

const codeFiles = (): FileChange[] => [{ path: "src/App.java", content: "class App {}" }];

type BuildOpts = Opts & {
  reviewer?: Reviewer;
  cleanRun?: (files: FileChange[]) => Promise<CleanRunResult>;
  formalRun?: (file: FileChange) => Promise<FormalRunResult>;
};

function setupBuild(o: BuildOpts = {}) {
  const store = createMemoryStore();
  // One task, so one sub-issue and one item: the task counts below assume a single item.
  const tracker = createFakeTracker({ issues: o.issues ?? [issue(1, { body: tasks(1) })] });
  const agent = createFakeAgent(o.script ?? (() => okResult()));
  const intake = createFakeIntake();
  const flag = { stopped: o.stopped ?? false };
  const errors: unknown[] = [];
  const ciAccepted = vi.fn(o.ciAccepted ?? (async () => true));
  let orch!: ReturnType<typeof createOrchestrator>;
  const page = createFakePage({ ownerLogin: OWNER_LOGIN, items: () => orch.items() });
  orch = createOrchestrator({
    settings: { ...base, ...o.settings },
    store,
    tracker,
    agent,
    intake,
    page: { isStopped: () => flag.stopped || page.isStopped() },
    ciAccepted,
    ...(o.reviewer !== undefined ? { reviewer: o.reviewer } : {}),
    ...(o.cleanRun !== undefined ? { cleanRun: o.cleanRun } : {}),
    ...(o.formalRun !== undefined ? { formalRun: o.formalRun } : {}),
    onError: (e: unknown) => errors.push(e),
  });
  made.push(orch);
  return { store, tracker, agent, intake, flag, errors, ciAccepted, page, orch };
}

const cleanPassWhenCodePresent = async (files: FileChange[]): Promise<CleanRunResult> =>
  files.some((f) => f.path === "src/App.java") ? { kind: "ok", exitCode: 0 } : { kind: "error", exitCode: 1 };

const passingReviewer: Reviewer = {
  async review() {
    return { verdict: "pass", notes: "" };
  },
};

/** One spec run, then one code run per later call. */
function specThenCode(script: Script = () => okResult(codeFiles())): Script {
  let calls = 0;
  return (t) => {
    calls++;
    return calls === 1 ? okResult() : script(t);
  };
}

async function seedQueuedForBuild(store: ReturnType<typeof createMemoryStore>, id = "sequeless/sequeless-home#7") {
  await store.create({
    id,
    issueRepo: REPO,
    issueNumber: 7,
    parentNumber: 1,
    title: "task 1",
    body: "",
    targetRepo: TARGET,
    state: "queued",
    attempts: 0,
    pinned: false,
    prNumber: null,
  });
  await store.transition(id, "spec");
  await store.transition(id, "queued_for_build", { prNumber: 99 });
  await store.saveQueue([{ itemId: id, position: 0, pinned: false }]);
}

describe("S3: build half", () => {
  it("takes a queued_for_build item through build and gates to ready with auto-merge on", async () => {
    const env = setupBuild({ script: specThenCode(), reviewer: passingReviewer, cleanRun: cleanPassWhenCodePresent });
    await env.orch.start();
    await emit(env, opened(issue(1, { body: tasks(1) })));

    const item = (await env.store.list())[0]!;
    expect(item.state).toBe("ready");
    expect(env.agent.tasks).toHaveLength(2);
    expect(env.tracker.readyUps).toEqual([item.prNumber]);
    expect(env.tracker.autoMerges).toEqual([item.prNumber]);
    expect(env.tracker.pushes).toHaveLength(1);
    expect(env.tracker.pushes[0]!.files.map((f) => f.path)).toEqual(["src/App.java"]);
  });

  it("blocks a code commit that changes a build file", async () => {
    const cleanRun = vi.fn(cleanPassWhenCodePresent);
    const env = setupBuild({
      script: specThenCode(() => okResult([{ path: "pom.xml", content: "<project/>" }])),
      reviewer: passingReviewer,
      cleanRun,
    });
    await env.orch.start();
    await emit(env, opened(issue(1, { body: tasks(1) })));

    expect((await env.store.list())[0]!.state).toBe("blocked");
    expect(cleanRun).not.toHaveBeenCalled();
    expect(env.tracker.autoMerges).toEqual([]);
  });

  it("blocks when the tests pass before the code commit", async () => {
    const env = setupBuild({
      script: specThenCode(),
      reviewer: passingReviewer,
      cleanRun: async () => ({ kind: "ok", exitCode: 0 }),
    });
    await env.orch.start();
    await emit(env, opened(issue(1, { body: tasks(1) })));

    expect((await env.store.list())[0]!.state).toBe("blocked");
    expect(env.tracker.autoMerges).toEqual([]);
  });

  it("blocks when the tests fail after the code commit", async () => {
    const env = setupBuild({
      script: specThenCode(),
      reviewer: passingReviewer,
      cleanRun: async () => ({ kind: "error", exitCode: 1 }),
    });
    await env.orch.start();
    await emit(env, opened(issue(1, { body: tasks(1) })));

    expect((await env.store.list())[0]!.state).toBe("blocked");
    expect(env.tracker.autoMerges).toEqual([]);
  });

  it("sends the work back once on a reviewer send-back, then reaches ready", async () => {
    let reviews = 0;
    const reviewer: Reviewer = {
      async review() {
        reviews++;
        return reviews === 1 ? { verdict: "send-back", notes: "fix it" } : { verdict: "pass", notes: "" };
      },
    };
    const env = setupBuild({ script: specThenCode(), reviewer, cleanRun: cleanPassWhenCodePresent });
    await env.orch.start();
    await emit(env, opened(issue(1, { body: tasks(1) })));

    const item = (await env.store.list())[0]!;
    expect(item.state).toBe("ready");
    expect(item.attempts).toBe(0);
    expect(reviews).toBe(2);
    expect(env.agent.tasks).toHaveLength(3);
  });

  it("does not start a build while the STOP file is present", async () => {
    const env = setupBuild({ stopped: true, reviewer: passingReviewer, cleanRun: cleanPassWhenCodePresent });
    await seedQueuedForBuild(env.store);
    await env.orch.start();
    await env.orch.idle();

    expect((await env.store.get("sequeless/sequeless-home#7"))!.state).toBe("queued_for_build");
    expect(env.agent.tasks).toEqual([]);
  });

  it("recovers an item found in build to queued_for_build on start", async () => {
    const env = setupBuild({ stopped: true, reviewer: passingReviewer, cleanRun: cleanPassWhenCodePresent });
    await seedQueuedForBuild(env.store);
    await env.store.transition("sequeless/sequeless-home#7", "build");
    await env.orch.start();

    expect((await env.store.get("sequeless/sequeless-home#7"))!.state).toBe("queued_for_build");
  });

  it("records a merge and a revert", async () => {
    const env = setupBuild({ script: specThenCode(), reviewer: passingReviewer, cleanRun: cleanPassWhenCodePresent });
    await env.orch.start();
    await emit(env, opened(issue(1, { body: tasks(1) })));

    const item = (await env.store.list())[0]!;
    expect(item.state).toBe("ready");
    await env.orch.handleMerged(item.id);
    expect((await env.store.get(item.id))!.state).toBe("merged");
    expect(env.orch.merges()).toEqual([
      { itemId: item.id, prNumber: item.prNumber, result: "merged", autoMergeEnabled: true },
    ]);

    await env.orch.handleReverted(item.id);
    expect((await env.store.get(item.id))!.state).toBe("merged");
    expect(env.orch.merges()).toHaveLength(2);
    expect(env.orch.merges()[1]).toEqual({
      itemId: item.id,
      prNumber: item.prNumber,
      result: "reverted",
      autoMergeEnabled: false,
    });
  });
});

// ---------- S4: local mode ----------

const localPr = (over: Partial<{ number: number; state: "open" | "closed"; merged: boolean; ci: "success" | "failure" | "pending" | "unknown"; specFiles: FileChange[] }> = {}) => ({
  number: 99,
  state: "open" as const,
  merged: false,
  ci: "success" as const,
  specFiles: [] as FileChange[],
  ...over,
});

async function walkToReady(store: ReturnType<typeof createMemoryStore>, id = "sequeless/sequeless-home#7") {
  await store.create({
    id,
    issueRepo: REPO,
    issueNumber: 7,
    parentNumber: 1,
    title: "task 1",
    body: "",
    targetRepo: TARGET,
    state: "queued",
    attempts: 0,
    pinned: false,
    prNumber: null,
  });
  await store.transition(id, "spec");
  await store.transition(id, "queued_for_build", { prNumber: 99 });
  await store.transition(id, "build");
  await store.transition(id, "gates");
  await store.transition(id, "ready");
  return id;
}

describe("S4: local mode", () => {
  it("starts without the intake, and stop still resolves", async () => {
    const env = setup({ settings: { mode: "local" }, issues: [] });
    await env.orch.start();
    await expect(env.intake.emit(opened(issue(1)))).rejects.toThrow("intake is not running");
    await env.orch.stop();
  });

  it("fetchNow throws in gcp mode", async () => {
    const env = await startedEnv({ issues: [] });
    await expect(env.orch.fetchNow()).rejects.toThrow(/local/);
  });

  it("fetchNow enqueues a new issue once and reports the counts", async () => {
    const env = setup({ settings: { mode: "local" }, issues: [issue(1, { body: tasks(1) })], stopped: true });
    await env.orch.start();
    expect(await env.orch.fetchNow()).toBe("fetched: 1 events, 0 merged, 0 blocked, 0 restored");
    expect((await env.store.list())).toHaveLength(1);
    expect(await env.orch.fetchNow()).toBe("fetched: 0 events, 0 merged, 0 blocked, 0 restored");
  });

  it("reconcile runs the fetch without the intake", async () => {
    const env = setup({ settings: { mode: "local" }, issues: [issue(1, { body: tasks(1) })], stopped: true });
    await env.orch.start();
    await env.orch.reconcile();
    await env.orch.idle();
    expect((await env.store.list())).toHaveLength(1);
    expect(await env.store.pendingEvents()).toEqual([]);
  });

  it("fetchNow merges a ready item whose PR merged and records the merge", async () => {
    const env = setup({ settings: { mode: "local" }, issues: [] });
    const id = await walkToReady(env.store);
    env.tracker.factoryPullRequests.push(localPr({ state: "closed", merged: true }));
    await env.orch.start();

    expect(await env.orch.fetchNow()).toBe("fetched: 0 events, 1 merged, 0 blocked, 0 restored");
    expect((await env.store.get(id))!.state).toBe("merged");
    expect(env.orch.merges()).toEqual([{ itemId: id, prNumber: 99, result: "merged", autoMergeEnabled: true }]);
    expect(env.tracker.states.get(id)).toBe("merged");
  });

  it("fetchNow blocks a ready item whose PR was closed unmerged, with one comment", async () => {
    const env = setup({ settings: { mode: "local" }, issues: [] });
    const id = await walkToReady(env.store);
    env.tracker.factoryPullRequests.push(localPr({ state: "closed" }));
    await env.orch.start();

    expect(await env.orch.fetchNow()).toBe("fetched: 0 events, 0 merged, 1 blocked, 0 restored");
    expect((await env.store.get(id))!.state).toBe("blocked");
    expect(env.tracker.comments).toHaveLength(1);
    expect(env.tracker.comments[0]).toMatchObject({ repo: REPO, issueNumber: 7 });
    expect(env.tracker.states.get(id)).toBe("blocked");
  });

  it("fetchNow restores spec files, so a build continues after a restart", async () => {
    const env = setupBuild({
      settings: { mode: "local" },
      issues: [],
      script: () => okResult(codeFiles()),
      reviewer: passingReviewer,
      cleanRun: cleanPassWhenCodePresent,
      stopped: true,
    });
    await seedQueuedForBuild(env.store);
    // The earlier process opened the draft PR. The fake records it, as the real tracker finds it by branch.
    await env.tracker.openDraftPr({
      itemId: "sequeless/sequeless-home#7",
      targetRepo: TARGET,
      branch: "factory/sequeless-sequeless-home-7",
      title: "spec: task 1",
      body: "spec",
      files: goodFiles(),
    });
    env.tracker.factoryPullRequests.push(localPr({ ci: "pending", specFiles: goodFiles() }));
    await env.orch.start();

    expect(await env.orch.fetchNow()).toBe("fetched: 0 events, 0 merged, 0 blocked, 1 restored");

    env.flag.stopped = false;
    await env.orch.reconcile();
    await env.orch.idle();

    const item = (await env.store.get("sequeless/sequeless-home#7"))!;
    expect(item.state).toBe("ready");
    expect(env.agent.tasks).toHaveLength(1);
    expect(env.agent.tasks[0]!.prompt).toContain("# Spec demo");
    expect(env.tracker.readyUps).toEqual([99]);
  });
});

// ---------- S5: formal checks and the JML assume rule ----------

function goodFilesWithFormal(name = "demo"): FileChange[] {
  return [
    ...goodFiles(name),
    { path: `docs/specs/${name}/formal/Check.tla`, content: "---- MODULE Check ----" },
    { path: `docs/specs/${name}/formal/CheckBroken.tla`, content: "---- MODULE CheckBroken ----" },
  ];
}

const formalPass = async (file: FileChange): Promise<FormalRunResult> =>
  /Broken\.(tla|jml)$/.test(file.path) ? { kind: "error", exitCode: 1 } : { kind: "ok", exitCode: 0 };

/** First call: a spec with formal files. Later calls: the code files. */
function specWithFormalThenCode(): Script {
  let calls = 0;
  return () => {
    calls++;
    return calls === 1 ? okResult(goodFilesWithFormal()) : okResult(codeFiles());
  };
}

describe("S5: formal checks and the JML assume rule", () => {
  it("blocks a code commit that puts a JML assume in a Java file, before any push", async () => {
    const cleanRun = vi.fn(cleanPassWhenCodePresent);
    const env = setupBuild({
      script: specThenCode(() => okResult([{ path: "src/App.java", content: "/*@ assume x > 0; @*/\nclass App {}" }])),
      reviewer: passingReviewer,
      cleanRun,
    });
    await env.orch.start();
    await emit(env, opened(issue(1, { body: tasks(1) })));

    expect((await env.store.list())[0]!.state).toBe("blocked");
    expect(cleanRun).not.toHaveBeenCalled();
    expect(env.tracker.pushes).toEqual([]);
    expect(env.tracker.autoMerges).toEqual([]);
  });

  it("reaches ready when each formal file passes and each broken example fails", async () => {
    const formalRun = vi.fn(formalPass);
    const env = setupBuild({
      script: specWithFormalThenCode(),
      reviewer: passingReviewer,
      cleanRun: cleanPassWhenCodePresent,
      formalRun,
    });
    await env.orch.start();
    await emit(env, opened(issue(1, { body: tasks(1) })));

    expect((await env.store.list())[0]!.state).toBe("ready");
    expect(formalRun).toHaveBeenCalledTimes(2);
    expect(env.tracker.autoMerges).toHaveLength(1);
  });

  it("blocks when a formal file does not pass", async () => {
    const env = setupBuild({
      script: specWithFormalThenCode(),
      reviewer: passingReviewer,
      cleanRun: cleanPassWhenCodePresent,
      formalRun: async () => ({ kind: "error", exitCode: 1 }),
    });
    await env.orch.start();
    await emit(env, opened(issue(1, { body: tasks(1) })));

    expect((await env.store.list())[0]!.state).toBe("blocked");
    expect(env.tracker.autoMerges).toEqual([]);
  });

  it("blocks when a broken example does not fail", async () => {
    const env = setupBuild({
      script: specWithFormalThenCode(),
      reviewer: passingReviewer,
      cleanRun: cleanPassWhenCodePresent,
      formalRun: async () => ({ kind: "ok", exitCode: 0 }),
    });
    await env.orch.start();
    await emit(env, opened(issue(1, { body: tasks(1) })));

    expect((await env.store.list())[0]!.state).toBe("blocked");
    expect(env.tracker.autoMerges).toEqual([]);
  });

  it("blocks when a broken example times out instead of failing", async () => {
    const env = setupBuild({
      script: specWithFormalThenCode(),
      reviewer: passingReviewer,
      cleanRun: cleanPassWhenCodePresent,
      formalRun: async (file) =>
        /Broken\.(tla|jml)$/.test(file.path) ? { kind: "timeout", exitCode: null } : { kind: "ok", exitCode: 0 },
    });
    await env.orch.start();
    await emit(env, opened(issue(1, { body: tasks(1) })));

    expect((await env.store.list())[0]!.state).toBe("blocked");
    expect(env.tracker.autoMerges).toEqual([]);
  });

  it("does not run formal checks when formalRun is not given", async () => {
    const env = setupBuild({
      script: specWithFormalThenCode(),
      reviewer: passingReviewer,
      cleanRun: cleanPassWhenCodePresent,
    });
    await env.orch.start();
    await emit(env, opened(issue(1, { body: tasks(1) })));

    expect((await env.store.list())[0]!.state).toBe("ready");
  });
});
