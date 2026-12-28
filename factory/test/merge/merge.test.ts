import { describe, expect, it, vi } from "vitest";
import { canTransition, canTransitionAll, ITEM_STATES, S1_TRANSITIONS, S3_TRANSITIONS } from "../../src/core/states";
import {
  gateDecision,
  recordMerged,
  recordRevert,
  readyUp,
  shouldEnableAutoMerge,
  type MergeActions,
} from "../../src/merge";

describe("S3 transitions", () => {
  it("lists exactly the eight S3 edges", () => {
    expect([...S3_TRANSITIONS].sort().map(([a, b]) => `${a}>${b}`)).toEqual(
      [
        "build>blocked",
        "build>gates",
        "build>queued_for_build",
        "gates>blocked",
        "gates>ready",
        "queued_for_build>build",
        "ready>blocked",
        "ready>merged",
      ].sort(),
    );
  });

  it("accepts the S1 and S3 edges and no other pair", () => {
    const allowed = new Set(
      [...S1_TRANSITIONS, ...S3_TRANSITIONS].map(([a, b]) => `${a}>${b}`),
    );
    for (const a of ITEM_STATES)
      for (const b of ITEM_STATES) expect(canTransitionAll(a, b)).toBe(allowed.has(`${a}>${b}`));
  });

  it("keeps canTransition S1-only", () => {
    expect(canTransition("queued_for_build", "build")).toBe(false);
    expect(canTransition("build", "gates")).toBe(false);
    expect(canTransition("ready", "merged")).toBe(false);
    expect(canTransition("queued", "spec")).toBe(true);
  });
});

describe("gateDecision", () => {
  it("gives ready only when CI, the code commit and the review all pass", () => {
    expect(gateDecision({ ciPassed: true, codeCommitOk: true, reviewOk: true })).toBe("ready");
    expect(gateDecision({ ciPassed: false, codeCommitOk: true, reviewOk: true })).toBe("blocked");
    expect(gateDecision({ ciPassed: true, codeCommitOk: false, reviewOk: true })).toBe("blocked");
    expect(gateDecision({ ciPassed: true, codeCommitOk: true, reviewOk: false })).toBe("blocked");
    expect(gateDecision({ ciPassed: false, codeCommitOk: false, reviewOk: false })).toBe("blocked");
  });
});

describe("shouldEnableAutoMerge", () => {
  it("is true only for ready", () => {
    for (const s of ITEM_STATES) expect(shouldEnableAutoMerge(s)).toBe(s === "ready");
  });
});

describe("readyUp", () => {
  it("marks ready before enabling auto-merge, once each", async () => {
    const calls: string[] = [];
    const actions: MergeActions = {
      async markReady(pr) {
        calls.push(`markReady:${pr}`);
      },
      async enableAutoMerge(pr) {
        calls.push(`enableAutoMerge:${pr}`);
      },
    };
    await readyUp(actions, 42);
    expect(calls).toEqual(["markReady:42", "enableAutoMerge:42"]);
  });

  it("does not enable auto-merge when marking ready fails", async () => {
    const enableAutoMerge = vi.fn(async () => undefined);
    const actions: MergeActions = {
      async markReady() {
        throw new Error("github refused");
      },
      enableAutoMerge,
    };
    await expect(readyUp(actions, 42)).rejects.toThrow("github refused");
    expect(enableAutoMerge).not.toHaveBeenCalled();
  });
});

describe("merge records", () => {
  it("records a merge with its auto-merge state", () => {
    expect(recordMerged("r#1", 42, true)).toEqual({
      itemId: "r#1",
      prNumber: 42,
      result: "merged",
      autoMergeEnabled: true,
    });
  });

  it("turns a revert into a new record with auto-merge off, input unchanged", () => {
    const merged = recordMerged("r#1", 42, true);
    const frozen = Object.freeze(merged);
    const reverted = recordRevert(frozen);
    expect(reverted).toEqual({ itemId: "r#1", prNumber: 42, result: "reverted", autoMergeEnabled: false });
    expect(reverted).not.toBe(merged);
    expect(merged).toEqual({ itemId: "r#1", prNumber: 42, result: "merged", autoMergeEnabled: true });
  });
});
