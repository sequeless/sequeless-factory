// The orchestrator joins the ports and makes each S1 transition. State lives in the Store (SQLite).
//
// Every pass (an event, a run end, a reconcile, the start) runs under one lock, so two passes never
// interleave. A run is not awaited under the lock: its end takes the lock later.
import type { LiveSettings } from "../core/settings";
import { usesSlot, type ItemState } from "../core/states";
import { createPoller } from "../intake/poll";
import { commentHasEffect, evaluate, rulesFromSettings, type IntakeRules } from "../intake/rules";
import { detectOwnerMoves } from "../order/pins";
import { orderQueue, type OrderItem, type Pin } from "../order/queue";
import { splitIssue } from "../order/split";
import type {
  Agent,
  AgentTask,
  FileChange,
  Intake,
  IntakeEvent,
  Page,
  QueueEntry,
  RunResult,
  Store,
  Tracker,
  WorkItem,
} from "../ports";
import { specBranch, specPrBody, specPrompt, validateSpecFiles } from "./spec";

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
  /** Default: one hour. */
  reconcileIntervalMs?: number;
  /** Called for each failure that the orchestrator does not rethrow. Default: console.error. */
  onError?: (err: unknown) => void;
}

export interface Orchestrator {
  /** Recovers, processes the durable queue, starts the intake and the hourly timer, then schedules. */
  start(): Promise<void>;
  /** Stops the intake and the hourly timer only. */
  stop(): Promise<void>;
  /** Compares GitHub with SQLite once, then processes the queue and schedules. Does not wait for runs. */
  reconcile(): Promise<void>;
  /** Resolves when no event is pending (except failed ones), no run is in flight, and nothing can start. */
  idle(): Promise<void>;
  /** The items in queue order, with `pinned` from the queue entries. */
  items(): Promise<WorkItem[]>;
}

type FailReason = "timeout" | "error" | "invalid";

const FAIL_TEXT: Record<FailReason, string> = {
  timeout: "the run timed out",
  error: "the run failed",
  invalid: "the spec did not pass the factory check",
};

const CI_TEXT = "the spec was not accepted";
const ORDER_REFUSED_TEXT =
  "Factory: the queue could not be written to the Project. The order is kept in the factory and is written again at the next comparison.";

export function createOrchestrator(deps: OrchestratorDeps): Orchestrator {
  const { settings, store, tracker, agent, intake, page, ciAccepted } = deps;
  const report: (err: unknown) => void =
    deps.onError ?? ((err) => console.error("orchestrator:", err instanceof Error ? err.message : err));
  const interval = deps.reconcileIntervalMs ?? HOUR_MS;
  const rules: IntakeRules = rulesFromSettings(settings);
  const poller = createPoller({ tracker, store, rules, intervalMs: interval, onError: report });

  /** Events that failed since the last reconcile or start. They are tried again then, not sooner. */
  const failed = new Set<string>();
  /** Each run, from its start to the end of its finish pass. */
  const inflight = new Set<Promise<void>>();
  /** Set when a run came back unreachable. Only an event, a reconcile or a start clears it. */
  let hold = false;
  let started = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  /** The ids in the order that the bot last wrote to the Project. Unset until the first successful write. */
  let published: readonly string[] | undefined;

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

  /** Starts runs while a slot is open, the STOP file is absent and an item is queued. Does not wait for them. */
  async function schedule(): Promise<void> {
    while (!hold) {
      if ((await store.slotsInUse()) >= settings.slots) return;
      const next = await store.topQueued();
      if (next === undefined) return;
      if (page.isStopped()) return;

      await store.transition(next.id, "spec");
      await setStateSafe(next.id, "spec");
      // The STOP file may appear between the two checks. Then the item goes back and nothing runs.
      if (page.isStopped()) {
        await store.transition(next.id, "queued");
        await setStateSafe(next.id, "queued");
        return;
      }
      startRun(next);
    }
  }

  function startRun(item: WorkItem): void {
    const run: Promise<void> = execute(item)
      .catch(report)
      .finally(() => {
        inflight.delete(run);
      });
    inflight.add(run);
  }

  /** One run. The timer sets the timeout flag before it kills, so the flag decides over "killed". */
  async function execute(item: WorkItem): Promise<void> {
    const task: AgentTask = {
      itemId: item.id,
      prompt: specPrompt(item, settings.targetRepo),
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
        await finishRun(item.id, timedOut, result, thrown);
      } catch (err) {
        report(err);
      }
      await schedule();
    });
  }

  async function finishRun(id: string, timedOut: boolean, result: RunResult | undefined, thrown: unknown): Promise<void> {
    const item = await store.get(id);
    if (item === undefined || item.state !== "spec") {
      throw new Error(`run ended for ${id}, which is not in spec`);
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
          return await finishOk(item, result.files);
        } catch (err) {
          report(err);
          return attemptFailed(item, "error");
        }
      default:
        return attemptFailed(item, "error");
    }
  }

  /** A run that produced files: the factory checks them, CI-gate decides, then the draft PR opens. */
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
    await store.transition(item.id, "queued_for_build", { prNumber: pr.number });
    await setStateSafe(item.id, "queued_for_build");
  }

  /** An attempt failed: back to queued while attempts remain, else blocked with one comment. */
  async function attemptFailed(item: WorkItem, reason: FailReason): Promise<void> {
    const n = item.attempts + 1;
    if (n < settings.attempts) {
      await store.transition(item.id, "queued", { attempts: n });
      await setStateSafe(item.id, "queued");
      return;
    }
    await store.transition(item.id, "blocked", { attempts: n });
    await setStateSafe(item.id, "blocked");
    await commentBlocked(item, FAIL_TEXT[reason]);
  }

  async function backToQueued(item: WorkItem): Promise<void> {
    await store.transition(item.id, "queued");
    await setStateSafe(item.id, "queued");
  }

  async function commentBlocked(item: WorkItem, reason: string): Promise<void> {
    await commentSafe(
      item.issueRepo,
      item.issueNumber,
      `Factory: ${reason}. This item is now blocked. Comment on this issue to queue it again.`,
    );
  }

  // ---------- reconcile, start, idle ----------

  async function reconcileNow(): Promise<void> {
    failed.clear();
    hold = false;
    await poller.reconcile();
    await writeOrder();
    for (const it of await store.list()) await setStateSafe(it.id, it.state);
    await passEvents();
    await schedule();
  }

  async function start(): Promise<void> {
    if (started) return;
    started = true;
    await serial(async () => {
      failed.clear();
      hold = false;
      await agent.killAll();
      for (const it of await store.list()) {
        if (it.state !== "spec") continue;
        await store.transition(it.id, "queued");
        await setStateSafe(it.id, "queued");
      }
      await passEvents();
      await intake.start(onEvent);
      timer = setInterval(() => {
        reconcile().catch(report);
      }, interval);
      await schedule();
    });
  }

  async function stop(): Promise<void> {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
    await intake.stop();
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
        await Promise.allSettled([...inflight]);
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

  return { start, stop, reconcile, idle, items };
}

function noop(): void {
  // A settled pass has nothing to report to the chain.
}
