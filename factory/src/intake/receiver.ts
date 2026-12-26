import type { Comment, IntakeEvent, Issue, Store } from "../ports";
import { evaluate, type IntakeRules } from "./rules";
import { verifyWebhookSignature } from "./signature";

// The receiver only verifies, decides and enqueues. It holds no credential and makes no
// outbound call. The worker decides what an accepted event does.

export interface ReceiverOptions {
  secret: string;
  rules: IntakeRules;
  store: Store;
}

/** Header names are matched without case. A repeated header uses its first value. */
export type WebhookHeaders = Record<string, string | string[] | undefined>;

export interface WebhookRequest {
  headers: WebhookHeaders;
  /** The raw bytes of the body. The signature is computed over these bytes. */
  body: Buffer | string;
}

export interface Receiver {
  handle(req: WebhookRequest): Promise<{ status: number }>;
}

type Json = Record<string, unknown>;

type Mapped = { kind: "event"; event: IntakeEvent } | { kind: "ignore" } | { kind: "invalid" };

const IGNORE: Mapped = { kind: "ignore" };
const INVALID: Mapped = { kind: "invalid" };

export function createReceiver({ secret, rules, store }: ReceiverOptions): Receiver {
  return {
    async handle({ headers, body }) {
      const h = lowerCaseHeaders(headers);

      // 1. The signature is checked before anything is parsed.
      if (!verifyWebhookSignature(secret, body, h.get("x-hub-signature-256"))) return { status: 401 };

      // 2. The event type and the delivery ID are required.
      const event = h.get("x-github-event");
      const delivery = h.get("x-github-delivery");
      if (!event || !delivery) return { status: 400 };

      let payload: unknown;
      try {
        payload = JSON.parse(typeof body === "string" ? body : body.toString("utf8"));
      } catch {
        return { status: 400 };
      }
      if (!isRecord(payload)) return { status: 400 };

      // 3. Only issues and issue comments are mapped. Anything else is accepted and ignored.
      const mapped = toIntakeEvent(event, delivery, payload);
      if (mapped.kind === "invalid") return { status: 400 };
      if (mapped.kind === "ignore") return { status: 200 };

      // 4. The intake rules decide. A dropped event is not stored.
      if (!evaluate(mapped.event, rules).accept) return { status: 200 };

      // 5. Enqueue. A repeated key is a success with no second entry.
      try {
        const isNew = await store.enqueueEvent(mapped.event);
        return { status: isNew ? 202 : 200 };
      } catch {
        return { status: 500 };
      }
    },
  };
}

function lowerCaseHeaders(headers: WebhookHeaders): Map<string, string> {
  const out = new Map<string, string>();
  for (const [name, value] of Object.entries(headers)) {
    const v = Array.isArray(value) ? value[0] : value;
    if (typeof v === "string") out.set(name.toLowerCase(), v);
  }
  return out;
}

function toIntakeEvent(event: string, delivery: string, p: Json): Mapped {
  const action = p.action;
  const isIssue = event === "issues" && (action === "opened" || action === "edited");
  const isComment = event === "issue_comment" && action === "created";
  if (!isIssue && !isComment) return IGNORE;

  const repo = readRepo(p);
  const senderId = isRecord(p.sender) ? num(p.sender.id) : undefined;
  const issue = readIssue(repo, p.issue);
  if (repo === undefined || senderId === undefined || issue === undefined) return INVALID;

  if (isIssue) {
    if (action === "opened") {
      return { kind: "event", event: { key: `issue:${repo}#${issue.number}`, kind: "issue_opened", repo, issue, senderId } };
    }
    // Each edit delivery has its own key, so that a later edit is not lost.
    return {
      kind: "event",
      event: { key: `issue-edited:${repo}#${issue.number}:${delivery}`, kind: "issue_edited", repo, issue, senderId },
    };
  }

  const comment = readComment(repo, issue.number, p.comment);
  if (comment === undefined) return INVALID;
  return {
    kind: "event",
    event: { key: `comment:${repo}#${comment.id}`, kind: "issue_comment", repo, issue, comment, senderId },
  };
}

function readRepo(p: Json): string | undefined {
  return isRecord(p.repository) && typeof p.repository.full_name === "string" ? p.repository.full_name : undefined;
}

function readIssue(repo: string | undefined, raw: unknown): Issue | undefined {
  if (repo === undefined || !isRecord(raw)) return undefined;
  const number = num(raw.number);
  const authorId = isRecord(raw.user) ? num(raw.user.id) : undefined;
  if (number === undefined || authorId === undefined || typeof raw.title !== "string" || !Array.isArray(raw.labels)) {
    return undefined;
  }
  const labels: string[] = [];
  for (const l of raw.labels) {
    if (!isRecord(l) || typeof l.name !== "string") return undefined;
    labels.push(l.name);
  }
  return {
    repo,
    number,
    title: raw.title,
    // The text is stored as it came. Nothing here renders or escapes it.
    body: typeof raw.body === "string" ? raw.body : "",
    authorId,
    labels,
    open: raw.state === "open",
  };
}

function readComment(repo: string, issueNumber: number, raw: unknown): Comment | undefined {
  if (!isRecord(raw)) return undefined;
  const id = num(raw.id);
  const authorId = isRecord(raw.user) ? num(raw.user.id) : undefined;
  if (id === undefined || authorId === undefined) return undefined;
  return {
    id,
    repo,
    issueNumber,
    authorId,
    body: typeof raw.body === "string" ? raw.body : "",
  };
}

const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) ? v : undefined);
