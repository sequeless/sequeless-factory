import type { IntakeEvent } from "./types";

/** Receives GitHub events (webhook and poll) and passes each one to the handler. */
export interface Intake {
  start(onEvent: (e: IntakeEvent) => Promise<void>): Promise<void>;
  stop(): Promise<void>;
}
