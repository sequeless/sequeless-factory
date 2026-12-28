import type { ItemState } from "../core/states";
import type { CiResult, Comment, FactoryPullRequest, FileChange, Issue, QueueEntry, Tracker } from "../ports";
import type { GitHubClient, RestRequest } from "./client";
import { ProjectWriteRefused, TrackerError } from "./errors";

export interface TrackerOptions {
  client: GitHubClient;
  /** The organization that owns the Project. */
  org: string;
  projectNumber: number;
  /** The bot account. Only sub-issues that it made are reused. */
  botId: number;
  /**
   * The target repository of the factory's PRs. markReady and enableAutoMerge need it, because the port
   * gives only a PR number. Optional for the read and spec paths; those calls refuse without it.
   */
  targetRepo?: string;
}

const PER_PAGE = 100;
const KEY_PATTERN = /^[A-Za-z0-9._-]+$/;
const ITEM_PATTERN = /^([\w.-]+\/[\w.-]+)#([1-9]\d*)$/;
const PIN_TEXT = "pinned";
/** The head branch of every factory PR starts with this prefix. */
const FACTORY_BRANCH = "factory/";
const SPEC_DIR = "docs/specs/";
/** Check-run conclusions that make a PR's CI a failure. */
const FAILING_CONCLUSIONS = new Set(["failure", "cancelled", "timed_out", "action_required"]);
/** The marker that createSubIssues appends to each body. It is removed from the returned body. */
const markerFor = (key: string): string => `<!-- factory:key=${key} -->`;
const TRAILING_MARKER = /\n\n<!-- factory:key=[A-Za-z0-9._-]+ -->\s*$/;

const READ_PROJECT = `query($org: String!, $number: Int!, $after: String) {
  organization(login: $org) {
    projectV2(number: $number) {
      id
      fields(first: 100) { nodes { id name } }
      items(first: 100, after: $after) {
        nodes {
          id
          content { ... on Issue { number repository { nameWithOwner } } }
          pinned: fieldValueByName(name: "Pinned") { ... on ProjectV2ItemFieldTextValue { text } }
          state: fieldValueByName(name: "Factory state") { ... on ProjectV2ItemFieldTextValue { text } }
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;
const ADD_ITEM = `mutation($input: AddProjectV2ItemByIdInput!) {
  addProjectV2ItemById(input: $input) { item { id } }
}`;
const MOVE_ITEM = `mutation($input: UpdateProjectV2ItemPositionInput!) {
  updateProjectV2ItemPosition(input: $input) { items { totalCount } }
}`;
const SET_FIELD = `mutation($input: UpdateProjectV2ItemFieldValueInput!) {
  updateProjectV2ItemFieldValue(input: $input) { projectV2Item { id } }
}`;
const CLEAR_FIELD = `mutation($input: ClearProjectV2ItemFieldValueInput!) {
  clearProjectV2ItemFieldValue(input: $input) { projectV2Item { id } }
}`;
const DELETE_ITEM = `mutation($input: DeleteProjectV2ItemInput!) {
  deleteProjectV2Item(input: $input) { deletedItemId }
}`;
// The merge method is the repository default. The factory picks none.
const ENABLE_AUTO_MERGE = `mutation($input: EnablePullRequestAutoMergeInput!) {
  enablePullRequestAutoMerge(input: $input) { pullRequest { number } }
}`;

// Shapes of the GitHub payloads that the adapter reads. Checked by status, not by schema.
interface GhIssue {
  id: number;
  number: number;
  title?: string | null;
  body?: string | null;
  user: { id: number };
  labels: ({ name?: string } | string)[];
  state: string;
  pull_request?: unknown;
}
interface GhComment {
  id: number;
  issue_url: string;
  user: { id: number };
  body?: string | null;
}
interface GhPull {
  number: number;
  html_url: string;
  node_id: string;
}
interface GhProjectNode {
  id: string;
  content: { number?: number; repository?: { nameWithOwner: string } } | null;
  pinned: { text: string } | null;
}
interface GhProject {
  id: string;
  fields: { nodes: { id: string; name: string }[] };
  items: {
    nodes: GhProjectNode[];
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
  };
}
interface GhProjectData {
  organization: { projectV2: GhProject | null } | null;
}
/** A row of the pull list. The list gives `merged_at`; `merged` is accepted too. Either one means merged. */
interface GhPullRow {
  number: number;
  state: string;
  merged?: boolean;
  merged_at?: string | null;
  head: { ref: string; sha: string };
}
interface GhCheckRuns {
  check_runs: { status: string; conclusion: string | null }[];
}
interface GhPullFile {
  filename: string;
  status: string;
  sha: string;
}
interface GhBlob {
  content: string;
  encoding: string;
}

interface ProjectItem {
  /** The Project item ID, which GitHub uses for every write. */
  pvtiId: string;
  /** `${repo}#${number}` for an issue; undefined for any other Project row. */
  key: string | undefined;
  pinned: boolean;
}
interface ProjectView {
  projectId: string;
  pinnedField: string;
  stateField: string;
  items: ProjectItem[];
}

/** A queue entry after the add step: its Project item ID, and its pin now and in the order. */
interface PlacedItem {
  itemId: string;
  id: string;
  now: boolean;
  want: boolean;
}

function parseItemId(itemId: string): { repo: string; number: number } {
  const m = ITEM_PATTERN.exec(itemId);
  if (m === null) throw new RangeError(`invalid item id: ${itemId}`);
  return { repo: m[1]!, number: Number(m[2]) };
}

/** Sorts a copy by position. Rejects a duplicate itemId or non-dense positions. No request is made. */
function checkEntries(entries: readonly QueueEntry[]): QueueEntry[] {
  const sorted = entries.map((e) => ({ ...e })).sort((a, b) => a.position - b.position);
  const seen = new Set<string>();
  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i]!;
    parseItemId(e.itemId);
    if (seen.has(e.itemId)) throw new RangeError(`duplicate queue item: ${e.itemId}`);
    seen.add(e.itemId);
    if (e.position !== i) {
      throw new RangeError(`queue positions must be dense: expected ${i} for ${e.itemId}, got ${e.position}`);
    }
  }
  return sorted;
}

function toIssue(repo: string, i: GhIssue): Issue {
  return {
    repo,
    number: i.number,
    title: i.title ?? "",
    body: i.body ?? "",
    authorId: i.user.id,
    labels: i.labels.map((l) => (typeof l === "string" ? l : (l.name ?? ""))),
    open: i.state === "open",
  };
}

function issueNumberOf(url: string): number {
  const n = Number(url.slice(url.lastIndexOf("/") + 1));
  if (!Number.isSafeInteger(n) || n < 1) throw new TrackerError(`unexpected issue_url: ${url}`);
  return n;
}

function fieldId(fields: { id: string; name: string }[], name: string): string {
  const f = fields.find((x) => x.name === name);
  if (f === undefined) throw new TrackerError(`the Project has no field "${name}"`);
  return f.id;
}

function toProjectItem(node: GhProjectNode): ProjectItem {
  const c = node.content;
  const key =
    c?.number !== undefined && c.repository !== undefined
      ? `${c.repository.nameWithOwner}#${c.number}`
      : undefined;
  // A pin is a non-empty Pinned text. Whitespace shows nothing in the Project, so it is not a pin.
  return { pvtiId: node.id, key, pinned: (node.pinned?.text ?? "").trim() !== "" };
}

function firstMessage(errors: { message: string }[] | undefined): string {
  return errors?.[0]?.message ?? "no message";
}

/** The rows of a list response. Any other shape is a TrackerError. */
function asList<T>(data: unknown, what: string): T[] {
  if (!Array.isArray(data)) throw new TrackerError(`${what} did not return a list`);
  return data as T[];
}

/** The CI result of a head commit. A failure wins over a run still going. */
function ciOf(runs: GhCheckRuns["check_runs"]): CiResult {
  if (runs.some((r) => r.conclusion !== null && FAILING_CONCLUSIONS.has(r.conclusion))) return "failure";
  if (runs.some((r) => r.status === "queued" || r.status === "in_progress")) return "pending";
  if (runs.length === 0) return "unknown";
  return "success";
}

export function createTracker(o: TrackerOptions): Tracker {
  const { client, org, projectNumber, botId, targetRepo } = o;

  // ---- REST -------------------------------------------------------------

  /** A network failure becomes a TrackerError. The error carries no request headers. */
  async function send(req: RestRequest): Promise<{ status: number; data: unknown }> {
    try {
      return await client.rest(req);
    } catch (cause) {
      throw new TrackerError(`GitHub request failed: ${req.method} ${req.path}`, undefined, { cause });
    }
  }

  /** Returns the data of a 2xx response. Any other status is a TrackerError with that status. */
  async function call(req: RestRequest): Promise<unknown> {
    const res = await send(req);
    if (res.status < 200 || res.status > 299) {
      throw new TrackerError(`GitHub answered ${res.status} to ${req.method} ${req.path}`, res.status);
    }
    return res.data;
  }

  /** Reads pages of 100 until a short page. The rows are raw; the caller filters them. */
  async function pages<T>(path: string, query: Record<string, string> = {}): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; ; page++) {
      const data = await call({ method: "GET", path, query: { ...query, per_page: PER_PAGE, page } });
      if (!Array.isArray(data)) throw new TrackerError(`GET ${path} did not return a list`);
      const rows = data as T[];
      out.push(...rows);
      if (rows.length < PER_PAGE) return out;
    }
  }

  /** The head SHA of a branch, or undefined when the branch does not exist. */
  async function branchSha(repo: string, branch: string): Promise<string | undefined> {
    const path = `/repos/${repo}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`;
    const res = await send({ method: "GET", path });
    if (res.status === 404) return undefined;
    if (res.status < 200 || res.status > 299) {
      throw new TrackerError(`GitHub answered ${res.status} to GET ${path}`, res.status);
    }
    return (res.data as { object: { sha: string } }).object.sha;
  }

  /** The REST path of a branch ref, for a PATCH. Each segment of the branch name is encoded. */
  function branchRefPath(repo: string, branch: string): string {
    return `/repos/${repo}/git/refs/heads/${branch.split("/").map(encodeURIComponent).join("/")}`;
  }

  function requireTargetRepo(prNumber: number): string {
    if (targetRepo === undefined) {
      throw new TrackerError(`the tracker has no targetRepo, so it cannot change PR #${prNumber}`);
    }
    return targetRepo;
  }

  async function defaultBranch(repo: string): Promise<string> {
    const info = (await call({ method: "GET", path: `/repos/${repo}` })) as { default_branch: string };
    return info.default_branch;
  }

  /** The text of a blob. GitHub sends the content in base64. */
  async function readBlob(repo: string, sha: string): Promise<string> {
    const blob = (await call({ method: "GET", path: `/repos/${repo}/git/blobs/${sha}` })) as GhBlob;
    if (blob.encoding !== "base64") throw new TrackerError(`blob ${sha} of ${repo} is not base64`);
    return Buffer.from(blob.content, "base64").toString("utf8");
  }

  // ---- GraphQL ----------------------------------------------------------

  async function graphql(query: string, variables: Record<string, unknown>) {
    try {
      return await client.graphql(query, variables);
    } catch (cause) {
      throw new TrackerError("GitHub GraphQL request failed", undefined, { cause });
    }
  }

  /** A read. A GraphQL error here is not a refusal of a write. */
  async function readGql(query: string, variables: Record<string, unknown>): Promise<unknown> {
    const res = await graphql(query, variables);
    if (res.errors !== undefined && res.errors.length > 0) {
      throw new TrackerError(`GitHub GraphQL read failed: ${firstMessage(res.errors)}`);
    }
    if (res.data === undefined) throw new TrackerError("GitHub GraphQL returned no data");
    return res.data;
  }

  /** A Project write. A GraphQL error is a refusal. Nothing is retried here. */
  async function writeGql(query: string, input: Record<string, unknown>): Promise<unknown> {
    const res = await graphql(query, { input });
    if (res.errors !== undefined && res.errors.length > 0) {
      throw new ProjectWriteRefused(`GitHub refused a Project write: ${firstMessage(res.errors)}`);
    }
    if (res.data === undefined) throw new TrackerError("GitHub returned no data for a Project write");
    return res.data;
  }

  /** Reads every page of the Project. Fails if a required field is missing. */
  async function readProject(): Promise<ProjectView> {
    const items: ProjectItem[] = [];
    let after: string | null = null;
    let head: Omit<ProjectView, "items"> | undefined;
    for (;;) {
      const data = (await readGql(READ_PROJECT, { org, number: projectNumber, after })) as GhProjectData;
      const proj = data.organization?.projectV2;
      if (!proj) throw new TrackerError(`Project ${projectNumber} of ${org} was not found`);
      head ??= {
        projectId: proj.id,
        pinnedField: fieldId(proj.fields.nodes, "Pinned"),
        stateField: fieldId(proj.fields.nodes, "Factory state"),
      };
      for (const node of proj.items.nodes) items.push(toProjectItem(node));
      const { hasNextPage, endCursor } = proj.items.pageInfo;
      if (!hasNextPage) return { ...head, items };
      if (endCursor === null) throw new TrackerError("the Project page has no cursor");
      after = endCursor;
    }
  }

  /** Adds an issue to the Project and returns its Project item ID. */
  async function addToProject(projectId: string, itemId: string): Promise<string> {
    const { repo, number } = parseItemId(itemId);
    const issue = (await call({ method: "GET", path: `/repos/${repo}/issues/${number}` })) as {
      node_id: string;
    };
    const data = (await writeGql(ADD_ITEM, { projectId, contentId: issue.node_id })) as {
      addProjectV2ItemById: { item: { id: string } };
    };
    return data.addProjectV2ItemById.item.id;
  }

  /** Writes each pin that differs from the Project. */
  async function writePins(view: ProjectView, placed: readonly PlacedItem[]): Promise<void> {
    for (const p of placed) {
      if (p.want === p.now) continue;
      if (p.want) {
        await writeGql(SET_FIELD, {
          projectId: view.projectId,
          itemId: p.id,
          fieldId: view.pinnedField,
          value: { text: PIN_TEXT },
        });
      } else {
        await writeGql(CLEAR_FIELD, { projectId: view.projectId, itemId: p.id, fieldId: view.pinnedField });
      }
    }
  }

  /** Deletes the issues that are not in the order. Other Project rows are left alone. */
  async function deleteUnwanted(view: ProjectView, sorted: readonly QueueEntry[]): Promise<void> {
    const wanted = new Set(sorted.map((e) => e.itemId));
    for (const item of view.items) {
      if (item.key !== undefined && !wanted.has(item.key)) {
        await writeGql(DELETE_ITEM, { projectId: view.projectId, itemId: item.pvtiId });
      }
    }
  }

  // ---- The port ---------------------------------------------------------

  const tracker: Tracker = {
    async listOpenIssues(repo) {
      const rows = await pages<GhIssue>(`/repos/${repo}/issues`, { state: "open" });
      return rows.filter((r) => !r.pull_request).map((r) => toIssue(repo, r));
    },

    async listComments(repo) {
      const rows = await pages<GhComment>(`/repos/${repo}/issues/comments`);
      return rows.map(
        (c): Comment => ({
          id: c.id,
          repo,
          issueNumber: issueNumberOf(c.issue_url),
          authorId: c.user.id,
          body: c.body ?? "",
        }),
      );
    },

    // One page of 100 PRs, newest first, and one page of 100 check runs and files per PR.
    async listFactoryPullRequests(repo) {
      const rows = asList<GhPullRow>(
        await call({ method: "GET", path: `/repos/${repo}/pulls`, query: { state: "all", per_page: PER_PAGE } }),
        `GET pulls for ${repo}`,
      );
      const out: FactoryPullRequest[] = [];
      for (const row of rows) {
        if (!row.head.ref.startsWith(FACTORY_BRANCH)) continue;

        const runs = (await call({
          method: "GET",
          path: `/repos/${repo}/commits/${row.head.sha}/check-runs`,
          query: { per_page: PER_PAGE },
        })) as GhCheckRuns;
        const files = asList<GhPullFile>(
          await call({ method: "GET", path: `/repos/${repo}/pulls/${row.number}/files`, query: { per_page: PER_PAGE } }),
          `GET files of PR #${row.number}`,
        );
        const specFiles: FileChange[] = [];
        for (const f of files) {
          if (f.status === "removed" || !f.filename.startsWith(SPEC_DIR)) continue;
          specFiles.push({ path: f.filename, content: await readBlob(repo, f.sha) });
        }

        out.push({
          number: row.number,
          state: row.state === "closed" ? "closed" : "open",
          merged: row.merged === true || typeof row.merged_at === "string",
          ci: ciOf(runs.check_runs),
          specFiles,
        });
      }
      return out;
    },

    async createSubIssues(parent, drafts) {
      for (const d of drafts) {
        if (!KEY_PATTERN.test(d.key)) throw new RangeError(`invalid draft key: ${d.key}`);
      }
      const linkPath = `/repos/${parent.repo}/issues/${parent.number}/sub_issues`;
      const known = await pages<GhIssue>(linkPath);
      const out: Issue[] = [];

      for (const d of drafts) {
        const marker = markerFor(d.key);
        let issue = known.find((i) => i.user.id === botId && (i.body ?? "").includes(marker));
        if (issue === undefined) {
          issue = (await call({
            method: "POST",
            path: `/repos/${parent.repo}/issues`,
            body: { title: d.title, body: `${d.body}\n\n${marker}` },
          })) as GhIssue;
          await call({ method: "POST", path: linkPath, body: { sub_issue_id: issue.id } });
          // A later draft with the same key in this call finds this issue, not a second one.
          known.push(issue);
        }
        out.push({ ...toIssue(parent.repo, issue), body: (issue.body ?? "").replace(TRAILING_MARKER, "") });
      }
      return out;
    },

    async readQueue() {
      const view = await readProject();
      const out: QueueEntry[] = [];
      for (const item of view.items) {
        if (item.key !== undefined) out.push({ itemId: item.key, position: out.length, pinned: item.pinned });
      }
      return out;
    },

    async writeQueue(entries) {
      const sorted = checkEntries(entries);
      const view = await readProject();

      // Project item IDs and current pins of the issues that are already in the Project.
      const known = new Map<string, { id: string; pinned: boolean }>();
      for (const item of view.items) {
        if (item.key !== undefined) known.set(item.key, { id: item.pvtiId, pinned: item.pinned });
      }

      // 1. Add the missing items.
      const placed: PlacedItem[] = [];
      for (const e of sorted) {
        let cur = known.get(e.itemId);
        if (cur === undefined) {
          cur = { id: await addToProject(view.projectId, e.itemId), pinned: false };
          known.set(e.itemId, cur);
        }
        placed.push({ itemId: e.itemId, id: cur.id, now: cur.pinned, want: e.pinned });
      }

      // 2. Move each item after its predecessor. The first item goes to the top.
      let prev: string | undefined;
      for (const p of placed) {
        const input: Record<string, unknown> = { projectId: view.projectId, itemId: p.id };
        if (prev !== undefined) input.afterId = prev;
        await writeGql(MOVE_ITEM, input);
        prev = p.id;
      }

      // 3. Write the pins that change.
      await writePins(view, placed);

      // 4. Delete the issues that are not in the order.
      await deleteUnwanted(view, sorted);
    },

    async setState(itemId, state: ItemState) {
      const view = await readProject();
      const item = view.items.find((i) => i.key === itemId);
      if (item === undefined) throw new TrackerError(`item ${itemId} is not in the Project`);
      await writeGql(SET_FIELD, {
        projectId: view.projectId,
        itemId: item.pvtiId,
        fieldId: view.stateField,
        value: { text: state },
      });
    },

    async openDraftPr(a: {
      itemId: string;
      targetRepo: string;
      branch: string;
      title: string;
      body: string;
      files: FileChange[];
    }) {
      const repo = a.targetRepo;
      const owner = repo.split("/")[0] ?? repo;

      // Same branch, same PR: an earlier run already opened it.
      const prs = await call({
        method: "GET",
        path: `/repos/${repo}/pulls`,
        query: { head: `${owner}:${a.branch}`, state: "all" },
      });
      if (!Array.isArray(prs)) throw new TrackerError(`GET pulls for ${repo} did not return a list`);
      const hit = (prs as GhPull[])[0];
      if (hit !== undefined) return { number: hit.number, url: hit.html_url };

      const base = await defaultBranch(repo);
      // The branch is made only when it is missing, so a retry adds no commit.
      if ((await branchSha(repo, a.branch)) === undefined) {
        const baseSha = await branchSha(repo, base);
        if (baseSha === undefined) throw new TrackerError(`default branch ${base} of ${repo} was not found`);
        // base_tree keeps the other files. Without it the commit would delete them.
        const tree = (await call({
          method: "POST",
          path: `/repos/${repo}/git/trees`,
          body: {
            base_tree: baseSha,
            tree: a.files.map((f) => ({ path: f.path, mode: "100644", type: "blob", content: f.content })),
          },
        })) as { sha: string };
        const commit = (await call({
          method: "POST",
          path: `/repos/${repo}/git/commits`,
          body: { message: a.title, tree: tree.sha, parents: [baseSha] },
        })) as { sha: string };
        await call({
          method: "POST",
          path: `/repos/${repo}/git/refs`,
          body: { ref: `refs/heads/${a.branch}`, sha: commit.sha },
        });
      }

      const pr = (await call({
        method: "POST",
        path: `/repos/${repo}/pulls`,
        body: { title: a.title, body: a.body, head: a.branch, base, draft: true },
      })) as GhPull;
      return { number: pr.number, url: pr.html_url };
    },

    async comment(repo, issueNumber, body) {
      await call({ method: "POST", path: `/repos/${repo}/issues/${issueNumber}/comments`, body: { body } });
    },

    async pushFilesToPr(a) {
      const repo = a.targetRepo;
      // The branch must exist: the spec run opened the draft PR on it.
      const head = await branchSha(repo, a.branch);
      if (head === undefined) throw new TrackerError(`branch ${a.branch} of ${repo} was not found`);

      // base_tree keeps the files of the spec commit. Without it the commit would delete them.
      const tree = (await call({
        method: "POST",
        path: `/repos/${repo}/git/trees`,
        body: {
          base_tree: head,
          tree: a.files.map((f) => ({ path: f.path, mode: "100644", type: "blob", content: f.content })),
        },
      })) as { sha: string };
      const commit = (await call({
        method: "POST",
        path: `/repos/${repo}/git/commits`,
        body: { message: a.message, tree: tree.sha, parents: [head] },
      })) as { sha: string };
      await call({ method: "PATCH", path: branchRefPath(repo, a.branch), body: { sha: commit.sha } });
    },

    async markReady(prNumber) {
      const repo = requireTargetRepo(prNumber);
      await call({ method: "PATCH", path: `/repos/${repo}/pulls/${prNumber}`, body: { draft: false } });
    },

    async enableAutoMerge(prNumber) {
      const repo = requireTargetRepo(prNumber);
      // auto-merge takes the PR's node ID, not its number.
      const pr = (await call({ method: "GET", path: `/repos/${repo}/pulls/${prNumber}` })) as GhPull;
      const res = await graphql(ENABLE_AUTO_MERGE, { input: { pullRequestId: pr.node_id } });
      if (res.errors !== undefined && res.errors.length > 0) {
        throw new TrackerError(`GitHub refused auto-merge for PR #${prNumber}: ${firstMessage(res.errors)}`);
      }
    },
  };

  return tracker;
}
