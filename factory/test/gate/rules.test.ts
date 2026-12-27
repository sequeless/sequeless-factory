import { describe, expect, it } from "vitest";
import { branchProtection, reviewSetting, workflowPins } from "../../src/gate/rules";

const SHA = "0123456789abcdef0123456789abcdef01234567";

describe("branchProtection", () => {
  it("passes when every required check is present and rebase is allowed", () => {
    const check = branchProtection(
      { requiredChecks: ["build / maven", "door-gate"], allowedMergeMethods: ["rebase"], requiresApprovingReview: false },
      ["build / maven", "door-gate"],
    );
    expect(check.id).toBe("branch-protection");
    expect(check.ok).toBe(true);
  });

  it("fails when a required check is absent", () => {
    const check = branchProtection(
      { requiredChecks: ["build / maven"], allowedMergeMethods: ["rebase"], requiresApprovingReview: false },
      ["build / maven", "door-gate"],
    );
    expect(check.id).toBe("branch-protection");
    expect(check.ok).toBe(false);
  });

  it("fails when rebase is not in allowedMergeMethods", () => {
    const check = branchProtection(
      { requiredChecks: ["build / maven"], allowedMergeMethods: ["merge", "squash"], requiresApprovingReview: false },
      ["build / maven"],
    );
    expect(check.ok).toBe(false);
  });

  it("fails when a required check is absent and rebase is not allowed", () => {
    const check = branchProtection(
      { requiredChecks: [], allowedMergeMethods: ["squash"], requiresApprovingReview: false },
      ["build / maven"],
    );
    expect(check.ok).toBe(false);
  });

  it("passes with an empty required list when rebase is allowed", () => {
    const check = branchProtection(
      { requiredChecks: ["build / maven"], allowedMergeMethods: ["rebase"], requiresApprovingReview: false },
      [],
    );
    expect(check.ok).toBe(true);
  });

  it("names the missing check in the detail on failure", () => {
    const check = branchProtection(
      { requiredChecks: ["build / maven"], allowedMergeMethods: ["rebase"], requiresApprovingReview: false },
      ["build / maven", "door-gate"],
    );
    expect(check.detail.length).toBeGreaterThan(0);
    expect(check.detail).toContain("door-gate");
  });

  it("gives an empty or absent detail when the check passes", () => {
    const check = branchProtection(
      { requiredChecks: ["build / maven"], allowedMergeMethods: ["rebase"], requiresApprovingReview: false },
      ["build / maven"],
    );
    expect(check.detail ?? "").toBe("");
  });
});

describe("workflowPins", () => {
  it("passes with one 40-hex SHA ref", () => {
    const check = workflowPins([{ path: ".github/workflows/ci.yml", repo: "sequeless/sequeless-build", ref: SHA }]);
    expect(check.id).toBe("workflow-pins");
    expect(check.ok).toBe(true);
  });

  it("passes with several SHA refs", () => {
    const check = workflowPins([
      { path: ".github/workflows/ci.yml", repo: "sequeless/sequeless-build", ref: SHA },
      { path: ".github/workflows/release.yml", repo: "sequeless/sequeless-build", ref: SHA },
    ]);
    expect(check.ok).toBe(true);
  });

  it("passes with an empty uses list", () => {
    const check = workflowPins([]);
    expect(check.ok).toBe(true);
  });

  it("fails with a movable tag ref", () => {
    const check = workflowPins([{ path: ".github/workflows/ci.yml", repo: "sequeless/sequeless-build", ref: "workflows-v0.1.5" }]);
    expect(check.ok).toBe(false);
    expect(check.detail).toContain(".github/workflows/ci.yml");
  });

  it("fails with a branch name ref", () => {
    const check = workflowPins([{ path: ".github/workflows/ci.yml", repo: "sequeless/sequeless-build", ref: "main" }]);
    expect(check.ok).toBe(false);
    expect(check.detail).toContain(".github/workflows/ci.yml");
  });

  it("fails when one of several uses is bad and names the offending path", () => {
    const check = workflowPins([
      { path: ".github/workflows/ci.yml", repo: "sequeless/sequeless-build", ref: SHA },
      { path: ".github/workflows/deploy.yml", repo: "sequeless/sequeless-build", ref: "workflows-v0.1.5" },
    ]);
    expect(check.ok).toBe(false);
    expect(check.detail).toContain(".github/workflows/deploy.yml");
  });

  it("gives an empty or absent detail when the check passes", () => {
    const check = workflowPins([{ path: ".github/workflows/ci.yml", repo: "sequeless/sequeless-build", ref: SHA }]);
    expect(check.detail ?? "").toBe("");
  });
});

describe("reviewSetting", () => {
  it("passes when an approving review is not required", () => {
    const check = reviewSetting({ requiredChecks: ["build / maven"], allowedMergeMethods: ["rebase"], requiresApprovingReview: false });
    expect(check.id).toBe("review-setting");
    expect(check.ok).toBe(true);
  });

  it("fails when an approving review is required", () => {
    const check = reviewSetting({ requiredChecks: ["build / maven"], allowedMergeMethods: ["rebase"], requiresApprovingReview: true });
    expect(check.id).toBe("review-setting");
    expect(check.ok).toBe(false);
  });

  it("gives a non-empty detail on failure", () => {
    const check = reviewSetting({ requiredChecks: [], allowedMergeMethods: [], requiresApprovingReview: true });
    expect(check.detail.length).toBeGreaterThan(0);
  });
});