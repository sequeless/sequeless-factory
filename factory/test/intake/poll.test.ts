import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeTracker, createMemoryStore } from "../../src/doubles";
import { createPoller } from "../../src/intake/poll";
import type { IntakeRules } from "../../src/intake/rules";
import type { Comment, Issue, Tracker } from "../../src/ports";

const REPO = "sequeless/sequeless-home";
const OWNER = 1001;
const OTHER = 2002;
const BOT = 3003;
const rules: IntakeRules = { intakeRepo: REPO, label: "factory", authorIds: [OWNER], botId: BOT };

function issue(number: number, over: Partial<Issue> = {}): Issue {
  return { repo: REPO, number, title: `t${number}`, body: "b", authorId: OWNER, labels: ["factory"], open: true, ...over };
}

function comment(id: number, issueNumber: number, authorId: number, over: Partial<Comment> = {}): Comment {
  return { id, repo: REPO, issueNumber, authorId, body: `c${id}`, ...over };
}

describe("poll: reconcile", () => {
  it("enqueues an open issue that SQLite has not seen", async () => {
    const store = createMemoryStore();
    const tracker = createFakeTracker({ issues: [issue(1)] });
    const poller = createPoller({ tracker, store, rules });

    expect(await poller.reconcile()).toBe(1);
    const pending = await store.pendingEvents();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      key: `issue:${REPO}#1`,
      kind: "issue_opened",
      repo: REPO,
      senderId: OWNER,
      issue: { number: 1, authorId: OWNER },
    });
  });

  it("processes an item once: a second run enqueues nothing, also after the worker acknowledged it", async () => {
    const store = createMemoryStore();
    const tracker = createFakeTracker({ issues: [issue(1), issue(2, { authorId: BOT, number: 2 })], comments: [comment(10, 2, OWNER)] });
    const poller = createPoller({ tracker, store, rules });

    expect(await poller.reconcile()).toBe(2);
    for (const e of await store.pendingEvents()) await store.ackEvent(e.key);

    expect(await poller.reconcile()).toBe(0);
    expect(await store.pendingEvents()).toEqual([]);
  });

  it("skips an event that the webhook already enqueued", async () => {
    const store = createMemoryStore();
    const tracker = createFakeTracker({ issues: [issue(1)] });
    await store.enqueueEvent({
      key: `issue:${REPO}#1`,
      kind: "issue_opened",
      repo: REPO,
      issue: issue(1),
      senderId: OWNER,
    });
    const poller = createPoller({ tracker, store, rules });

    expect(await poller.reconcile()).toBe(0);
    expect(await store.pendingEvents()).toHaveLength(1);
  });

  it("enqueues only the new item when some were seen", async () => {
    const store = createMemoryStore();
    const tracker = createFakeTracker({ issues: [issue(1), issue(2)] });
    const poller = createPoller({ tracker, store, rules });
    expect(await poller.reconcile()).toBe(2);
    const later = createFakeTracker({ issues: [issue(1), issue(2), issue(3)] });
    expect(await createPoller({ tracker: later, store, rules }).reconcile()).toBe(1);
    expect((await store.pendingEvents()).map((e) => e.issue.number)).toEqual([1, 2, 3]);
  });

  it("applies the intake rules to issues", async () => {
    const store = createMemoryStore();
    const tracker = createFakeTracker({
      issues: [
        issue(1, { authorId: OTHER }), // not on the list
        issue(2, { authorId: BOT }), // the bot
        issue(3, { labels: [] }), // no label
        issue(4, { labels: ["bug"] }),
        issue(5, { open: false }), // closed
        issue(6),
      ],
    });
    expect(await createPoller({ tracker, store, rules }).reconcile()).toBe(1);
    expect((await store.pendingEvents()).map((e) => e.issue.number)).toEqual([6]);
  });

  it("enqueues a comment from the owner on an open sub-issue", async () => {
    const store = createMemoryStore();
    const tracker = createFakeTracker({
      issues: [issue(8, { authorId: BOT })],
      comments: [comment(99, 8, OWNER)],
    });
    // The sub-issue itself is from the bot, so only the comment counts.
    expect(await createPoller({ tracker, store, rules }).reconcile()).toBe(1);
    const [e] = await store.pendingEvents();
    expect(e).toMatchObject({
      key: `comment:${REPO}#99`,
      kind: "issue_comment",
      senderId: OWNER,
      comment: { id: 99, issueNumber: 8, authorId: OWNER, body: "c99" },
      issue: { number: 8 },
    });
  });

  it("drops comments from other accounts and from the bot", async () => {
    const store = createMemoryStore();
    const tracker = createFakeTracker({
      issues: [issue(8, { authorId: BOT })],
      comments: [comment(1, 8, OTHER), comment(2, 8, BOT), comment(3, 8, OWNER)],
    });
    expect(await createPoller({ tracker, store, rules }).reconcile()).toBe(1);
    expect((await store.pendingEvents()).map((e) => e.comment?.id)).toEqual([3]);
  });

  it("skips a comment on an issue that is not open, or without the label", async () => {
    const store = createMemoryStore();
    const tracker = createFakeTracker({
      issues: [issue(8, { authorId: BOT, open: false }), issue(9, { authorId: BOT, labels: [] })],
      comments: [comment(1, 8, OWNER), comment(2, 9, OWNER), comment(3, 404, OWNER)],
    });
    expect(await createPoller({ tracker, store, rules }).reconcile()).toBe(0);
  });

  it("reads only the intake repository", async () => {
    const store = createMemoryStore();
    const other = "sequeless/other";
    const tracker = createFakeTracker({
      issues: [issue(1, { repo: other }), issue(2)],
      comments: [comment(5, 1, OWNER, { repo: other })],
    });
    expect(await createPoller({ tracker, store, rules }).reconcile()).toBe(1);
    expect((await store.pendingEvents()).map((e) => e.repo)).toEqual([REPO]);
  });

  it("does not mark a dropped item as seen, so a later label makes it count", async () => {
    const store = createMemoryStore();
    let current: Issue[] = [issue(1, { labels: [] })];
    const tracker = {
      listOpenIssues: async () => current.map((i) => ({ ...i })),
      listComments: async () => [],
    } as unknown as Tracker;
    const poller = createPoller({ tracker, store, rules });

    expect(await poller.reconcile()).toBe(0);
    current = [issue(1, { labels: ["factory"] })];
    expect(await poller.reconcile()).toBe(1);
  });

  it("only reads from GitHub: no other Tracker method is called", async () => {
    const store = createMemoryStore();
    const calls: string[] = [];
    const tracker = new Proxy({} as Tracker, {
      get: (_t, name: string) => {
        calls.push(name);
        if (name === "listOpenIssues") return async () => [issue(1)];
        if (name === "listComments") return async () => [];
        throw new Error(`poll must not call ${name}`);
      },
    });
    await createPoller({ tracker, store, rules }).reconcile();
    expect(new Set(calls)).toEqual(new Set(["listOpenIssues", "listComments"]));
  });

  it("rejects when GitHub fails, and enqueues nothing", async () => {
    const store = createMemoryStore();
    const tracker = {
      listOpenIssues: async () => {
        throw new Error("rate limit");
      },
      listComments: async () => [],
    } as unknown as Tracker;
    await expect(createPoller({ tracker, store, rules }).reconcile()).rejects.toThrow("rate limit");
    expect(await store.pendingEvents()).toEqual([]);
  });
});

describe("poll: schedule", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function counting() {
    const state = { calls: 0, fail: false };
    const tracker = {
      listOpenIssues: async () => {
        state.calls++;
        if (state.fail) throw new Error("boom");
        return [];
      },
      listComments: async () => [],
    } as unknown as Tracker;
    return { state, tracker };
  }

  it("defaults to one hour", () => {
    const { tracker } = counting();
    expect(createPoller({ tracker, store: createMemoryStore(), rules }).intervalMs).toBe(3_600_000);
  });

  it("runs once each hour after start, and not before", async () => {
    const { state, tracker } = counting();
    const poller = createPoller({ tracker, store: createMemoryStore(), rules });
    poller.start();
    await vi.advanceTimersByTimeAsync(59 * 60_000);
    expect(state.calls).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.calls).toBe(1);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(state.calls).toBe(2);
    poller.stop();
  });

  it("stops when stop is called", async () => {
    const { state, tracker } = counting();
    const poller = createPoller({ tracker, store: createMemoryStore(), rules });
    poller.start();
    poller.stop();
    await vi.advanceTimersByTimeAsync(3 * 3_600_000);
    expect(state.calls).toBe(0);
  });

  it("survives an error: the next hour still runs", async () => {
    const { state, tracker } = counting();
    const poller = createPoller({ tracker, store: createMemoryStore(), rules });
    state.fail = true;
    poller.start();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(state.calls).toBe(1);
    state.fail = false;
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(state.calls).toBe(2);
    poller.stop();
  });
});
