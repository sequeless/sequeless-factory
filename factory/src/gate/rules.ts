import type { BranchProtectionFacts, GateCheck, WorkflowUse } from "./contract";

/** A full commit SHA: exactly 40 lowercase hex characters. A tag or a branch name never matches. */
const COMMIT_SHA = /^[0-9a-f]{40}$/;

/**
 * Branch protection passes when every name in `required` is a required check and rebase merges
 * are allowed. A failed check names each missing check and a missing rebase setting.
 */
export function branchProtection(facts: BranchProtectionFacts, required: readonly string[]): GateCheck {
  const present = new Set(facts.requiredChecks);
  const missing = Array.from(new Set(required)).filter((name) => !present.has(name));

  const problems: string[] = [];
  if (missing.length > 0) problems.push(`missing required checks: ${missing.join(", ")}`);
  if (!facts.allowedMergeMethods.includes("rebase")) problems.push("rebase merges are not allowed");

  if (problems.length === 0) return { id: "branch-protection", ok: true, detail: "" };
  return {
    id: "branch-protection",
    ok: false,
    detail: `Branch protection fails: ${problems.join("; ")}.`,
  };
}

/**
 * Every workflow `uses:` ref must be a full commit SHA, so a moved tag or branch cannot change the
 * code that runs. An empty list passes. A failed check names each offending path and ref.
 */
export function workflowPins(uses: readonly WorkflowUse[]): GateCheck {
  const unpinned = uses.filter((use) => !COMMIT_SHA.test(use.ref));
  if (unpinned.length === 0) return { id: "workflow-pins", ok: true, detail: "" };

  const named = unpinned.map((use) => `${use.path} (ref ${use.ref})`).join("; ");
  return {
    id: "workflow-pins",
    ok: false,
    detail: `Workflow refs are not pinned to a commit SHA: ${named}.`,
  };
}

/**
 * An approving review must not be required, because a required review stops auto-merge from ever
 * starting.
 */
export function reviewSetting(facts: BranchProtectionFacts): GateCheck {
  if (!facts.requiresApprovingReview) return { id: "review-setting", ok: true, detail: "" };
  return {
    id: "review-setting",
    ok: false,
    detail: "An approving review is required, so auto-merge can never start.",
  };
}
