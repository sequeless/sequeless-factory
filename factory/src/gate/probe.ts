// The known-bad probes that prove the gate checks still catch bad work.
// The pure functions take their inputs only. The runner uses the injected ports and holds no credential.

import type { Gate, GateVerdict, ProbeResult } from "./contract";

/** The injected ports and settings for the probe runner. */
export interface ProbeRunnerDeps {
  gate: Gate;
  /** The check ids that each need one known-bad probe. */
  required: readonly string[];
  /** Sends the known-bad patch for one check and reports whether CI rejected it. */
  sendProbe: (checkId: string) => Promise<ProbeResult>;
  /** Tells the owner about a failure. */
  alert: (text: string) => Promise<void>;
  /** Stops automatic merges. */
  stopAutoMerge: (text: string) => Promise<void>;
  /** Read by the scheduler that calls `dueForProbe`. `runOnce` does not read it. */
  nowMs: () => number;
  /** Read by the scheduler that calls `dueForProbe`. `runOnce` does not read it. */
  intervalMs: number;
}

/** Runs one gate inspection and one probe per required check. */
export interface ProbeRunner {
  runOnce(): Promise<{ verdict: GateVerdict; probes: ProbeResult[]; reacted: boolean }>;
}

/** The known-bad patch body for one check. It is plain text, one line, and holds no real code. CI must reject it. */
export function makeBadPatch(checkId: string): string {
  return `known-bad probe for check ${checkId}\n`;
}

/**
 * A probe is due when the workflow changed, when there is no last run, or when at least
 * `intervalMs` has passed since the last run. Pure: `nowMs` is an input, not a clock.
 */
export function dueForProbe(input: {
  lastRunMs: number | null;
  nowMs: number;
  intervalMs: number;
  workflowChanged: boolean;
}): boolean {
  const { lastRunMs, nowMs, intervalMs, workflowChanged } = input;
  if (workflowChanged || lastRunMs === null) return true;
  return nowMs - lastRunMs >= intervalMs;
}

/** A probe passes only when CI rejected the known-bad patch. */
export function probePassed(result: ProbeResult): boolean {
  return result.rejected === true;
}

/**
 * Creates the runner. `runOnce` reads the gate once, then probes every required check, even when
 * the verdict is ok. Any failure alerts the owner and stops automatic merges with the same text.
 */
export function createProbeRunner(deps: ProbeRunnerDeps): ProbeRunner {
  return {
    async runOnce() {
      const verdict = await deps.gate.inspect();

      const probes: ProbeResult[] = [];
      for (const checkId of deps.required) {
        probes.push(await sendOne(deps.sendProbe, checkId));
      }

      const problems = [...verdictProblems(verdict), ...probeProblems(probes)];
      if (problems.length === 0) return { verdict, probes, reacted: false };

      const text = ["S2 gate failed:", ...problems].join("\n");
      try {
        await deps.alert(text);
      } finally {
        // Stop merges even when the alert fails, so bad work cannot merge before the owner looks.
        await deps.stopAutoMerge(text);
      }
      return { verdict, probes, reacted: true };
    },
  };
}

/** Sends one probe. A probe that cannot run counts as a failure and never throws. */
async function sendOne(sendProbe: ProbeRunnerDeps["sendProbe"], checkId: string): Promise<ProbeResult> {
  try {
    return await sendProbe(checkId);
  } catch {
    return { checkId, rejected: false, detail: "the probe could not run" };
  }
}

function verdictProblems(verdict: GateVerdict): string[] {
  return verdict.checks.filter((check) => !check.ok).map((check) => `- check ${check.id} failed: ${check.detail}`);
}

function probeProblems(probes: readonly ProbeResult[]): string[] {
  return probes
    .filter((probe) => !probePassed(probe))
    .map((probe) => `- probe ${probe.checkId} was not rejected: ${probe.detail}`);
}
