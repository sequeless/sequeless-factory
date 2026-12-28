import { describe, expect, it } from "vitest";
import {
  canTransition,
  IllegalTransitionError,
  ITEM_STATES,
  S1_TRANSITIONS,
  SLOT_STATES,
  usesSlot,
  type ItemState,
} from "../../src/core/states";
import {
  createFakeAgent,
  createFakeEgress,
  createFakeIntake,
  createFakePage,
  createFakeTracker,
  createMemoryStore,
} from "../../src/doubles";
import type { Issue, IntakeEvent, QueueEntry, WorkItem } from "../../src/ports";

function item(n: number, over: Partial<WorkItem> = {}): WorkItem {
  return {
    id: `sequeless/sequeless-home#${n}`,
    issueRepo: "sequeless/sequeless-home",
    issueNumber: n,
    parentNumber: 1,
    title: `item ${n}`,
    body: "body",
    targetRepo: "sequeless/sequeless-prototype",
    state: "queued",
    attempts: 0,
    pinned: false,
    prNumber: null,
    ...over,
  };
}
const q = (...ids: number[]): QueueEntry[] =>
  ids.map((n, i) => ({ itemId: `sequeless/sequeless-home#${n}`, position: i, pinned: false }));

function issue(n: number, over: Partial<Issue> = {}): Issue {
  return { repo: "sequeless/sequeless-home", number: n, title: `t${n}`, body: "", authorId: 42, labels: ["factory"], open: true, ...over };
}

describe("states", () => {
  it("lists the nine states and the two slot states", () => {
    expect([...ITEM_STATES].sort()).toEqual(
      ["awaiting_signature", "blocked", "build", "gates", "merged", "queued", "queued_for_build", "ready", "spec"],
    );
    expect([...SLOT_STATES].sort()).toEqual(["build", "spec"]);
    for (const s of ITEM_STATES) expect(usesSlot(s)).toBe(s === "spec" || s === "build");
  });

  it("allows exactly the five S1 transitions", () => {
    const allowed = new Set(S1_TRANSITIONS.map(([a, b]) => `${a}>${b}`));
    expect([...allowed].sort()).toEqual(
      ["blocked>queued", "queued>spec", "spec>blocked", "spec>queued", "spec>queued_for_build"],
    );
    for (const a of ITEM_STATES) for (const b of ITEM_STATES) expect(canTransition(a, b)).toBe(allowed.has(`${a}>${b}`));
  });
});

describe("Store double", () => {
  it("creates an item once and never overwrites", async () => {
    const s = createMemoryStore();
    expect(await s.create(item(1))).toBe(true);
    expect(await s.create(item(1, { title: "changed" }))).toBe(false);
    expect((await s.get(item(1).id))?.title).toBe("item 1");
  });

  it("refuses to create an item that is not queued with 0 attempts", async () => {
    const s = createMemoryStore();
    await expect(s.create(item(1, { state: "spec" }))).rejects.toThrow();
    await expect(s.create(item(2, { attempts: 1 }))).rejects.toThrow();
    expect(await s.list()).toEqual([]);
  });

  it("returns copies, so callers cannot change stored data", async () => {
    const s = createMemoryStore();
    await s.create(item(1));
    const a = await s.get(item(1).id);
    a!.state = "merged";
    expect((await s.get(item(1).id))?.state).toBe("queued");
    (await s.list())[0]!.title = "x";
    expect((await s.list())[0]!.title).toBe("item 1");
  });

  it("applies each legal S1 transition", async () => {
    for (const [from, to] of S1_TRANSITIONS) {
      const s = createMemoryStore();
      await s.create(item(1));
      // walk to `from` through legal edges
      const path: Record<string, ItemState[]> = { queued: [], spec: ["spec"], blocked: ["spec", "blocked"] };
      for (const step of path[from]!) await s.transition(item(1).id, step);
      const out = await s.transition(item(1).id, to);
      expect(out.state).toBe(to);
      expect((await s.get(item(1).id))?.state).toBe(to);
    }
  });

  it("rejects an illegal transition and changes nothing", async () => {
    const s = createMemoryStore();
    await s.create(item(1));
    for (const to of ["merged", "blocked", "build", "ready", "queued_for_build", "queued"] as ItemState[]) {
      await expect(s.transition(item(1).id, to, { attempts: 5 })).rejects.toBeInstanceOf(IllegalTransitionError);
    }
    expect(await s.get(item(1).id)).toEqual(item(1));
    await s.transition(item(1).id, "spec");
    await expect(s.transition(item(1).id, "build")).rejects.toBeInstanceOf(IllegalTransitionError);
    await s.transition(item(1).id, "queued_for_build");
    await expect(s.transition(item(1).id, "queued")).rejects.toBeInstanceOf(IllegalTransitionError);
  });

  it("throws for an unknown id", async () => {
    await expect(createMemoryStore().transition("nope", "spec")).rejects.toThrow();
  });

  it("applies the patch on a legal transition", async () => {
    const s = createMemoryStore();
    await s.create(item(1));
    await s.transition(item(1).id, "spec");
    const out = await s.transition(item(1).id, "queued_for_build", { prNumber: 9 });
    expect(out.prNumber).toBe(9);
    expect(out.attempts).toBe(0);
    await s.create(item(2));
    await s.transition(item(2).id, "spec");
    expect((await s.transition(item(2).id, "queued", { attempts: 1 })).attempts).toBe(1);
  });

  it("resets attempts to 0 on blocked>queued, whatever the patch says", async () => {
    const s = createMemoryStore();
    await s.create(item(1));
    await s.transition(item(1).id, "spec");
    await s.transition(item(1).id, "blocked", { attempts: 1 });
    expect((await s.get(item(1).id))?.attempts).toBe(1);
    expect((await s.transition(item(1).id, "queued", { attempts: 3 })).attempts).toBe(0);
  });

  it("counts the items that use a slot", async () => {
    const s = createMemoryStore();
    for (const n of [1, 2, 3]) await s.create(item(n));
    expect(await s.slotsInUse()).toBe(0);
    await s.transition(item(1).id, "spec");
    await s.transition(item(2).id, "spec");
    await s.transition(item(2).id, "queued_for_build");
    expect(await s.slotsInUse()).toBe(1);
  });

  it("returns the top queued item by queue order and skips other states", async () => {
    const s = createMemoryStore();
    for (const n of [1, 2, 3]) await s.create(item(n));
    expect(await s.topQueued()).toBeUndefined(); // no queue saved yet
    await s.saveQueue(q(3, 1, 2));
    expect((await s.topQueued())?.issueNumber).toBe(3);
    await s.transition(item(3).id, "spec");
    expect((await s.topQueued())?.issueNumber).toBe(1);
    await s.saveQueue(q(2, 1));
    expect((await s.topQueued())?.issueNumber).toBe(2);
    await s.transition(item(2).id, "spec");
    await s.transition(item(1).id, "spec");
    expect(await s.topQueued()).toBeUndefined();
  });

  it("saves and loads the queue sorted by position, as copies", async () => {
    const s = createMemoryStore();
    await s.saveQueue([
      { itemId: "b", position: 1, pinned: true },
      { itemId: "a", position: 0, pinned: false },
    ]);
    const got = await s.loadQueue();
    expect(got.map((e) => e.itemId)).toEqual(["a", "b"]);
    got[0]!.itemId = "z";
    expect((await s.loadQueue())[0]!.itemId).toBe("a");
  });

  it("marks an event key as seen only the first time", async () => {
    const s = createMemoryStore();
    expect(await s.markSeen("k1")).toBe(true);
    expect(await s.markSeen("k1")).toBe(false);
    expect(await s.markSeen("k2")).toBe(true);
  });
});

describe("Tracker double", () => {
  const parent = { repo: "sequeless/sequeless-home", number: 1 };
  const drafts = [
    { key: "a", title: "A", body: "ba" },
    { key: "b", title: "B", body: "bb" },
  ];

  it("lists open issues only, and the seeded comments", async () => {
    const t = createFakeTracker({
      issues: [issue(1), issue(2, { open: false })],
      comments: [{ id: 1, repo: "sequeless/sequeless-home", issueNumber: 1, authorId: 42, body: "hi" }],
    });
    expect((await t.listOpenIssues("sequeless/sequeless-home")).map((i) => i.number)).toEqual([1]);
    expect(await t.listOpenIssues("other/repo")).toEqual([]);
    expect(await t.listComments("sequeless/sequeless-home")).toHaveLength(1);
  });

  it("creates sub-issues idempotently per parent and key", async () => {
    const t = createFakeTracker();
    const first = await t.createSubIssues(parent, drafts);
    const second = await t.createSubIssues(parent, drafts);
    expect(first).toHaveLength(2);
    expect(second.map((i) => i.number)).toEqual(first.map((i) => i.number));
    expect(t.subIssues).toHaveLength(2);
    expect(first.map((i) => i.title)).toEqual(["A", "B"]);
    const other = await t.createSubIssues({ repo: parent.repo, number: 2 }, [drafts[0]!]);
    expect(t.subIssues).toHaveLength(3);
    expect(first.map((i) => i.number)).not.toContain(other[0]!.number);
  });

  it("stores the queue in position order and replaces it on write", async () => {
    const t = createFakeTracker();
    await t.writeQueue(q(2, 1));
    expect((await t.readQueue()).map((e) => e.itemId)).toEqual(q(2, 1).map((e) => e.itemId));
    await t.writeQueue(q(1));
    expect(await t.readQueue()).toHaveLength(1);
  });

  it("rejects a queue with duplicate items or non-dense positions", async () => {
    const t = createFakeTracker();
    await expect(t.writeQueue([...q(1), ...q(1)])).rejects.toThrow();
    await expect(
      t.writeQueue([{ itemId: "a", position: 0, pinned: false }, { itemId: "b", position: 2, pinned: false }]),
    ).rejects.toThrow();
    await expect(
      t.writeQueue([{ itemId: "a", position: 0, pinned: false }, { itemId: "b", position: 0, pinned: false }]),
    ).rejects.toThrow();
    expect(await t.readQueue()).toEqual([]);
  });

  it("records item states", async () => {
    const t = createFakeTracker();
    await t.setState("x", "spec");
    expect(t.states.get("x")).toBe("spec");
  });

  it("opens one draft PR for each item, even when called twice", async () => {
    const t = createFakeTracker();
    const args = {
      itemId: "x",
      targetRepo: "sequeless/sequeless-prototype",
      branch: "spec/x",
      title: "spec",
      body: "b",
      files: [{ path: "docs/specs/x/README.md", content: "# x" }],
    };
    const a = await t.openDraftPr(args);
    const b = await t.openDraftPr(args);
    expect(b).toEqual(a);
    expect(t.prs).toHaveLength(1);
    const c = await t.openDraftPr({ ...args, itemId: "y" });
    expect(c.number).not.toBe(a.number);
  });

  it("records comments", async () => {
    const t = createFakeTracker();
    await t.comment("sequeless/sequeless-home", 5, "blocked");
    expect(t.comments).toEqual([{ repo: "sequeless/sequeless-home", issueNumber: 5, body: "blocked" }]);
  });

  it("returns copies of the settable factoryPullRequests list", async () => {
    const t = createFakeTracker();
    expect(await t.listFactoryPullRequests("sequeless/sequeless-prototype")).toEqual([]);
    t.factoryPullRequests.push({
      number: 10,
      state: "closed",
      merged: true,
      ci: "success",
      specFiles: [{ path: "docs/specs/x/README.md", content: "# x" }],
    });
    const out = await t.listFactoryPullRequests("sequeless/sequeless-prototype");
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ number: 10, merged: true, ci: "success" });
    out[0]!.specFiles[0]!.content = "changed";
    expect((await t.listFactoryPullRequests("sequeless/sequeless-prototype"))[0]!.specFiles[0]!.content).toBe("# x");
  });
});

describe("Agent double", () => {
  const task = { itemId: "x", prompt: "write spec", model: "qwen-agent:latest", timeoutMin: 60 };

  it("returns ok by default and records the task", async () => {
    const a = createFakeAgent();
    const r = await a.run(task);
    expect(r.outcome).toBe("ok");
    expect(a.tasks).toEqual([task]);
  });

  it("returns what the script returns", async () => {
    const a = createFakeAgent(() => ({ outcome: "timeout", files: [], log: "slow" }));
    expect((await a.run(task)).outcome).toBe("timeout");
    const b = createFakeAgent(async () => ({ outcome: "ok", files: [{ path: "p", content: "c" }], log: "" }));
    expect((await b.run(task)).files).toEqual([{ path: "p", content: "c" }]);
  });

  it("resolves an in-flight run with killed after killAll", async () => {
    const a = createFakeAgent(() => new Promise(() => {}));
    const p = a.run(task);
    await a.killAll();
    expect((await p).outcome).toBe("killed");
  });

  it("carries no credential in the task", async () => {
    const a = createFakeAgent();
    await a.run(task);
    expect(Object.keys(a.tasks[0]!).sort()).toEqual(["itemId", "model", "prompt", "timeoutMin"]);
  });
});

describe("Intake double", () => {
  const ev: IntakeEvent = { key: "e1", kind: "issue_opened", repo: "sequeless/sequeless-home", issue: issue(1), senderId: 42 };

  it("delivers emitted events to the handler and awaits it", async () => {
    const i = createFakeIntake();
    const seen: string[] = [];
    await i.start(async (e) => {
      await Promise.resolve();
      seen.push(e.key);
    });
    await i.emit(ev);
    expect(seen).toEqual(["e1"]);
  });

  it("throws on emit before start and after stop", async () => {
    const i = createFakeIntake();
    await expect(i.emit(ev)).rejects.toThrow();
    await i.start(async () => {});
    await i.stop();
    await expect(i.emit(ev)).rejects.toThrow();
  });
});

describe("Egress double", () => {
  const allowed = [
    { method: "POST", path: "/api/chat" },
    { method: "GET", path: "/api/tags" },
  ];

  it("forwards an allowed method and path, ignoring the query, with headers unchanged", async () => {
    const e = createFakeEgress(allowed);
    const headers = { "content-type": "application/json" };
    expect(await e.handle({ method: "POST", path: "/api/chat?stream=true", headers })).toEqual({ status: 200 });
    expect(e.forwarded).toEqual([{ method: "POST", path: "/api/chat?stream=true", headers }]);
    expect(Object.keys(e.forwarded[0]!.headers)).toEqual(["content-type"]); // no key added
  });

  it("refuses other paths, other methods and traversal", async () => {
    const e = createFakeEgress(allowed);
    for (const r of [
      { method: "GET", path: "/api/chat" },
      { method: "POST", path: "/api/pull" },
      { method: "POST", path: "/api/chat/extra" },
      { method: "POST", path: "/api/../admin" },
      { method: "POST", path: "/" },
    ]) {
      expect(await e.handle({ ...r, headers: {} })).toEqual({ status: 403 });
    }
    expect(e.forwarded).toEqual([]);
  });
});

describe("Page double", () => {
  const owner = "owner";
  const evil = item(1, { title: "<script>alert(1)</script>" });
  const mk = () => createFakePage({ ownerLogin: owner, items: async () => [evil, item(2)] });

  it("serves the owner the queue as plain text, without escaping or HTML", async () => {
    const r = await mk().handle({ method: "GET", path: "/", login: owner });
    expect(r.status).toBe(200);
    expect(r.contentType).toMatch(/^text\/plain/);
    expect(r.body).toContain("<script>alert(1)</script>");
    expect(r.body).toContain("item 2");
  });

  it("gives no content without the identity login or with another login", async () => {
    const p = mk();
    for (const login of [undefined, "", "intruder", "OWNER"]) {
      const r = await p.handle({ method: "GET", path: "/", login: login as string | undefined });
      expect(r.status).toBe(403);
      expect(r.body).toBe("");
    }
    expect((await p.handle({ method: "POST", path: "/stop", login: "intruder" })).status).toBe(403);
    expect(p.isStopped()).toBe(false);
  });

  it("stops only on a POST /stop from the owner", async () => {
    const p = mk();
    await p.handle({ method: "GET", path: "/stop", login: owner });
    expect(p.isStopped()).toBe(false);
    expect((await p.handle({ method: "POST", path: "/stop", login: owner })).status).toBe(200);
    expect(p.isStopped()).toBe(true);
  });

  it("returns 404 to the owner for an unknown path", async () => {
    expect((await mk().handle({ method: "GET", path: "/nope", login: owner })).status).toBe(404);
  });
});
