/** A review of one code commit. The reviewer is advisory only: it can send work back once and can never make work pass. */

export type ReviewVerdict = "pass" | "send-back";

export interface ReviewRequest {
  itemId: string;
  /** The code commit as plain text. Untrusted. */
  diff: string;
  /** The spec sentences and checks, as plain text. Untrusted. */
  specSummary: string;
  /** How many times the reviewer has already sent this item back. */
  sendBacksUsed: number;
}

export interface ReviewResult {
  verdict: ReviewVerdict;
  /** Plain text from the reviewer. Evidence of nothing. */
  notes: string;
}

export interface Reviewer {
  review(request: ReviewRequest): Promise<ReviewResult>;
}

/** The model client. Injected, so the adapter never talks to a network itself. */
export interface ReviewClient {
  complete(prompt: string): Promise<string>;
}
