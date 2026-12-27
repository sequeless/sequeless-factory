import type { FileChange } from "./types";

export type RunOutcome = "ok" | "killed" | "timeout" | "error" | "unreachable";

/** A task carries no credential. */
export interface AgentTask {
  itemId: string;
  prompt: string;
  model: string;
  timeoutMin: number;
}

export interface RunResult {
  outcome: RunOutcome;
  files: FileChange[];
  log: string;
}

export interface Agent {
  run(task: AgentTask): Promise<RunResult>;
  /** In-flight runs resolve with outcome "killed". */
  killAll(): Promise<void>;
}
