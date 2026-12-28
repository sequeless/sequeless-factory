import type { ItemState } from "../core/states";
import type { FactoryPullRequest, FileChange, Store, Tracker, WorkItem } from "../ports";
import { createPoller } from "./poll";
import type { IntakeRules } from "./rules";

/** The states in which an item has a draft PR and its spec files can be restored from the PR head. */
const IN_FLIGHT: readonly ItemState[] = ["spec", "queued_for_build", "build", "gates"];

export type PrAction =
  | { kind: "merged" }
  | { kind: "blocked" }
  | { kind: "restoreSpec"; files: FileChange[] }
  | { kind: "none" };

/**
 * Decides what a fetch does with one factory PR and the item whose `prNumber` it is.
 * The CI result never changes the answer: CI decides, not the fetch. A pure function: it does no I/O.
 */
export function decidePrAction(pr: FactoryPullRequest, item: WorkItem | undefined): PrAction {
  if (item === undefined || item.prNumber !== pr.number) return { kind: "none" };

  if (item.state === "ready") {
    if (pr.merged) return { kind: "merged" };
    if (pr.state === "closed") return { kind: "blocked" };
    return { kind: "none" };
  }

  // A closed or merged PR is no longer a draft in flight, so its spec files are not restored.
  if (pr.state === "open" && !pr.merged && IN_FLIGHT.includes(item.state) && pr.specFiles.length > 0) {
    return { kind: "restoreSpec", files: pr.specFiles.map((f) => ({ ...f })) };
  }
  return { kind: "none" };
}

export interface FetchOptions {
  tracker: Tracker;
  store: Store;
  rules: IntakeRules;
  /** The repository whose factory PRs are read. */
  targetRepo: string;
  /** Called with the ID of a `ready` item whose PR merged. The caller makes the state change. */
  onMerged?: (itemId: string) => void | Promise<void>;
  /** Called with a `ready` item whose PR was closed unmerged. The item is passed as it was before the call. */
  onBlocked?: (item: WorkItem) => void | Promise<void>;
  /** Called with the ID of an in-flight item and the spec files at its PR head. */
  onSpecRestored?: (itemId: string, files: FileChange[]) => void | Promise<void>;
}

/** What one fetch did. Each list holds item IDs, in PR order. */
export interface FetchReport {
  eventsAdded: number;
  merged: string[];
  blocked: string[];
  restored: string[];
}

export interface Fetch {
  fetch(): Promise<FetchReport>;
}

/**
 * Builds the manual fetch. It reads GitHub once, enqueues the new intake events, and acts on
 * the factory PRs. It never writes to GitHub, and it makes no store transition itself.
 */
export function createFetch({
  tracker,
  store,
  rules,
  targetRepo,
  onMerged,
  onBlocked,
  onSpecRestored,
}: FetchOptions): Fetch {
  // The same reconcile as the poller, so one GitHub event gives one entry however it arrives.
  const poller = createPoller({ tracker, store, rules });

  return {
    async fetch() {
      const eventsAdded = await poller.reconcile();
      const report: FetchReport = { eventsAdded, merged: [], blocked: [], restored: [] };

      const items = await store.list();
      const prs = await tracker.listFactoryPullRequests(targetRepo);
      for (const pr of prs) {
        // A PR that no item has is ignored: the store is right when GitHub and the store disagree.
        const item = items.find((i) => i.prNumber === pr.number);
        if (item === undefined) continue;

        const action = decidePrAction(pr, item);
        if (action.kind === "merged") {
          report.merged.push(item.id);
          await onMerged?.(item.id);
        } else if (action.kind === "blocked") {
          report.blocked.push(item.id);
          await onBlocked?.(item);
        } else if (action.kind === "restoreSpec") {
          report.restored.push(item.id);
          await onSpecRestored?.(item.id, action.files);
        }
      }
      return report;
    },
  };
}
