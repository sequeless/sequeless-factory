import type { IntakeEvent, Issue, Store, Tracker } from "../ports";
import { evaluate, type IntakeRules } from "./rules";

/** GitHub does not send a failed webhook again, so this poll closes that gap. */
export const DEFAULT_POLL_INTERVAL_MS = 3_600_000;

export interface PollerOptions {
  tracker: Tracker;
  store: Store;
  rules: IntakeRules;
  intervalMs?: number;
  /** Called when a scheduled run fails. The next run still happens. */
  onError?: (err: unknown) => void;
}

export interface Poller {
  readonly intervalMs: number;
  /** Reads open issues and their comments, and enqueues each one the Store has not seen. Returns the number of new entries. */
  reconcile(): Promise<number>;
  start(): void;
  stop(): void;
}

export function createPoller({
  tracker,
  store,
  rules,
  intervalMs = DEFAULT_POLL_INTERVAL_MS,
  onError = (err) => console.error("intake poll failed:", err),
}: PollerOptions): Poller {
  let timer: ReturnType<typeof setInterval> | undefined;

  async function reconcile(): Promise<number> {
    // Read only. The poll uses no other Tracker method.
    const issues = await tracker.listOpenIssues(rules.intakeRepo);
    const comments = await tracker.listComments(rules.intakeRepo);

    const open = issues.filter((i) => i.open && i.repo === rules.intakeRepo);
    const openByNumber = new Map<number, Issue>(open.map((i) => [i.number, i]));

    // Same keys and shapes as the receiver, so one GitHub event gives one entry.
    const candidates: IntakeEvent[] = open.map((issue) => ({
      key: `issue:${issue.repo}#${issue.number}`,
      kind: "issue_opened",
      repo: issue.repo,
      issue,
      senderId: issue.authorId,
    }));
    for (const comment of comments) {
      // A comment on an issue that is not open is skipped.
      const issue = openByNumber.get(comment.issueNumber);
      if (issue === undefined) continue;
      candidates.push({
        key: `comment:${rules.intakeRepo}#${comment.id}`,
        kind: "issue_comment",
        repo: rules.intakeRepo,
        issue,
        comment,
        senderId: comment.authorId,
      });
    }

    let added = 0;
    for (const e of candidates) {
      // A dropped item is not enqueued, so it is not marked as seen. A later label makes it count.
      if (!evaluate(e, rules).accept) continue;
      if (await store.enqueueEvent(e)) added++;
    }
    return added;
  }

  return {
    intervalMs,
    reconcile,

    start() {
      if (timer !== undefined) return;
      timer = setInterval(() => {
        reconcile().catch(onError);
      }, intervalMs);
    },

    stop() {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    },
  };
}
