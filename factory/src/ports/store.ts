import type { ItemState } from "../core/states";
import type { QueueEntry, WorkItem } from "./types";

export interface TransitionPatch {
  attempts?: number;
  prNumber?: number | null;
  pinned?: boolean;
}

/** Local state (SQLite in production). */
export interface Store {
  /** False if the id exists (no overwrite). Throws unless state is "queued" and attempts is 0. */
  create(item: WorkItem): Promise<boolean>;
  /** Returns a copy. */
  get(id: string): Promise<WorkItem | undefined>;
  /** Copies, in insertion order. */
  list(): Promise<WorkItem[]>;
  /**
   * Throws IllegalTransitionError unless the pair is an S1 transition, and changes nothing on failure.
   * A blocked>queued transition forces attempts to 0.
   */
  transition(id: string, to: ItemState, patch?: TransitionPatch): Promise<WorkItem>;
  saveQueue(entries: QueueEntry[]): Promise<void>;
  loadQueue(): Promise<QueueEntry[]>;
  /** First item by queue position whose state is "queued". Items outside the queue are not eligible. */
  topQueued(): Promise<WorkItem | undefined>;
  /** Number of items whose state uses a slot. */
  slotsInUse(): Promise<number>;
  /** True the first time a key is seen, false after. */
  markSeen(key: string): Promise<boolean>;
}
