import type { ItemState } from "../core/states";
import type { Comment, FactoryPullRequest, FileChange, Issue, QueueEntry } from "./types";

/** GitHub side of the factory. A port has no credential field. */
export interface Tracker {
  /** Open issues only. */
  listOpenIssues(repo: string): Promise<Issue[]>;
  listComments(repo: string): Promise<Comment[]>;
  /** Read only. One entry per PR whose head branch starts with `factory/`. */
  listFactoryPullRequests(repo: string): Promise<FactoryPullRequest[]>;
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
  /**
   * Adds one commit with these files on top of the branch of a draft PR. Each call adds a commit.
   * The build half calls it once per build run, after the commit passes the rules.
   */
  pushFilesToPr(a: {
    itemId: string;
    targetRepo: string;
    branch: string;
    message: string;
    files: FileChange[];
  }): Promise<void>;
  /** Marks the PR ready for review. Same shape as the MergeActions of the merge module. */
  markReady(prNumber: number): Promise<void>;
  /** Turns on auto-merge for the PR. The factory never merges itself: CI and the repository decide. */
  enableAutoMerge(prNumber: number): Promise<void>;
}
