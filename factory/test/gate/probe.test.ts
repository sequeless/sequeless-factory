import { describe, expect, it } from "vitest";
import type { Gate, GateCheck, GateVerdict, ProbeResult } from "../../src/gate/contract";
import {
  createProbeRunner,
  dueForProbe,
  makeBadPatch,
  probePassed,
} from "../../src/gate/probe";

const REQUIRED = ["ci", "lint"];

const okCheck = (id: string): GateCheck => ({ id, ok: true, detail: "" });
const badCheck = (id: string, detail = "a check failed"): GateCheck => ({ id, ok: false, detail });

const okVerdict = (): GateVerdict => ({
  ok: true,
  checks: REQUIRED.map(okCheck),
});
const badVerdict = (): GateVerdict => ({
  ok: false,
  checks: [okCheck("branch-protection"), badCheck("workflow-pins")],
});

const okProbe = (checkId: string): ProbeResult => ({ checkId, rejected: true, detail: "ci rejected it" });
const badProbe = (checkId: string): ProbeResult => ({ checkId, rejected: false, detail: "ci accepted it" });

function fakeGate(verdict: GateVerdict): Gate & { calls: number } {
  const gate = {
    calls: 0,
    async inspect(): Promise<GateVerdict> {
      gate.calls += 1;
      return verdict;
    },
  };
  return gate;
}

interface Recorder {
  sent: string[];
  alerts: string[];
  stops: string[];
}

function ports(
  results: Record<string, ProbeResult>,
  failing: readonly string[] = [],
): { recorder: Recorder; sendProbe: (checkId: string) => Promise<ProbeResult>; alert: (text: string) => Promise<void>; stopAutoMerge: (text: string) => Promise<void> } {
  const recorder: Recorder = { sent: [], alerts: [], stops: [] };
  return {
    recorder,
    async sendProbe(checkId: string): Promise<ProbeResult> {
      recorder.sent.push(checkId);
      if (failing.includes(checkId)) throw new Error("probe branch refused");
      return results[checkId]!;
    },
    async alert(text: string): Promise<void> {
      recorder.alerts.push(text);
    },
    async stopAutoMerge(text: string): Promise<void> {
      recorder.stops.push(text);
    },
  };
}

function deps(over: Partial<Parameters<typeof createProbeRunner>[0]> = {}) {
  const p = ports({ ci: okProbe("ci"), lint: okProbe("lint") });
  return {
    gate: fakeGate(okVerdict()),
    required: REQUIRED,
    sendProbe: p.sendProbe,
    alert: p.alert,
    stopAutoMerge: p.stopAutoMerge,
    nowMs: () => 1_000_000,
    intervalMs: 86_400_000,
    recorder: p.recorder,
    ...over,
  };
}

describe("makeBadPatch", () => {
  it("gives the same output for the same check id", () => {
    expect(makeBadPatch("ci")).toBe(makeBadPatch("ci"));
  });

  it("never gives an empty body", () => {
    expect(makeBadPatch("ci").length).toBeGreaterThan(0);
  });

  it("is deterministic for each check id", () => {
    const a = [makeBadPatch("ci"), makeBadPatch("lint"), makeBadPatch("ci"), makeBadPatch("lint")];
    expect(a[0]).toBe(a[2]);
    expect(a[1]).toBe(a[3]);
  });
});

describe("dueForProbe", () => {
  const now = 1_000_000;
  const day = 86_400_000;

  it("is due when the workflow changed, even after a recent run", () => {
    expect(dueForProbe({ lastRunMs: now - 1_000, nowMs: now, intervalMs: day, workflowChanged: true })).toBe(true);
  });

  it("is due when there is no last run", () => {
    expect(dueForProbe({ lastRunMs: null, nowMs: now, intervalMs: day, workflowChanged: false })).toBe(true);
  });

  it("is due when the elapsed time reaches the interval", () => {
    expect(dueForProbe({ lastRunMs: now - day, nowMs: now, intervalMs: day, workflowChanged: false })).toBe(true);
  });

  it("is due when the elapsed time is more than the interval", () => {
    expect(dueForProbe({ lastRunMs: now - day - 1, nowMs: now, intervalMs: day, workflowChanged: false })).toBe(true);
  });

  it("is not due when the last run is recent and nothing changed", () => {
    expect(dueForProbe({ lastRunMs: now - 1_000, nowMs: now, intervalMs: day, workflowChanged: false })).toBe(false);
  });
});

describe("probePassed", () => {
  it("passes when CI rejected the known-bad patch", () => {
    expect(probePassed({ checkId: "ci", rejected: true, detail: "" })).toBe(true);
  });

  it("fails when CI did not reject the patch", () => {
    expect(probePassed({ checkId: "ci", rejected: false, detail: "" })).toBe(false);
  });
});

describe("createProbeRunner.runOnce", () => {
  it("runs one probe per required id when the gate is ok, and reacts to nothing", async () => {
    const gate = fakeGate(okVerdict());
    const d = deps({ gate });
    const out = await createProbeRunner(d).runOnce();
    expect(gate.calls).toBe(1);
    expect(d.recorder.sent).toEqual(REQUIRED);
    expect(d.recorder.alerts).toEqual([]);
    expect(d.recorder.stops).toEqual([]);
    expect(out.reacted).toBe(false);
    expect(out.verdict).toEqual(okVerdict());
    expect(out.probes).toEqual([okProbe("ci"), okProbe("lint")]);
  });

  it("reacts when a check in the verdict is not ok", async () => {
    const p = ports({ ci: okProbe("ci"), lint: okProbe("lint") });
    const d = deps({ gate: fakeGate(badVerdict()), sendProbe: p.sendProbe, alert: p.alert, stopAutoMerge: p.stopAutoMerge });
    const out = await createProbeRunner(d).runOnce();
    expect(out.reacted).toBe(true);
    expect(p.recorder.alerts).toHaveLength(1);
    expect(p.recorder.alerts[0]!.length).toBeGreaterThan(0);
    expect(p.recorder.stops).toEqual(p.recorder.alerts);
    expect(p.recorder.sent).toEqual(REQUIRED);
  });

  it("reacts when a probe is not rejected", async () => {
    const p = ports({ ci: okProbe("ci"), lint: badProbe("lint") });
    const d = deps({ sendProbe: p.sendProbe, alert: p.alert, stopAutoMerge: p.stopAutoMerge });
    const out = await createProbeRunner(d).runOnce();
    expect(out.reacted).toBe(true);
    expect(p.recorder.alerts).toHaveLength(1);
    expect(p.recorder.stops).toEqual(p.recorder.alerts);
    expect(p.recorder.sent).toEqual(REQUIRED);
  });

  it("turns a probe that could not run into a failure and does not throw", async () => {
    const p = ports({ ci: okProbe("ci"), lint: okProbe("lint") }, ["lint"]);
    const d = deps({ sendProbe: p.sendProbe, alert: p.alert, stopAutoMerge: p.stopAutoMerge });
    const out = await createProbeRunner(d).runOnce();
    expect(out.reacted).toBe(true);
    expect(out.probes).toEqual([
      okProbe("ci"),
      { checkId: "lint", rejected: false, detail: "the probe could not run" },
    ]);
    expect(p.recorder.alerts).toHaveLength(1);
    expect(p.recorder.stops).toEqual(p.recorder.alerts);
    expect(p.recorder.sent).toEqual(REQUIRED);
  });
});