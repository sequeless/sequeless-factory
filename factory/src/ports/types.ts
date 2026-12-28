import type { ItemState } from "../core/states";

/** An issue as the tracker reports it. `authorId` is a GitHub user ID. */
export interface Issue {
  repo: string;
  number: number;
  title: string;
  body: string;
  authorId: number;
  labels: readonly string[];
  open: boolean;
}

export interface Comment {
  id: number;
  repo: string;
  issueNumber: number;
  authorId: number;
  body: string;
}

export interface WorkItem {
  /** `${issueRepo}#${issueNumber}` */
  id: string;
  issueRepo: string;
  issueNumber: number;
  parentNumber: number;
  title: string;
  body: string;
  targetRepo: string;
  state: ItemState;
  attempts: number;
  pinned: boolean;
  prNumber: number | null;
}

export interface QueueEntry {
  itemId: string;
  /** 0-based, unique, dense. */
  position: number;
  pinned: boolean;
}

export interface FileChange {
  path: string;
  content: string;
}

/** The CI result of a PR's head commit. `unknown` means the commit has no check runs. */
export type CiResult = "success" | "failure" | "pending" | "unknown";

/** A factory PR (head branch `factory/*`), as the manual fetch reads it. */
export interface FactoryPullRequest {
  number: number;
  state: "open" | "closed";
  merged: boolean;
  ci: CiResult;
  /** The `docs/specs/` files at the PR head. Removed files are not included. */
  specFiles: readonly FileChange[];
}

export type IntakeEventKind = "issue_opened" | "issue_edited" | "issue_comment";

export interface IntakeEvent {
  key: string;
  kind: IntakeEventKind;
  repo: string;
  issue: Issue;
  comment?: Comment;
  senderId: number;
}
