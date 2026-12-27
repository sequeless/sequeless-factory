import type { ItemState } from "../core/states";
import type { Comment, FileChange, Issue, QueueEntry } from "./types";

/** GitHub side of the factory. A port has no credential field. */
export interface Tracker {
  /** Open issues only. */
  listOpenIssues(repo: string): Promise<Issue[]>;
  listComments(repo: string): Promise<Comment[]>;
  /** Idempotent per (parent, key): the same input twice gives the same issues and creates none. */
  createSubIssues(
    parent: { repo: string; number: number },
    drafts: { key: string; title: string; body: string }[],
  ): Promise<Issue[]>;
  /** Sorted by position. */
  readQueue(): Promise<QueueEntry[]>;
  /** Replaces all entries. Rejects a duplicate itemId or non-dense positions. */
  writeQueue(entries: QueueEntry[]): Promise<void>;
  setState(itemId: string, state: ItemState): Promise<void>;
  /** Idempotent per itemId. */
  openDraftPr(a: {
    itemId: string;
    targetRepo: string;
    branch: string;
    title: string;
    body: string;
    files: FileChange[];
  }): Promise<{ number: number; url: string }>;
  comment(repo: string, issueNumber: number, body: string): Promise<void>;
}
