/** Item states, in master-spec order. */
export type ItemState =
  | "queued"
  | "spec"
  | "awaiting_signature"
  | "queued_for_build"
  | "build"
  | "gates"
  | "ready"
  | "merged"
  | "blocked";

export const ITEM_STATES: readonly ItemState[] = [
  "queued",
  "spec",
  "awaiting_signature",
  "queued_for_build",
  "build",
  "gates",
  "ready",
  "merged",
  "blocked",
];

/** States that hold a run slot. */
export const SLOT_STATES: readonly ItemState[] = ["spec", "build"];

/** The only transitions that S1 makes. */
export const S1_TRANSITIONS: ReadonlyArray<readonly [ItemState, ItemState]> = [
  ["queued", "spec"],
  ["spec", "queued_for_build"],
  ["spec", "queued"],
  ["spec", "blocked"],
  ["blocked", "queued"],
];

const S1_PAIRS: ReadonlySet<string> = new Set(S1_TRANSITIONS.map(([from, to]) => `${from}>${to}`));

export function canTransition(from: ItemState, to: ItemState): boolean {
  return S1_PAIRS.has(`${from}>${to}`);
}

/** The transitions that S3 makes. `canTransition` stays S1-only; stores that serve S3 use `canTransitionAll`. */
export const S3_TRANSITIONS: ReadonlyArray<readonly [ItemState, ItemState]> = [
  ["queued_for_build", "build"],
  ["build", "gates"],
  ["build", "queued_for_build"],
  ["build", "blocked"],
  ["gates", "ready"],
  ["gates", "blocked"],
  ["ready", "merged"],
  ["ready", "blocked"],
];

const ALL_PAIRS: ReadonlySet<string> = new Set(
  [...S1_TRANSITIONS, ...S3_TRANSITIONS].map(([from, to]) => `${from}>${to}`),
);

export function canTransitionAll(from: ItemState, to: ItemState): boolean {
  return ALL_PAIRS.has(`${from}>${to}`);
}

export function usesSlot(s: ItemState): boolean {
  return SLOT_STATES.includes(s);
}

export class IllegalTransitionError extends Error {
  from: ItemState;
  to: ItemState;

  constructor(from: ItemState, to: ItemState) {
    super(`illegal transition ${from} -> ${to}`);
    this.name = "IllegalTransitionError";
    this.from = from;
    this.to = to;
  }
}
