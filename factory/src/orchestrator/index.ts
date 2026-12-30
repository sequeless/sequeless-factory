// The orchestrator joins the ports and makes each S1 and S3 transition. State lives in the Store (SQLite).
//
// Every pass (an event, a run end, a reconcile, the start) runs under one lock, so two passes never
// interleave. A run is not awaited under the lock: its end takes the lock later.
import { rejectsJmlAssume } from "../code/jml";
import { checkCodeCommit } from "../code/rules";
import type { CleanRunResult } from "../container/clean";
import type { LiveSettings } from "../core/settings";
import { usesSlot, type ItemState } from "../core/states";
import { brokenExampleFails, brokenExampleFilesOf, formalFilesOf, type FormalRunResult } from "../formal";
import { createFetch } from "../intake/fetch";
import { createPoller } from "../intake/poll";
import { commentHasEffect, evaluate, rulesFromSettings, type IntakeRules } from "../intake/rules";
import { detectOwnerMoves } from "../order/pins";
import { orderQueue, type OrderItem, type Pin } from "../order/queue";
import { splitIssue } from "../order/split";
import { readyUp, recordMerged, recordRevert, shouldEnableAutoMerge, type MergeRecord } from "../merge";
import type {
  Agent,
  AgentTask,
  FileChange,
  Intake,
  IntakeEvent,
  Page,
  QueueEntry,
  Reviewer,
  RunResult,
  Store,
  Tracker,
  WorkItem,
} from "../ports";
import { buildPrompt, specBranch, specPrBody, specPrompt, validateSpecFiles } from "./spec";

export { validateSpecFiles } from "./spec";

const HOUR_MS = 3_600_000;
const MS_PER_MIN = 60_000;

export interface OrchestratorDeps {
  settings: LiveSettings;
  store: Store;
  tracker: Tracker;
  agent: Agent;
  intake: Intake;
  /** Only the stop state. The STOP file decides it. */
  page: Pick<Page, "isStopped">;
  /** The S1 gate for a spec. Anything but `true` blocks the item. */
  ciAccepted(item: WorkItem, files: FileChange[]): Promise<boolean>;
  /**
   * Reviews each code commit. Default: every review passes, as ORCH-3 specifies. That default is for tests
   * and the library; the live entry point arms the build half only with a real reviewer (main.ts).
   */
  reviewer?: Reviewer;
  /** The clean container for one set of staged files (CONT-1). The build half is armed only when this is given. */
  cleanRun?: (files: FileChange[]) => Promise<CleanRunResult>;
  /**
   * One formal check (S5): a formal file of the spec, or a broken example (FORMAL-1). The formal checks run only when
   * this is given, as with cleanRun. main.ts does not give it yet: the formal-check image does not exist.
   */
  formalRun?: (file: FileChange) => Promise<FormalRunResult>;
  /** Default: one hour. */
  reconcileIntervalMs?: number;
  /** Called for each failure that the orchestrator does not rethrow. Default: console.error. */
  onError?: (err: unknown) => void;
}

export interface Orchestrator {
  /**
   * Recovers, processes the durable queue, starts the intake and the hourly timer, then schedules. In local mode
   * it starts neither the intake nor the timer.
   */
  start(): Promise<void>;
  /** Stops the intake and the hourly timer only. The intake is stopped only when start() started it. */
  stop(): Promise<void>;
  /**
   * Compares GitHub with SQLite once, then processes the queue and schedules. Does not wait for runs. In local mode
   * the comparison is the fetch (FETCH-1).
   */
  reconcile(): Promise<void>;
  /** Local mode only: the fetch under the lock. Returns one line with its counts. Throws in gcp mode. */
  fetchNow(): Promise<string>;
  /** Resolves when no event is pending (except failed ones), no run is in flight, and nothing can start. */
  idle(): Promise<void>;
  /** The items in queue order, with `pinned` from the queue entries. */
  items(): Promise<WorkItem[]>;
  /** A ready item was merged: `ready -> merged`, and the merge is recorded. */
  handleMerged(itemId: string): Promise<void>;
  /** A merge was reverted: the revert is recorded with auto-merge off. The state does not change. */
  handleReverted(itemId: string): Promise<void>;
  /** The merge records, in the order they were made. */
  merges(): MergeRecord[];
}

/** A run takes an item in `spec` (a spec run) or in `build` (a build run). */
type RunPhase = "spec" | "build";

type FailReason = "timeout" | "error" | "invalid" | "code" | "lost-spec" | "tests" | "formal" | "review";

const FAIL_TEXT: Record<FailReason, string> = {
  timeout: "the run timed out",
  error: "the run failed",
  invalid: "the spec did not pass the factory check",
  code: "the code commit did not pass the factory check",
  "lost-spec":
    "the spec files of this item are not known to this process, so the tests cannot be checked. Comment on this issue to queue it again",
  tests: "the tests did not fail before the code commit and pass after it in the clean container",
  formal: "the formal checks did not pass",
  review: "the reviewer sent the code commit back a second time",
};

const CI_TEXT = "the spec was not accepted";
const GATES_TEXT = "the PR could not be marked ready, or auto-merge could not be turned on";
const CLOSED_TEXT = "the draft PR was closed without a merge";
const ORDER_REFUSED_TEXT =
  "Factory: the queue could not be written to the Project. The order is kept in the factory and is written again at the next comparison.";

export function createOrchestrator(deps: OrchestratorDeps): Orchestrator {
  const { settings, store, tracker, agent, intake, page, ciAccepted } = deps;
  const report: (err: unknown) => void =
    deps.onError ?? ((err) => console.error("orchestrator:", err instanceof Error ? err.message : err));
  const interval = deps.reconcileIntervalMs ?? HOUR_MS;
  const rules: IntakeRules = rulesFromSettings(settings);
  const poller = createPoller({ tracker, store, rules, intervalMs: interval, onError: report });
  const cleanRun = deps.cleanRun;
  const formalRun = deps.formalRun;
  const reviewer: Reviewer = deps.reviewer ?? { review: async () => ({ verdict: "pass", notes: "" }) };
  /** Local mode: no receiver and no hourly comparison. GitHub is read by the fetch, when the owner asks. */
  const local = settings.mode === "local";

  /** Events that failed since the last reconcile or start. They are tried again then, not sooner. */
  const failed = new Set<string>();
  /** Each run, from its start to the end of its finish pass. */
  const inflight = new Set<Promise<void>>();
  /** Set when a run came back unreachable. Only an event, a reconcile or a start clears it. */
  let hold = false;
  let started = false;
  /** Set when start() started the intake. stop() stops the intake only then. */
  let intakeStarted = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  /** The ids in the order that the bot last wrote to the Project. Unset until the first successful write. */
  let published: readonly string[] | undefined;
  /** The files of each item's spec run, from this process. Lost on restart. A build needs them for its checks. */
  const specFilesOf = new Map<string, FileChange[]>();
  /** Send-backs that the reviewer has made for each item, from this process. The limit is one. */
  const sendBacks = new Map<string, number>();
  /** The merges and reverts, in the order they were made. From this process. */
  const mergeRecords: MergeRecord[] = [];
  /**
   * The local fetch (FETCH-1). Its callbacks run inside the pass that calls them, under the lock, so they call the
   * inner functions and never `serial`.
   */
  const localFetch = createFetch({
    tracker,
    store,
    rules,
    targetRepo: settings.targetRepo,
    onMerged: finishMerged,
    onBlocked: finishBlocked,
    onSpecRestored: (itemId, files) => {
      specFilesOf.set(itemId, files);
    },
  });

  let chain: Promise<void> = Promise.resolve();
  /** Runs `task` after every pass before it. A failure is returned to the caller, not to the chain. */
  function serial(task: () => Promise<void>): Promise<void> {
    const run = chain.then(task);
    chain = run.then(noop, noop);
    return run;
  }

  async function setStateSafe(id: string, state: ItemState): Promise<void> {
    try {
      await tracker.setState(id, state);
    } catch (err) {
      report(err);
    }
  }

  async function commentSafe(repo: string, issueNumber: number, body: string): Promise<void> {
    try {
      await tracker.comment(repo, issueNumber, body);
    } catch (err) {
      report(err);
    }
  }

  // ---------- events ----------

  async function onEvent(e: IntakeEvent): Promise<void> {
    await store.enqueueEvent(e);
    await serial(async () => {
      hold = false;
      await passEvents();
      await schedule();
    });
  }

  /** Handles each pending event in order. A failed event stays pending and is skipped until the next reconcile or start. */
  async function passEvents(): Promise<void> {
    for (const e of await store.pendingEvents()) {
      if (failed.has(e.key)) continue;
      try {
        if (e.kind === "issue_comment") await handleComment(e);
        else await handleIssue(e);
        await store.ackEvent(e.key);
      } catch (err) {
        failed.add(e.key);
        report(err);
      }
    }
  }

  /** An issue or an edit: one sub-issue, and one item, for each task. */
  async function handleIssue(e: IntakeEvent): Promise<void> {
    if (!evaluate(e, rules).accept) return;

    const subs = await tracker.createSubIssues({ repo: e.repo, number: e.issue.number }, splitIssue(e.issue));
    const created: string[] = [];
    for (const sub of subs) {
      const id = `${sub.repo}#${sub.number}`;
      const fresh = await store.create({
        id,
        issueRepo: sub.repo,
        issueNumber: sub.number,
        parentNumber: e.issue.number,
        title: sub.title,
        body: sub.body,
        targetRepo: settings.targetRepo,
        state: "queued",
        attempts: 0,
        pinned: false,
        prNumber: null,
      });
      if (fresh) created.push(id);
    }

    await writeOrder();
    for (const id of created) await setStateSafe(id, "queued");
  }

  /** A comment changes work only on a blocked item. */
  async function handleComment(e: IntakeEvent): Promise<void> {
    const id = `${e.repo}#${e.issue.number}`;
    const known = await store.get(id);
    // On a known item the label rule counts as met: the item already carries the factory's work.
    const judged = known === undefined ? e : { ...e, issue: { ...e.issue, labels: [...e.issue.labels, rules.label] } };
    if (!evaluate(judged, rules).accept) return;
    if (!commentHasEffect(known)) return;

    await store.transition(id, "queued");
    await setStateSafe(id, "queued");
  }

  // ---------- order ----------

  /**
   * Finds the owner's moves in the Project, then orders the queue: pinned items and slot items keep their
   * places, and the rest keep their order. New items come last. SQLite is written first. A refused
   * Project write does not fail the pass.
   */
  async function writeOrder(): Promise<void> {
    const pins = await ownerMovePins();
    const all = await store.list();
    const byId = new Map(all.map((it) => [it.id, it] as const));
    const entries = await store.loadQueue();

    const inQueue = new Set<string>();
    const items: OrderItem[] = [];
    const pinAt = new Map<string, number>();
    for (const e of entries) {
      const it = byId.get(e.itemId);
      if (it === undefined) continue;
      inQueue.add(e.itemId);
      items.push({ id: it.id, state: it.state, position: e.position });
      if (e.pinned) pinAt.set(e.itemId, e.position);
    }
    // An item that is stored but not queued (a crash between two writes) joins the queue.
    for (const it of all) if (!inQueue.has(it.id)) items.push({ id: it.id, state: it.state });
    for (const p of pins) pinAt.set(p.id, p.position);

    const order = orderQueue(items, [...pinAt].map(([id, position]) => ({ id, position })));
    const next: QueueEntry[] = order.map((itemId, position) => ({ itemId, position, pinned: pinAt.has(itemId) }));
    await store.saveQueue(next);
    await publishOrder(next, byId);
  }

  /**
   * The owner's moves in the Project, read before each write. The baseline is the last order that the bot
   * wrote to the Project, or the SQLite order before this process wrote one. Each moved item that is not in
   * a slot is pinned where it now is. A moved blocked item also goes to queued.
   */
  async function ownerMovePins(): Promise<Pin[]> {
    const baseline = published ?? (await store.loadQueue()).map((e) => e.itemId);
    const project = await tracker.readQueue();
    const moves = detectOwnerMoves(baseline, project.map((e) => e.itemId));

    const byId = new Map((await store.list()).map((it) => [it.id, it] as const));
    const pins: Pin[] = [];
    for (const m of moves) {
      const it = byId.get(m.id);
      if (it === undefined || usesSlot(it.state)) continue;
      pins.push({ id: m.id, position: m.to });
      if (it.state === "blocked") {
        await store.transition(it.id, "queued");
        await setStateSafe(it.id, "queued");
      }
    }
    return pins;
  }

  async function publishOrder(next: readonly QueueEntry[], byId: ReadonlyMap<string, WorkItem>): Promise<void> {
    try {
      await tracker.writeQueue(next.map((e) => ({ ...e })));
      published = next.map((e) => e.itemId);
    } catch (err) {
      report(err);
      const parents = new Map<string, { repo: string; number: number }>();
      for (const e of next) {
        const it = byId.get(e.itemId);
        if (it === undefined) continue;
        parents.set(`${it.issueRepo}#${it.parentNumber}`, { repo: it.issueRepo, number: it.parentNumber });
      }
      for (const p of parents.values()) await commentSafe(p.repo, p.number, ORDER_REFUSED_TEXT);
    }
  }

  // ---------- scheduler and runs ----------

  /** The state a run's item goes back to: a spec run returns to queued, a build run to queued_for_build. */
  function requeuedState(state: ItemState): ItemState {
    return state === "build" ? "queued_for_build" : "queued";
  }

  /**
   * The first item in queue order that a run can take: a queued item (a spec run), or a queued_for_build
   * item when the build half is armed (a build run). Items outside the queue are not eligible.
   */
  async function nextRunnable(): Promise<WorkItem | undefined> {
    const byId = new Map((await store.list()).map((it) => [it.id, it] as const));
    for (const e of await store.loadQueue()) {
      const it = byId.get(e.itemId);
      if (it?.state === "queued") return it;
      if (it?.state === "queued_for_build" && cleanRun !== undefined) return it;
    }
    return undefined;
  }

  /** Starts runs while a slot is open, the STOP file is absent and an item can run. Does not wait for them. */
  async function schedule(): Promise<void> {
    while (!hold) {
      if ((await store.slotsInUse()) >= settings.slots) return;
      if (page.isStopped()) return;
      const next = await nextRunnable();
      if (next === undefined) return;

      const phase: RunPhase = next.state === "queued" ? "spec" : "build";
      const back = requeuedState(phase);
      await store.transition(next.id, phase);
      await setStateSafe(next.id, phase);
      // The STOP file may appear between the two checks. Then the item goes back and nothing runs.
      if (page.isStopped()) {
        await store.transition(next.id, back);
        await setStateSafe(next.id, back);
        return;
      }
      startRun(next, phase);
    }
  }

  function startRun(item: WorkItem, phase: RunPhase): void {
    const run: Promise<void> = execute(item, phase)
      .catch(report)
      .finally(() => {
        inflight.delete(run);
      });
    inflight.add(run);
  }

  /** One run, spec or build. The timer sets the timeout flag before it kills, so the flag decides over "killed". */
  async function execute(item: WorkItem, phase: RunPhase): Promise<void> {
    const spec = phase === "build" ? specFilesOf.get(item.id) : undefined;
    const task: AgentTask = {
      itemId: item.id,
      prompt: phase === "spec" ? specPrompt(item, settings.targetRepo) : buildPrompt(item, settings.targetRepo, spec ?? []),
      model: settings.model,
      timeoutMin: settings.runTimeoutMin,
    };

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      agent.killAll().catch(report);
    }, settings.runTimeoutMin * MS_PER_MIN);

    let result: RunResult | undefined;
    let thrown: unknown;
    try {
      result = await agent.run(task);
    } catch (err) {
      thrown = err;
    } finally {
      clearTimeout(timer);
    }

    await serial(async () => {
      try {
        await finishRun(item.id, phase, timedOut, result, thrown);
      } catch (err) {
        report(err);
      }
      await schedule();
    });
  }

  async function finishRun(
    id: string,
    phase: RunPhase,
    timedOut: boolean,
    result: RunResult | undefined,
    thrown: unknown,
  ): Promise<void> {
    const item = await store.get(id);
    if (item?.state !== phase) {
      throw new Error(`run ended for ${id}, which is not in ${phase}`);
    }
    if (timedOut) return attemptFailed(item, "timeout");
    if (result === undefined) {
      report(thrown);
      return attemptFailed(item, "error");
    }

    switch (result.outcome) {
      case "killed":
        return backToQueued(item);
      case "unreachable":
        hold = true;
        return backToQueued(item);
      case "timeout":
        return attemptFailed(item, "timeout");
      case "ok":
        try {
          return item.state === "spec" ? await finishOk(item, result.files) : await finishBuild(item, result.files);
        } catch (err) {
          report(err);
          return attemptFailed(item, "error");
        }
      default:
        return attemptFailed(item, "error");
    }
  }

  /** A spec run that produced files: the factory checks them, CI-gate decides, then the draft PR opens. */
  async function finishOk(item: WorkItem, files: FileChange[]): Promise<void> {
    if (validateSpecFiles(files).length > 0) return attemptFailed(item, "invalid");

    let accepted = false;
    try {
      accepted = (await ciAccepted(item, files)) === true;
    } catch (err) {
      report(err);
    }
    if (!accepted) {
      await store.transition(item.id, "blocked");
      await setStateSafe(item.id, "blocked");
      forget(item.id);
      await commentBlocked(item, CI_TEXT);
      return;
    }

    const pr = await tracker.openDraftPr({
      itemId: item.id,
      targetRepo: item.targetRepo,
      branch: specBranch(item.id),
      title: `spec: ${item.title}`,
      body: specPrBody(item, files),
      files,
    });
    specFilesOf.set(item.id, files);
    await store.transition(item.id, "queued_for_build", { prNumber: pr.number });
    await setStateSafe(item.id, "queued_for_build");
  }

  /**
   * A build run that produced files: the rules, the JML rule, the push, the fail-before and pass-after runs in the
   * clean container, the formal checks (when armed), the review, then the gates. An error before the gates is an
   * attempt failure; an error in the gates blocks the item.
   */
  async function finishBuild(item: WorkItem, files: FileChange[]): Promise<void> {
    if (files.length === 0 || files.some((f) => typeof f.path !== "string" || typeof f.content !== "string")) {
      return attemptFailed(item, "code");
    }

    // The spec files of this process's spec run. After a restart, paths under docs/specs/ stand in for them.
    const spec = specFilesOf.get(item.id);
    const specPaths =
      spec !== undefined ? spec.map((f) => f.path) : files.map((f) => f.path).filter((p) => p.startsWith("docs/specs/"));
    const check = checkCodeCommit(specPaths, files.map((f) => f.path));
    if (!check.ok) {
      report(check.violations.join("\n"));
      return attemptFailed(item, "code");
    }
    // JML (S5): an agent-supplied Java file with a JML assume is rejected before anything is pushed.
    const jml = files.find((f) => rejectsJmlAssume(f.path, f.content));
    if (jml !== undefined) {
      report(`a JML assume in ${jml.path}`);
      return attemptFailed(item, "code");
    }
    if (spec === undefined) return attemptFailed(item, "lost-spec");
    if (item.prNumber === null) throw new Error(`no draft PR for ${item.id}`);
    if (cleanRun === undefined) throw new Error("the build half is not armed: cleanRun is missing");

    await tracker.pushFilesToPr({
      itemId: item.id,
      targetRepo: item.targetRepo,
      branch: specBranch(item.id),
      message: `code: ${item.title}`,
      files,
    });

    // Fail before: the spec's tests must not pass without the code. Pass after: they must pass with it.
    const before = await cleanRun(spec);
    if (before.kind === "ok") return attemptFailed(item, "tests");
    const after = await cleanRun([...spec, ...files]);
    if (after.kind !== "ok") return attemptFailed(item, "tests");

    // The formal checks (S5), armed only with formalRun. Each formal file must run ok; each broken example must
    // fail as the checker rejects it. An error from formalRun is reported and counts as a check that did not pass.
    if (formalRun !== undefined) {
      const check = async (file: FileChange): Promise<FormalRunResult> => {
        try {
          return await formalRun(file);
        } catch (err) {
          report(err);
          return { kind: "error", exitCode: null };
        }
      };
      for (const f of formalFilesOf(spec)) {
        if ((await check(f.file)).kind !== "ok") return attemptFailed(item, "formal");
      }
      for (const b of brokenExampleFilesOf(spec)) {
        if (!brokenExampleFails(await check(b.file))) return attemptFailed(item, "formal");
      }
    }

    // The one send-back: it returns the item to queued_for_build and counts no attempt.
    const used = sendBacks.get(item.id) ?? 0;
    const review = await reviewer.review({
      itemId: item.id,
      diff: renderFiles(files),
      specSummary: renderFiles(spec),
      sendBacksUsed: used,
    });
    if (review.verdict === "send-back") {
      if (used >= 1) return attemptFailed(item, "review");
      sendBacks.set(item.id, used + 1);
      return backToQueued(item);
    }

    // The gates. CI decides the door: the bot only marks the PR ready and turns on auto-merge.
    await store.transition(item.id, "gates");
    await setStateSafe(item.id, "gates");
    try {
      await readyUp(tracker, item.prNumber);
    } catch (err) {
      report(err);
      return gatesBlocked(item);
    }
    await store.transition(item.id, "ready");
    await setStateSafe(item.id, "ready");
    forget(item.id);
  }

  /** An attempt failed: back to the queue of its phase while attempts remain, else blocked with one comment. */
  async function attemptFailed(item: WorkItem, reason: FailReason): Promise<void> {
    const n = item.attempts + 1;
    const back = requeuedState(item.state);
    if (n < settings.attempts) {
      await store.transition(item.id, back, { attempts: n });
      await setStateSafe(item.id, back);
      return;
    }
    await store.transition(item.id, "blocked", { attempts: n });
    await setStateSafe(item.id, "blocked");
    forget(item.id);
    await commentBlocked(item, FAIL_TEXT[reason]);
  }

  async function backToQueued(item: WorkItem): Promise<void> {
    const back = requeuedState(item.state);
    await store.transition(item.id, back);
    await setStateSafe(item.id, back);
  }

  /** The gates failed: the item is blocked with no attempt counted. */
  async function gatesBlocked(item: WorkItem): Promise<void> {
    await store.transition(item.id, "blocked");
    await setStateSafe(item.id, "blocked");
    forget(item.id);
    await commentBlocked(item, GATES_TEXT);
  }

  /** Drops what a run remembers about an item that has left the build path. */
  function forget(id: string): void {
    specFilesOf.delete(id);
    sendBacks.delete(id);
  }

  async function commentBlocked(item: WorkItem, reason: string): Promise<void> {
    await commentSafe(
      item.issueRepo,
      item.issueNumber,
      `Factory: ${reason}. This item is now blocked. Comment on this issue to queue it again.`,
    );
  }

  // ---------- merges ----------

  /** A ready item was merged. The caller holds the lock. */
  async function finishMerged(itemId: string): Promise<void> {
    const item = await store.get(itemId);
    if (item === undefined || item.prNumber === null) throw new Error(`no PR to merge for ${itemId}`);
    // Only a ready item reaches this, and readyUp turned auto-merge on for it.
    const record = recordMerged(itemId, item.prNumber, shouldEnableAutoMerge(item.state));
    await store.transition(itemId, "merged");
    await setStateSafe(itemId, "merged");
    mergeRecords.push(record);
  }

  /** A ready item's PR was closed unmerged: `ready -> blocked`, with one comment. The caller holds the lock. */
  async function finishBlocked(item: WorkItem): Promise<void> {
    await store.transition(item.id, "blocked");
    await setStateSafe(item.id, "blocked");
    forget(item.id);
    await commentBlocked(item, CLOSED_TEXT);
  }

  async function handleMerged(itemId: string): Promise<void> {
    await serial(() => finishMerged(itemId));
  }

  async function handleReverted(itemId: string): Promise<void> {
    await serial(async () => {
      const item = await store.get(itemId);
      if (item === undefined || item.prNumber === null) throw new Error(`no PR to revert for ${itemId}`);
      mergeRecords.push(recordRevert(recordMerged(itemId, item.prNumber, true)));
    });
  }

  // ---------- reconcile, start, idle ----------

  /** The tail of a comparison: the order, each state to the Project, the pending events, then the schedule. */
  async function settle(): Promise<void> {
    await writeOrder();
    for (const it of await store.list()) await setStateSafe(it.id, it.state);
    await passEvents();
    await schedule();
  }

  /** Gcp mode reads GitHub with the poller. Local mode reads it with the fetch. Callers hold the lock. */
  async function reconcileNow(): Promise<void> {
    failed.clear();
    hold = false;
    if (local) await localFetch.fetch();
    else await poller.reconcile();
    await settle();
  }

  /** Local mode only: the same pass as reconcile, under the lock, with the fetch's counts in one line. */
  async function fetchNow(): Promise<string> {
    if (!local) throw new Error("fetchNow runs only in local mode: gcp mode reads GitHub through the poller");
    let line = "";
    await serial(async () => {
      failed.clear();
      hold = false;
      const { eventsAdded, merged, blocked, restored } = await localFetch.fetch();
      await settle();
      line = `fetched: ${eventsAdded} events, ${merged.length} merged, ${blocked.length} blocked, ${restored.length} restored`;
    });
    return line;
  }

  async function start(): Promise<void> {
    if (started) return;
    started = true;
    await serial(async () => {
      failed.clear();
      hold = false;
      await agent.killAll();
      // A run that was in flight at the crash starts again from its queue: spec runs and build runs alike.
      for (const it of await store.list()) {
        if (it.state !== "spec" && it.state !== "build") continue;
        const back = requeuedState(it.state);
        await store.transition(it.id, back);
        await setStateSafe(it.id, back);
      }
      await passEvents();
      // Local mode has no receiver and no hourly comparison. The owner starts each fetch.
      if (!local) {
        await intake.start(onEvent);
        intakeStarted = true;
        timer = setInterval(() => {
          reconcile().catch(report);
        }, interval);
      }
      await schedule();
    });
  }

  async function stop(): Promise<void> {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
    if (intakeStarted) {
      intakeStarted = false;
      await intake.stop();
    }
  }

  function reconcile(): Promise<void> {
    return serial(reconcileNow);
  }

  async function idle(): Promise<void> {
    for (;;) {
      await serial(async () => {
        await passEvents();
        await schedule();
      });
      if (inflight.size > 0) {
        await Promise.allSettled(inflight);
        continue;
      }
      const pending = await store.pendingEvents();
      if (!pending.some((e) => !failed.has(e.key))) return;
    }
  }

  async function items(): Promise<WorkItem[]> {
    const byId = new Map((await store.list()).map((it) => [it.id, it] as const));
    const out: WorkItem[] = [];
    for (const e of await store.loadQueue()) {
      const it = byId.get(e.itemId);
      if (it !== undefined) out.push({ ...it, pinned: e.pinned });
    }
    return out;
  }

  return {
    start,
    stop,
    reconcile,
    fetchNow,
    idle,
    items,
    handleMerged,
    handleReverted,
    merges: () => mergeRecords.map((r) => ({ ...r })),
  };
}

/** The plain text of files, for the reviewer. The reviewer treats it as untrusted. */
function renderFiles(files: readonly FileChange[]): string {
  return files.map((f) => `--- ${f.path}\n${f.content}`).join("\n\n");
}

function noop(): void {
  // A settled pass has nothing to report to the chain.
}
