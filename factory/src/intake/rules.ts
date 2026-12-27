import type { LiveSettings } from "../core/settings";
import type { IntakeEvent, WorkItem } from "../ports";

export interface IntakeRules {
  /** The only repository whose events the factory accepts. */
  intakeRepo: string;
  /** An issue or a comment is accepted only if the issue has this label (exact match). */
  label: string;
  /** GitHub user IDs of the owner and of the other accounts the owner allows. */
  authorIds: readonly number[];
  /** GitHub user ID of the factory bot. Its events never start work. */
  botId: number;
}

export type DropReason = "repo" | "bot" | "author" | "label";

export type Decision = { accept: true } | { accept: false; reason: DropReason };

const drop = (reason: DropReason): Decision => ({ accept: false, reason });

/**
 * Applies the intake rules in order. The first failure drops the event.
 * A pure function: it does no I/O.
 */
export function evaluate(e: IntakeEvent, r: IntakeRules): Decision {
  if (e.repo !== r.intakeRepo) return drop("repo");

  if (e.senderId === r.botId || e.comment?.authorId === r.botId) return drop("bot");

  // An edit is judged by the author of the issue, so an edit by another writer
  // has an effect only on an issue of the owner. A comment is judged by its own author.
  const author = e.kind === "issue_comment" ? e.comment?.authorId : e.issue.authorId;
  if (author === undefined || !r.authorIds.includes(author)) return drop("author");

  if (!e.issue.labels.includes(r.label)) return drop("label");

  return { accept: true };
}

/** A comment changes work only when its item is blocked. In S1 it changes nothing else. */
export function commentHasEffect(item: WorkItem | undefined): boolean {
  return item?.state === "blocked";
}

export function rulesFromSettings(s: LiveSettings): IntakeRules {
  return {
    intakeRepo: s.intakeRepo,
    label: s.label,
    authorIds: [...s.authorIds],
    botId: s.botId,
  };
}
