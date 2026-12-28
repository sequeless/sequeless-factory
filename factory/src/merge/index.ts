import type { ItemState } from "../core/states";

/** The GitHub writes that the merge module asks for. The Tracker adapter (ORCH-3) implements them. */
export interface MergeActions {
  markReady(prNumber: number): Promise<void>;
  enableAutoMerge(prNumber: number): Promise<void>;
}

export type GateDecision = "ready" | "blocked";

/** The gates open only when CI, the code-commit rules and the review all pass. */
export function gateDecision(input: {
  ciPassed: boolean;
  codeCommitOk: boolean;
  reviewOk: boolean;
}): GateDecision {
  return input.ciPassed && input.codeCommitOk && input.reviewOk ? "ready" : "blocked";
}

/** Auto-merge turns on only from `ready`. */
export function shouldEnableAutoMerge(state: ItemState): boolean {
  return state === "ready";
}

export interface MergeRecord {
  itemId: string;
  prNumber: number;
  result: "merged" | "reverted";
  autoMergeEnabled: boolean;
}

export function recordMerged(
  itemId: string,
  prNumber: number,
  autoMergeEnabled: boolean,
): MergeRecord {
  return { itemId, prNumber, result: "merged", autoMergeEnabled };
}

/** Returns a new record; the input is not changed. A revert turns auto-merge off. */
export function recordRevert(record: MergeRecord): MergeRecord {
  return {
    itemId: record.itemId,
    prNumber: record.prNumber,
    result: "reverted",
    autoMergeEnabled: false,
  };
}

/** Marks the PR ready, then enables auto-merge. A `markReady` error propagates and skips `enableAutoMerge`. */
export async function readyUp(actions: MergeActions, prNumber: number): Promise<void> {
  await actions.markReady(prNumber);
  await actions.enableAutoMerge(prNumber);
}
