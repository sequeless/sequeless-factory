import { describe, expect, it, vi } from "vitest";
import { createFakeTracker, createMemoryStore } from "../../src/doubles";
import { createFetch, decidePrAction } from "../../src/intake/fetch";
import type { IntakeRules } from "../../src/intake/rules";
import type { FactoryPullRequest, FileChange, Issue, WorkItem } from "../../src/ports";

const REPO = "sequeless/sequeless-home";
const TARGET = "sequeless/sequeless-prototype";
const OWNER = 1001;
const BOT = 3003;
const rules: IntakeRules = { intakeRepo: REPO, label: "factory", authorIds: [OWNER], botId: BOT };

function item(n: number, over: Partial<WorkItem> = {}): WorkItem {
  return {
    id: `${REPO}#${n}`,
    issueRepo: REPO,
    issueNumber: n,
    parentNumber: 1,
    title: `item ${n}`,
    body: "body",
    targetRepo: TARGET,
    state: "queued",
    attempts: 0,
    pinned: false,
    prNumber: null,
    ...over,
  };
}

function issue(number: number, over: Partial<Issue> = {}): Issue {
  return { repo: REPO, number, title: `t${number}`, body: "b", authorId: OWNER, labels: ["factory"], open: true, ...over };
}

const SPEC_FILES: FileChange[] = [{ path: "docs/specs/x/README.md", content: "# x" }];

function pr(over: Partial<FactoryPullRequest> = {}): FactoryPullRequest {
  return { number: 10, state: "open", merged: false, ci: "success", specFiles: SPEC_FILES, ...over };
}

/** Walks an item through the legal path to the given state, setting prNumber where given. */
async function place(store: ReturnType<typeof createMemoryStore>, n: number, state: WorkItem["state"], prNumber: number | null = 10) {
  await store.create(item(n));
  const id = `${REPO}#${n}`;
  const path: WorkItem["state"][] =
    state === "queued"
      ? []
      : state === "spec"
        ? ["spec"]
        : state === "queued_for_build"
          ? ["spec", "queued_for_build"]
          : state === "build"
            ? ["spec", "queued_for_build", "build"]
            : state === "gates"
              ? ["spec", "queued_for_build", "build", "gates"]
              : state === "ready"
                ? ["spec", "queued_for_build", "build", "gates", "ready"]
                : state === "merged"
                  ? ["spec", "queued_for_build", "build", "gates", "ready", "merged"]
                  : ["spec", "blocked"];
  for (const to of path) await store.transition(id, to, prNumber === null ? undefined : { prNumber });
  return (await store.get(id))!;
}

describe("decidePrAction", () => {
  it("gives merged for a merged PR and a ready item with that prNumber", () => {
    expect(decidePrAction(pr({ merged: true, state: "closed" }), item(1, { state: "ready", prNumber: 10 }))).toEqual({
      kind: "merged",
    });
  });

  it("gives merged even when the PR is still reported open", () => {
    expect(decidePrAction(pr({ merged: true }), item(1, { state: "ready", prNumber: 10 }))).toEqual({ kind: "merged" });
  });

  it("gives blocked for a closed, unmerged PR and a ready item", () => {
    expect(decidePrAction(pr({ state: "closed" }), item(1, { state: "ready", prNumber: 10 }))).toEqual({
      kind: "blocked",
    });
  });

  it("gives restoreSpec for each in-flight state, with the PR files", () => {
    for (const state of ["spec", "queued_for_build", "build", "gates"] as const) {
      expect(decidePrAction(pr(), item(1, { state, prNumber: 10 }))).toEqual({ kind: "restoreSpec", files: SPEC_FILES });
    }
  });

  it.each([
    ["no item", pr(), undefined],
    ["prNumber mismatch", pr(), item(1, { state: "ready", prNumber: 11 })],
    ["no prNumber", pr({ merged: true }), item(1, { state: "ready", prNumber: null })],
    ["merged but not ready", pr({ merged: true }), item(1, { state: "build", prNumber: 10 })],
    ["closed but not ready", pr({ state: "closed" }), item(1, { state: "build", prNumber: 10 })],
    ["open ready PR, CI failure", pr({ ci: "failure" }), item(1, { state: "ready", prNumber: 10 })],
    ["open ready PR, CI pending", pr({ ci: "pending" }), item(1, { state: "ready", prNumber: 10 })],
    ["in-flight without spec files", pr({ specFiles: [] }), item(1, { state: "build", prNumber: 10 })],
    ["queued item", pr(), item(1, { state: "queued", prNumber: 10 })],
    ["merged item", pr({ merged: true }), item(1, { state: "merged", prNumber: 10 })],
    ["blocked item", pr({ state: "closed" }), item(1, { state: "blocked", prNumber: 10 })],
  ] as const)("gives none: %s", (_name, p, it) => {
    expect(decidePrAction(p, it)).toEqual({ kind: "none" });
  });
});

describe("createFetch", () => {
  it("enqueues new issues and comments once, using the intake rules", async () => {
    const store = createMemoryStore();
    const tracker = createFakeTracker({
      issues: [issue(1), issue(2, { authorId: BOT, number: 2 })],
      comments: [{ id: 10, repo: REPO, issueNumber: 1, authorId: OWNER, body: "c" }],
    });
    const f = createFetch({ tracker, store, rules, targetRepo: TARGET });

    expect((await f.fetch()).eventsAdded).toBe(2);
    expect((await f.fetch()).eventsAdded).toBe(0);
    expect((await store.pendingEvents()).map((e) => e.key).sort()).toEqual([`comment:${REPO}#10`, `issue:${REPO}#1`]);
  });

  it("fires onMerged once for a ready item whose PR merged, and the report names it", async () => {
    const store = createMemoryStore();
    await place(store, 1, "ready", 10);
    const tracker = createFakeTracker();
    tracker.factoryPullRequests.push(pr({ number: 10, merged: true, state: "closed" }));
    const onMerged = vi.fn(async (id: string) => {
      await store.transition(id, "merged");
    });

    const f = createFetch({ tracker, store, rules, targetRepo: TARGET, onMerged });
    expect(await f.fetch()).toEqual({ eventsAdded: 0, merged: [`${REPO}#1`], blocked: [], restored: [] });
    expect(onMerged).toHaveBeenCalledTimes(1);
    expect((await store.get(`${REPO}#1`))?.state).toBe("merged");

    // A second fetch repeats no work: the item has left ready.
    expect(await f.fetch()).toEqual({ eventsAdded: 0, merged: [], blocked: [], restored: [] });
    expect(onMerged).toHaveBeenCalledTimes(1);
  });

  it("fires onBlocked for a ready item whose PR was closed unmerged", async () => {
    const store = createMemoryStore();
    await place(store, 1, "ready", 10);
    const tracker = createFakeTracker();
    tracker.factoryPullRequests.push(pr({ number: 10, state: "closed" }));
    const onBlocked = vi.fn(async (it: WorkItem) => {
      await store.transition(it.id, "blocked");
    });

    const f = createFetch({ tracker, store, rules, targetRepo: TARGET, onBlocked });
    expect(await f.fetch()).toEqual({ eventsAdded: 0, merged: [], blocked: [`${REPO}#1`], restored: [] });
    expect(onBlocked).toHaveBeenCalledTimes(1);
    expect(onBlocked.mock.calls[0]![0].state).toBe("ready");
    expect(await f.fetch()).toEqual({ eventsAdded: 0, merged: [], blocked: [], restored: [] });
    expect(onBlocked).toHaveBeenCalledTimes(1);
  });

  it("restores spec files for an in-flight item and ignores an open ready PR", async () => {
    const store = createMemoryStore();
    await place(store, 1, "build", 10);
    await place(store, 2, "ready", 11);
    const tracker = createFakeTracker();
    tracker.factoryPullRequests.push(pr({ number: 10, ci: "pending" }), pr({ number: 11, ci: "failure" }));
    const onSpecRestored = vi.fn();

    const f = createFetch({ tracker, store, rules, targetRepo: TARGET, onSpecRestored });
    expect(await f.fetch()).toEqual({ eventsAdded: 0, merged: [], blocked: [], restored: [`${REPO}#1`] });
    expect(onSpecRestored).toHaveBeenCalledWith(`${REPO}#1`, SPEC_FILES);
  });

  it("ignores PRs with no matching item and items with a different prNumber", async () => {
    const store = createMemoryStore();
    await place(store, 1, "ready", 99);
    const tracker = createFakeTracker();
    tracker.factoryPullRequests.push(pr({ number: 10, merged: true }));
    const onMerged = vi.fn();

    const f = createFetch({ tracker, store, rules, targetRepo: TARGET, onMerged });
    expect(await f.fetch()).toEqual({ eventsAdded: 0, merged: [], blocked: [], restored: [] });
    expect(onMerged).not.toHaveBeenCalled();
  });

  it("makes no state change itself when no callbacks are given", async () => {
    const store = createMemoryStore();
    await place(store, 1, "ready", 10);
    const tracker = createFakeTracker();
    tracker.factoryPullRequests.push(pr({ number: 10, merged: true }));

    const f = createFetch({ tracker, store, rules, targetRepo: TARGET });
    expect((await f.fetch()).merged).toEqual([`${REPO}#1`]);
    expect((await store.get(`${REPO}#1`))?.state).toBe("ready");
  });
});
