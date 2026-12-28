import { beforeEach, describe, expect, it } from "vitest";
import {
  createTracker,
  ProjectWriteRefused,
  TrackerError,
  type GitHubClient,
} from "../../src/tracker";
import type { QueueEntry } from "../../src/ports";

// ---------------------------------------------------------------------------
// A small fake of GitHub. No network. It knows only the routes in TRACK-1.md.
// ---------------------------------------------------------------------------

const HOME = "sequeless/sequeless-home";
const TARGET = "sequeless/sequeless-prototype";
const BOT = 99;
const OWNER = 1;
const OTHER = 5;

type RestReq = Parameters<GitHubClient["rest"]>[0];
type FakeIssue = {
  id: number;
  node_id: string;
  number: number;
  title: string;
  body: string | null;
  user: { id: number };
  labels: { name: string }[];
  state: "open" | "closed";
  pull_request?: object;
};
type FakePull = {
  number: number;
  head: string;
  body: RestReq["body"];
  html_url: string;
  repo?: string;
  state?: "open" | "closed";
  merged?: boolean;
  sha?: string;
};

function createFakeGitHub(opts: { missingPinnedField?: boolean } = {}) {
  const issues = new Map<string, FakeIssue>(); // `${repo}#${n}`
  const links = new Map<string, number[]>(); // parent key -> sub-issue numbers
  const comments: { repo: string; id: number; issueNumber: number; userId: number; body: string }[] = [];
  const refs = new Map<string, string>(); // `${repo}:${branch}` -> sha
  const trees: { path: string; content: string }[][] = [];
  const commits: { message: string; tree: number; parents: string[]; sha: string }[] = [];
  const pulls: FakePull[] = [];
  const checkRuns = new Map<string, { status: string; conclusion: string | null }[]>(); // head sha -> runs
  const prFiles = new Map<number, { filename: string; status: string; sha: string }[]>(); // PR number -> files
  const blobs = new Map<string, string>(); // blob sha -> raw text
  const restLog: RestReq[] = [];
  const gqlLog: { query: string; variables: Record<string, unknown> }[] = [];
  const project: { id: string; issue: string | null; pinned: string | null; state: string | null }[] = [];
  const state = { refuse: false, counter: 100, itemCounter: 0 };

  const nextNumber = () => ++state.counter;
  const key = (repo: string, n: number) => `${repo}#${n}`;

  function seedIssue(
    repo: string,
    number: number,
    p: Partial<FakeIssue> & { user?: { id: number } } = {},
  ): FakeIssue {
    const issue: FakeIssue = {
      id: 5000 + number,
      node_id: `NODE_${repo}#${number}`,
      number,
      title: `Issue ${number}`,
      body: "",
      user: { id: OWNER },
      labels: [],
      state: "open",
      ...p,
    };
    issues.set(key(repo, number), issue);
    state.counter = Math.max(state.counter, number);
    return issue;
  }

  function page<T>(all: T[], q: Record<string, string | number> | undefined): T[] {
    const per = Number(q?.per_page ?? 30);
    const pg = Number(q?.page ?? 1);
    return all.slice((pg - 1) * per, pg * per);
  }

  const pub = (i: FakeIssue) => structuredClone(i);

  async function rest(req: RestReq) {
    restLog.push(structuredClone(req));
    const [rawPath, inline] = req.path.split("?");
    const q: Record<string, string | number> = { ...Object.fromEntries(new URLSearchParams(inline ?? "")), ...req.query };
    const path = rawPath ?? "";
    const body = (req.body ?? {}) as Record<string, any>;
    let m: RegExpMatchArray | null;
    const ok = (status: number, data: unknown) => ({ status, data: structuredClone(data) });
    const notFound = () => ok(404, { message: "Not Found" });

    if ((m = path.match(/^\/repos\/([^/]+\/[^/]+)\/issues$/))) {
      const repo = m[1]!;
      if (req.method === "GET") {
        const want = String(q.state ?? "open");
        const all = [...issues.entries()]
          .filter(([k, i]) => k.startsWith(`${repo}#`) && (want === "all" || i.state === want))
          .map(([, i]) => pub(i));
        return ok(200, page(all, q));
      }
      if (req.method === "POST") {
        const n = nextNumber();
        const i = seedIssue(repo, n, {
          title: String(body.title),
          body: String(body.body ?? ""),
          user: { id: BOT },
          labels: ((body.labels ?? []) as string[]).map((name) => ({ name })),
        });
        return ok(201, i);
      }
    }
    if ((m = path.match(/^\/repos\/([^/]+\/[^/]+)\/issues\/comments$/)) && req.method === "GET") {
      const all = comments
        .filter((c) => c.repo === m![1])
        .map((c) => ({
          id: c.id,
          issue_url: `https://api.github.com/repos/${c.repo}/issues/${c.issueNumber}`,
          user: { id: c.userId },
          body: c.body,
        }));
      return ok(200, page(all, q));
    }
    if ((m = path.match(/^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/sub_issues$/))) {
      const pk = key(m[1]!, Number(m[2]));
      if (req.method === "GET") {
        const subs = (links.get(pk) ?? []).map((n) => pub(issues.get(key(m![1]!, n))!));
        return ok(200, page(subs, q));
      }
      if (req.method === "POST") {
        const found = [...issues.entries()].find(([, i]) => i.id === body.sub_issue_id);
        if (!found) return ok(404, { message: "Not Found" });
        links.set(pk, [...(links.get(pk) ?? []), found[1].number]);
        return ok(201, found[1]);
      }
    }
    if ((m = path.match(/^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/)) && req.method === "POST") {
      const id = nextNumber();
      comments.push({ repo: m[1]!, id, issueNumber: Number(m[2]), userId: BOT, body: String(body.body) });
      return ok(201, { id, body: body.body });
    }
    if ((m = path.match(/^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/)) && req.method === "GET") {
      const i = issues.get(key(m[1]!, Number(m[2])));
      return i ? ok(200, i) : notFound();
    }
    if ((m = path.match(/^\/repos\/([^/]+\/[^/]+)$/)) && req.method === "GET") {
      return ok(200, { default_branch: "main", full_name: m[1] });
    }
    if ((m = path.match(/^\/repos\/([^/]+\/[^/]+)\/git\/refs?\/heads\/(.+)$/)) && req.method === "GET") {
      const sha = refs.get(`${m[1]}:${m[2]}`);
      return sha ? ok(200, { ref: `refs/heads/${m[2]}`, object: { sha } }) : notFound();
    }
    if ((m = path.match(/^\/repos\/([^/]+\/[^/]+)\/git\/trees$/)) && req.method === "POST") {
      const entries = (body.tree as { path: string; content: string }[]).map((e) => ({
        path: e.path,
        content: e.content,
      }));
      trees.push(entries);
      return ok(201, { sha: `tree-${trees.length - 1}` });
    }
    if ((m = path.match(/^\/repos\/([^/]+\/[^/]+)\/git\/commits$/)) && req.method === "POST") {
      const sha = `commit-${commits.length + 1}`;
      commits.push({
        message: String(body.message),
        tree: Number(String(body.tree).replace("tree-", "")),
        parents: body.parents as string[],
        sha,
      });
      return ok(201, { sha });
    }
    if ((m = path.match(/^\/repos\/([^/]+\/[^/]+)\/git\/refs$/)) && req.method === "POST") {
      const ref = String(body.ref).replace("refs/heads/", "");
      if (refs.has(`${m[1]}:${ref}`)) return ok(422, { message: "Reference already exists" });
      refs.set(`${m[1]}:${ref}`, String(body.sha));
      return ok(201, { ref: body.ref });
    }
    if ((m = path.match(/^\/repos\/([^/]+\/[^/]+)\/pulls$/))) {
      if (req.method === "GET") {
        if (q.head !== undefined) {
          const head = String(q.head);
          const hit = pulls.filter((p) => p.head === head.replace(/^[^:]*:/, ""));
          return ok(200, hit.map((p) => ({ number: p.number, html_url: p.html_url, draft: true })));
        }
        const all = pulls
          .filter((p) => p.repo === m![1])
          .map((p) => ({
            number: p.number,
            html_url: p.html_url,
            draft: true,
            state: p.state ?? "open",
            merged: p.merged ?? false,
            head: { ref: p.head, sha: p.sha ?? `sha-${p.number}` },
          }));
        return ok(200, page(all, q));
      }
      if (req.method === "POST") {
        const number = nextNumber();
        const head = String(body.head).replace(/^[^:]*:/, "");
        const p: FakePull = {
          number,
          head,
          body,
          html_url: `https://github.com/${m[1]}/pull/${number}`,
          repo: m[1]!,
          state: "open",
          merged: false,
          sha: `sha-${number}`,
        };
        pulls.push(p);
        return ok(201, { number, html_url: p.html_url, draft: body.draft });
      }
    }
    if ((m = path.match(/^\/repos\/([^/]+\/[^/]+)\/commits\/([^/]+)\/check-runs$/)) && req.method === "GET") {
      const runs = checkRuns.get(decodeURIComponent(m[2]!)) ?? [];
      return ok(200, { total_count: runs.length, check_runs: runs });
    }
    if ((m = path.match(/^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/files$/)) && req.method === "GET") {
      return ok(200, page(prFiles.get(Number(m[2])) ?? [], q));
    }
    if ((m = path.match(/^\/repos\/([^/]+\/[^/]+)\/git\/blobs\/([^/]+)$/)) && req.method === "GET") {
      const text = blobs.get(decodeURIComponent(m[2]!));
      return text === undefined
        ? notFound()
        : ok(200, { content: Buffer.from(text, "utf8").toString("base64"), encoding: "base64" });
    }
    throw new Error(`fake GitHub: unhandled ${req.method} ${req.path}`);
  }

  async function graphql(query: string, variables: Record<string, unknown> = {}) {
    gqlLog.push({ query, variables: structuredClone(variables) });
    const input = (variables.input ?? {}) as Record<string, any>;
    const refused = { errors: [{ message: "Resource not accessible by personal access token" }] };
    const find = (id: string) => project.find((p) => p.id === id);
    if (query.includes("addProjectV2ItemById")) {
      if (state.refuse) return refused;
      const entry = [...issues.entries()].find(([, i]) => i.node_id === input.contentId);
      if (!entry) return { errors: [{ message: "Could not resolve to a node" }] };
      let item = project.find((p) => p.issue === entry[0]);
      if (!item) {
        item = { id: `PVTI_${++state.itemCounter}`, issue: entry[0], pinned: null, state: null };
        project.push(item);
      }
      return { data: { addProjectV2ItemById: { item: { id: item.id } } } };
    }
    if (query.includes("updateProjectV2ItemPosition")) {
      if (state.refuse) return refused;
      const item = find(String(input.itemId));
      if (!item) return { errors: [{ message: "item not found" }] };
      project.splice(project.indexOf(item), 1);
      const after = input.afterId ? find(String(input.afterId)) : undefined;
      project.splice(after ? project.indexOf(after) + 1 : 0, 0, item);
      return { data: { updateProjectV2ItemPosition: { items: { nodes: [] } } } };
    }
    if (query.includes("updateProjectV2ItemFieldValue") || query.includes("clearProjectV2ItemFieldValue")) {
      if (state.refuse) return refused;
      const item = find(String(input.itemId));
      if (!item) return { errors: [{ message: "item not found" }] };
      const text = query.includes("clearProjectV2ItemFieldValue") ? null : String(input.value?.text);
      if (input.fieldId === "F_PINNED") item.pinned = text;
      else if (input.fieldId === "F_STATE") item.state = text;
      else return { errors: [{ message: "unknown field" }] };
      return { data: {} };
    }
    if (query.includes("deleteProjectV2Item")) {
      if (state.refuse) return refused;
      const item = find(String(input.itemId));
      if (item) project.splice(project.indexOf(item), 1);
      return { data: { deleteProjectV2Item: { deletedItemId: input.itemId } } };
    }
    if (query.includes("projectV2")) {
      expect(variables.number).toBe(7);
      const fields = [
        { id: "F_TITLE", name: "Title" },
        ...(opts.missingPinnedField ? [] : [{ id: "F_PINNED", name: "Pinned" }]),
        { id: "F_STATE", name: "Factory state" },
      ];
      const nodes = project.map((p) => {
        const hit = p.issue ? /^(.+)#(\d+)$/.exec(p.issue) : null;
        return {
          id: p.id,
          content: hit ? { number: Number(hit[2]), repository: { nameWithOwner: hit[1] } } : {},
          pinned: p.pinned === null ? null : { text: p.pinned },
          state: p.state === null ? null : { text: p.state },
        };
      });
      return {
        data: {
          organization: {
            projectV2: {
              id: "PRJ",
              fields: { nodes: fields },
              items: { nodes, pageInfo: { hasNextPage: false, endCursor: null } },
            },
          },
        },
      };
    }
    throw new Error(`fake GitHub: unhandled GraphQL ${query.slice(0, 60)}`);
  }

  const client: GitHubClient = { rest, graphql };
  return {
    client,
    seedIssue,
    seedComment: (repo: string, issueNumber: number, userId: number, body: string) =>
      comments.push({ repo, id: nextNumber(), issueNumber, userId, body }),
    link: (parent: { repo: string; number: number }, n: number) => {
      const k = key(parent.repo, parent.number);
      links.set(k, [...(links.get(k) ?? []), n]);
    },
    seedRef: (repo: string, branch: string, sha: string) => refs.set(`${repo}:${branch}`, sha),
    seedProjectDraftItem: () => project.push({ id: "PVTI_draft", issue: null, pinned: null, state: null }),
    setRefuse: (v: boolean) => (state.refuse = v),
    // The owner moves an item in the Project UI, and sets or clears the pin.
    ownerMove: (issueKey: string, toIndex: number) => {
      const i = project.findIndex((p) => p.issue === issueKey);
      const [item] = project.splice(i, 1);
      project.splice(toIndex, 0, item!);
    },
    ownerPin: (issueKey: string, pinned: boolean) => {
      project.find((p) => p.issue === issueKey)!.pinned = pinned ? "pinned" : null;
    },
    projectOrder: () => project.map((p) => p.issue),
    projectItem: (issueKey: string) => project.find((p) => p.issue === issueKey),
    links: (parent: { repo: string; number: number }) => links.get(key(parent.repo, parent.number)) ?? [],
    issues,
    comments,
    refs,
    trees,
    commits,
    pulls,
    checkRuns,
    prFiles,
    blobs,
    restLog,
    gqlLog,
    restWrites: () => restLog.filter((r) => r.method !== "GET"),
    creates: () => restLog.filter((r) => r.method === "POST" && /\/issues$/.test(r.path.split("?")[0]!)),
  };
}

type Fake = ReturnType<typeof createFakeGitHub>;

function make(fake: Fake, client: GitHubClient = fake.client) {
  return createTracker({ client, org: "sequeless", projectNumber: 7, botId: BOT });
}

const PARENT = { repo: HOME, number: 1 };
const drafts = [
  { key: "task-1", title: "First", body: "Do first\n\nParent: sequeless/sequeless-home#1" },
  { key: "task-2", title: "Second", body: "Do second\n\nParent: sequeless/sequeless-home#1" },
];

let fake: Fake;
beforeEach(() => {
  fake = createFakeGitHub();
  fake.seedIssue(HOME, 1, { title: "Parent", user: { id: OWNER } });
});

// ---------------------------------------------------------------------------
// S1-A1: sub-issues, same event twice gives the same result
// ---------------------------------------------------------------------------
describe("createSubIssues", () => {
  it("creates public sub-issues in draft order, authored by the bot, linked to the parent", async () => {
    const tracker = make(fake);
    const out = await tracker.createSubIssues(PARENT, drafts);

    expect(out.map((i) => i.title)).toEqual(["First", "Second"]);
    expect(new Set(out.map((i) => i.number)).size).toBe(2);
    for (const i of out) {
      expect(i.repo).toBe(HOME);
      expect(i.authorId).toBe(BOT);
      expect(i.open).toBe(true);
      expect(i.body).not.toContain("factory:key");
    }
    expect(out[0]!.body).toContain("Do first");
    expect(fake.links(PARENT)).toEqual(out.map((i) => i.number));

    // The bot is the author, so the receiver ignores the events that these issues cause.
    const open = await tracker.listOpenIssues(HOME);
    const subs = open.filter((i) => out.some((o) => o.number === i.number));
    expect(subs.map((i) => i.authorId)).toEqual([BOT, BOT]);
  });

  it("gives the same issues and creates none when the same drafts come twice", async () => {
    const tracker = make(fake);
    const first = await tracker.createSubIssues(PARENT, drafts);
    const createsAfterFirst = fake.creates().length;
    const second = await tracker.createSubIssues(PARENT, drafts);

    expect(second).toEqual(first);
    expect(createsAfterFirst).toBe(2);
    expect(fake.creates()).toHaveLength(2);
    expect(fake.links(PARENT)).toHaveLength(2);
  });

  it("creates only the missing drafts when some exist", async () => {
    const tracker = make(fake);
    const [a] = await tracker.createSubIssues(PARENT, [drafts[0]!]);
    const out = await tracker.createSubIssues(PARENT, drafts);

    expect(out[0]!.number).toBe(a!.number);
    expect(out).toHaveLength(2);
    expect(fake.creates()).toHaveLength(2);
  });

  it("reuses an issue only when the bot made it", async () => {
    const decoy = fake.seedIssue(HOME, 50, {
      title: "Fake",
      body: "x\n\n<!-- factory:key=task-1 -->",
      user: { id: OTHER },
    });
    fake.link(PARENT, decoy.number);

    const out = await make(fake).createSubIssues(PARENT, [drafts[0]!]);

    expect(out[0]!.number).not.toBe(50);
    expect(out[0]!.authorId).toBe(BOT);
    expect(fake.creates()).toHaveLength(1);
  });

  it("does not reuse a sub-issue of another parent", async () => {
    fake.seedIssue(HOME, 2, { title: "Other parent" });
    const tracker = make(fake);
    const a = await tracker.createSubIssues(PARENT, [drafts[0]!]);
    const b = await tracker.createSubIssues({ repo: HOME, number: 2 }, [drafts[0]!]);

    expect(b[0]!.number).not.toBe(a[0]!.number);
    expect(fake.links({ repo: HOME, number: 2 })).toEqual([b[0]!.number]);
  });

  it("keeps order, pins and states out of public places", async () => {
    await make(fake).createSubIssues(PARENT, drafts);

    expect(fake.gqlLog).toHaveLength(0);
    const sent = JSON.stringify(fake.restWrites());
    expect(sent).not.toMatch(/Pinned|Factory state|position|queued/);
  });

  it("rejects with TrackerError when GitHub refuses the issue", async () => {
    const client: GitHubClient = {
      ...fake.client,
      rest: async (req) =>
        req.method === "POST"
          ? { status: 403, data: { message: "Resource not accessible" } }
          : fake.client.rest(req),
    };
    const err = await make(fake, client).createSubIssues(PARENT, drafts).catch((e) => e);

    expect(err).toBeInstanceOf(TrackerError);
    expect(err.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// S1-A3: the Project holds the order, the pins and the states
// ---------------------------------------------------------------------------
describe("Project order", () => {
  const A = `${HOME}#2`;
  const B = `${HOME}#3`;
  const C = `${HOME}#4`;
  const entries: QueueEntry[] = [
    { itemId: C, position: 0, pinned: true },
    { itemId: A, position: 1, pinned: false },
    { itemId: B, position: 2, pinned: false },
  ];

  beforeEach(() => {
    for (const n of [2, 3, 4]) fake.seedIssue(HOME, n);
  });

  it("writes the order and the pins in the Project, and reads them back", async () => {
    const tracker = make(fake);
    await tracker.writeQueue(entries);

    expect(fake.projectOrder()).toEqual([C, A, B]);
    expect(fake.projectItem(C)!.pinned).toBeTruthy();
    expect(fake.projectItem(A)!.pinned).toBeFalsy();
    expect(await tracker.readQueue()).toEqual(entries);
  });

  it("gives the same Project when the same order is written twice", async () => {
    const tracker = make(fake);
    await tracker.writeQueue(entries);
    await tracker.writeQueue(entries);

    expect(fake.projectOrder()).toEqual([C, A, B]);
    expect(await tracker.readQueue()).toEqual(entries);
  });

  it("shows a move and a pin by the owner when the order is read again", async () => {
    const tracker = make(fake);
    await tracker.writeQueue(entries);

    fake.ownerMove(B, 0); // B, C, A
    fake.ownerPin(B, true);
    fake.ownerPin(C, false); // the owner clears the pin of C

    expect(await tracker.readQueue()).toEqual([
      { itemId: B, position: 0, pinned: true },
      { itemId: C, position: 1, pinned: false },
      { itemId: A, position: 2, pinned: false },
    ]);
  });

  it("replaces all entries: an item that is not in the new order leaves the Project", async () => {
    const tracker = make(fake);
    await tracker.writeQueue(entries);
    await tracker.writeQueue([
      { itemId: B, position: 0, pinned: false },
      { itemId: C, position: 1, pinned: true },
    ]);

    expect(fake.projectOrder()).toEqual([B, C]);
    expect((await tracker.readQueue()).map((e) => e.itemId)).toEqual([B, C]);
  });

  it("writes an empty order", async () => {
    const tracker = make(fake);
    await tracker.writeQueue(entries);
    await tracker.writeQueue([]);

    expect(await tracker.readQueue()).toEqual([]);
  });

  it("skips Project rows that are not issues", async () => {
    const tracker = make(fake);
    await tracker.writeQueue(entries);
    fake.seedProjectDraftItem();

    expect((await tracker.readQueue()).map((e) => e.itemId)).toEqual([C, A, B]);
  });

  it("rejects a duplicate item or non-dense positions before any request", async () => {
    const tracker = make(fake);
    await expect(
      tracker.writeQueue([
        { itemId: A, position: 0, pinned: false },
        { itemId: A, position: 1, pinned: false },
      ]),
    ).rejects.toThrow();
    await expect(
      tracker.writeQueue([
        { itemId: A, position: 0, pinned: false },
        { itemId: B, position: 2, pinned: false },
      ]),
    ).rejects.toThrow();

    expect(fake.restLog).toHaveLength(0);
    expect(fake.gqlLog).toHaveLength(0);
  });

  it("writes the item state in the Factory state field", async () => {
    const tracker = make(fake);
    await tracker.writeQueue(entries);
    await tracker.setState(A, "spec");
    await tracker.setState(A, "queued_for_build");

    expect(fake.projectItem(A)!.state).toBe("queued_for_build");
    expect(fake.projectItem(B)!.state).toBeNull();
  });

  it("rejects setState for an item that is not in the Project", async () => {
    await expect(make(fake).setState(A, "spec")).rejects.toBeInstanceOf(TrackerError);
  });

  it("rejects with ProjectWriteRefused when GitHub refuses a Project write, and writes nothing public", async () => {
    const tracker = make(fake);
    fake.setRefuse(true);

    const err = await tracker.writeQueue(entries).catch((e) => e);

    expect(err).toBeInstanceOf(ProjectWriteRefused);
    expect(err).toBeInstanceOf(TrackerError);
    expect(fake.projectOrder()).toEqual([]);
    expect(fake.restWrites()).toHaveLength(0);
    expect(fake.comments).toHaveLength(0); // the caller comments, not the tracker
  });

  it("rejects setState with ProjectWriteRefused when the write is refused", async () => {
    const tracker = make(fake);
    await tracker.writeQueue(entries);
    fake.setRefuse(true);

    await expect(tracker.setState(A, "spec")).rejects.toBeInstanceOf(ProjectWriteRefused);
    expect(fake.projectItem(A)!.state).toBeNull();
  });

  it("can comment on the parent issue after a refused Project write", async () => {
    const tracker = make(fake);
    fake.setRefuse(true);
    await expect(tracker.writeQueue(entries)).rejects.toBeInstanceOf(ProjectWriteRefused);

    await tracker.comment(HOME, 1, "The Project write failed. The order stays in SQLite.");

    expect(fake.comments.map((c) => [c.repo, c.issueNumber])).toEqual([[HOME, 1]]);
  });

  it("rejects with TrackerError when the Project has no Pinned field", async () => {
    const f = createFakeGitHub({ missingPinnedField: true });
    for (const n of [1, 2, 3, 4]) f.seedIssue(HOME, n);

    await expect(make(f).writeQueue(entries)).rejects.toBeInstanceOf(TrackerError);
  });
});

// ---------------------------------------------------------------------------
// S1-A4: one draft PR with one spec commit
// ---------------------------------------------------------------------------
describe("openDraftPr", () => {
  const args = {
    itemId: `${HOME}#2`,
    targetRepo: TARGET,
    branch: "factory/spec-2",
    title: "spec: First",
    body: "Spec for First.",
    files: [
      { path: "docs/specs/first/README.md", content: "# First\n" },
      { path: "src/test/FirstTest.java", content: "class FirstTest {}\n" },
    ],
  };

  it("opens one draft PR on the default branch with one commit that holds the spec files", async () => {
    fake.seedRef(TARGET, "main", "base-sha");
    const pr = await make(fake).openDraftPr(args);

    expect(fake.commits).toHaveLength(1);
    expect(fake.commits[0]!.parents).toEqual(["base-sha"]);
    expect(fake.trees).toHaveLength(1);
    expect(fake.trees[0]).toEqual(args.files);
    expect(fake.refs.get(`${TARGET}:factory/spec-2`)).toBe(fake.commits[0]!.sha);

    expect(fake.pulls).toHaveLength(1);
    const sent = fake.pulls[0]!.body as Record<string, unknown>;
    expect(sent.draft).toBe(true);
    expect(sent.base).toBe("main");
    expect(String(sent.head)).toMatch(/(^|:)factory\/spec-2$/);
    expect(sent.title).toBe("spec: First");
    expect(sent.body).toBe("Spec for First.");
    expect(pr).toEqual({ number: fake.pulls[0]!.number, url: fake.pulls[0]!.html_url });
  });

  it("gives the same PR and creates nothing when the same item comes twice", async () => {
    fake.seedRef(TARGET, "main", "base-sha");
    const tracker = make(fake);
    const first = await tracker.openDraftPr(args);
    const second = await tracker.openDraftPr(args);

    expect(second).toEqual(first);
    expect(fake.commits).toHaveLength(1);
    expect(fake.pulls).toHaveLength(1);
    expect(fake.trees).toHaveLength(1);
  });

  it("opens only the PR when the branch exists from an earlier run", async () => {
    fake.seedRef(TARGET, "main", "base-sha");
    fake.seedRef(TARGET, "factory/spec-2", "old-sha");
    const pr = await make(fake).openDraftPr(args);

    expect(fake.commits).toHaveLength(0);
    expect(fake.trees).toHaveLength(0);
    expect(fake.pulls).toHaveLength(1);
    expect(pr.number).toBe(fake.pulls[0]!.number);
  });

  it("does not reuse the PR of another branch", async () => {
    fake.seedRef(TARGET, "main", "base-sha");
    const tracker = make(fake);
    const a = await tracker.openDraftPr(args);
    const b = await tracker.openDraftPr({ ...args, itemId: `${HOME}#3`, branch: "factory/spec-3" });

    expect(b.number).not.toBe(a.number);
    expect(fake.pulls).toHaveLength(2);
    expect(fake.commits).toHaveLength(2);
  });

  it("rejects with TrackerError when GitHub refuses the PR", async () => {
    fake.seedRef(TARGET, "main", "base-sha");
    const client: GitHubClient = {
      ...fake.client,
      rest: async (req) =>
        req.method === "POST" && /\/pulls$/.test(req.path)
          ? { status: 422, data: { message: "Validation Failed" } }
          : fake.client.rest(req),
    };

    await expect(make(fake, client).openDraftPr(args)).rejects.toBeInstanceOf(TrackerError);
  });
});

// ---------------------------------------------------------------------------
// listFactoryPullRequests (FETCH-1)
// ---------------------------------------------------------------------------
describe("listFactoryPullRequests", () => {
  function seedPr(over: Partial<FakePull> = {}): FakePull {
    const p: FakePull = {
      number: 201,
      head: "factory/spec-1",
      body: {},
      html_url: `https://github.com/${TARGET}/pull/201`,
      repo: TARGET,
      state: "open",
      merged: false,
      sha: "head-sha",
      ...over,
    };
    fake.pulls.push(p);
    return p;
  }

  it("lists only factory-branch PRs, with state, merged and CI from the check runs", async () => {
    seedPr({ number: 201, head: "factory/spec-1", sha: "sha-201" });
    seedPr({ number: 202, head: "feature/human", sha: "sha-202" });
    fake.checkRuns.set("sha-201", [
      { status: "completed", conclusion: "success" },
      { status: "completed", conclusion: "neutral" },
    ]);

    const out = await make(fake).listFactoryPullRequests(TARGET);

    expect(out).toEqual([
      { number: 201, state: "open", merged: false, ci: "success", specFiles: [] },
    ]);
  });

  it("reports a merged, closed PR", async () => {
    seedPr({ number: 201, state: "closed", merged: true });
    fake.checkRuns.set("head-sha", [{ status: "completed", conclusion: "success" }]);

    expect(await make(fake).listFactoryPullRequests(TARGET)).toEqual([
      { number: 201, state: "closed", merged: true, ci: "success", specFiles: [] },
    ]);
  });

  it.each([
    ["failure", [{ status: "completed", conclusion: "failure" }], "failure"],
    ["cancelled beats pending", [{ status: "in_progress", conclusion: null }, { status: "completed", conclusion: "cancelled" }], "failure"],
    ["pending", [{ status: "queued", conclusion: null }], "pending"],
    ["in progress", [{ status: "in_progress", conclusion: null }], "pending"],
    ["no runs", [], "unknown"],
    ["skipped only", [{ status: "completed", conclusion: "skipped" }], "success"],
  ] as const)("maps check runs to %s", async (_name, runs, ci) => {
    seedPr({ number: 201 });
    fake.checkRuns.set("head-sha", [...runs]);
    expect((await make(fake).listFactoryPullRequests(TARGET))[0]!.ci).toBe(ci);
  });

  it("reads spec files from blobs, skipping removed files and non-spec paths", async () => {
    seedPr({ number: 201 });
    fake.prFiles.set(201, [
      { filename: "docs/specs/x/README.md", status: "added", sha: "blob-readme" },
      { filename: "src/main/java/App.java", status: "added", sha: "blob-code" },
      { filename: "docs/specs/x/old.md", status: "removed", sha: "blob-old" },
      { filename: "docs/specs/y/README.md", status: "modified", sha: "blob-y" },
    ]);
    fake.blobs.set("blob-readme", "# x");
    fake.blobs.set("blob-y", "# y");

    expect((await make(fake).listFactoryPullRequests(TARGET))[0]!.specFiles).toEqual([
      { path: "docs/specs/x/README.md", content: "# x" },
      { path: "docs/specs/y/README.md", content: "# y" },
    ]);
  });

  it("throws TrackerError when a spec blob cannot be read", async () => {
    seedPr({ number: 201 });
    fake.prFiles.set(201, [{ filename: "docs/specs/x/README.md", status: "added", sha: "missing" }]);

    await expect(make(fake).listFactoryPullRequests(TARGET)).rejects.toBeInstanceOf(TrackerError);
  });

  it("lists no PRs for a repository with none", async () => {
    seedPr({ number: 201 });
    expect(await make(fake).listFactoryPullRequests("sequeless/other")).toEqual([]);
  });
});

describe("listOpenIssues, listComments and comment", () => {
  it("lists only open issues of the repository, in all pages, without pull requests", async () => {
    for (let n = 2; n <= 151; n++) fake.seedIssue(HOME, n, { labels: [{ name: "factory" }] });
    fake.seedIssue(HOME, 200, { pull_request: {} });
    fake.seedIssue(HOME, 201, { state: "closed" });
    fake.seedIssue("sequeless/other", 2);
    fake.seedIssue(HOME, 202, { body: null, user: { id: OTHER }, title: "No body" });

    const out = await make(fake).listOpenIssues(HOME);

    expect(out).toHaveLength(152); // #1, #2..#151 and #202
    expect(out.some((i) => i.number === 200 || i.number === 201)).toBe(false);
    expect(out.every((i) => i.repo === HOME && i.open)).toBe(true);
    const plain = out.find((i) => i.number === 202)!;
    expect(plain).toEqual({
      repo: HOME,
      number: 202,
      title: "No body",
      body: "",
      authorId: OTHER,
      labels: [],
      open: true,
    });
    expect(out.find((i) => i.number === 2)!.labels).toEqual(["factory"]);
  });

  it("lists the comments with author ID and issue number", async () => {
    fake.seedComment(HOME, 7, OWNER, "Go on");
    fake.seedComment(HOME, 8, OTHER, "Hi");
    fake.seedComment("sequeless/other", 9, OWNER, "Elsewhere");

    const out = await make(fake).listComments(HOME);

    expect(out.map((c) => [c.issueNumber, c.authorId, c.body, c.repo])).toEqual([
      [7, OWNER, "Go on", HOME],
      [8, OTHER, "Hi", HOME],
    ]);
  });

  it("posts a comment as plain text, unchanged, on the right issue", async () => {
    const text = "<script>alert(1)</script> **bold** <!-- x -->";
    await make(fake).comment(HOME, 7, text);

    expect(fake.comments).toEqual([
      expect.objectContaining({ repo: HOME, issueNumber: 7, body: text }),
    ]);
  });

  it("rejects with TrackerError and the status when a comment is refused", async () => {
    const client: GitHubClient = {
      ...fake.client,
      rest: async () => ({ status: 403, data: { message: "Forbidden" } }),
    };
    const err = await make(fake, client).comment(HOME, 7, "x").catch((e) => e);

    expect(err).toBeInstanceOf(TrackerError);
    expect(err.status).toBe(403);
  });
});
