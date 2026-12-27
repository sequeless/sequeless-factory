// The S2 gate contract. Shared types for the gate checks that judge the work.
// Pure data and one port. No credential, no network, no GitHub text is trusted here.
// GATE-1 (pure rules), GATE-2 (read-only adapter) and GATE-3 (probes and reactions)
// build on these types only. They never import each other.

/** One named inspection of the target repository. */
export interface GateCheck {
  /** A stable id, for example "branch-protection", "workflow-pins", "review-setting". */
  id: string;
  /** True only when the inspection passed. */
  ok: boolean;
  /** Plain text that explains the result. It never holds a secret or a token. */
  detail: string;
}

/** The result of one full gate inspection. `ok` holds only when every check is `ok`. */
export interface GateVerdict {
  ok: boolean;
  checks: readonly GateCheck[];
}

/** Raw branch protection facts, read from GitHub with read access only. */
export interface BranchProtectionFacts {
  /** The context names of the required status checks. */
  requiredChecks: readonly string[];
  /** The merge methods that GitHub allows on the branch. */
  allowedMergeMethods: readonly string[];
  /** True when an approving review is required before merge. */
  requiresApprovingReview: boolean;
}

/** One `uses:` reference in a workflow file of the target repository. */
export interface WorkflowUse {
  /** The path of the workflow file, for example ".github/workflows/ci.yml". */
  path: string;
  /** The called repository, for example "sequeless/sequeless-build". */
  repo: string;
  /** The ref exactly as written, for example "workflows-v0.1.5" or a 40-hex SHA. */
  ref: string;
}

/** One known-bad probe and its result. A `rejected` probe is the pass. */
export interface ProbeResult {
  /** The id of the check that this probe targets. */
  checkId: string;
  /** True when CI rejected the known-bad patch. This is the pass. */
  rejected: boolean;
  /** Plain text detail. */
  detail: string;
}

/** The gate port. The implementation reads GitHub only; it changes nothing there. */
export interface Gate {
  /** Inspect the target repository once and give one verdict. */
  inspect(): Promise<GateVerdict>;
}

/**
 * Pure rules that turn raw facts into one check each. GATE-1 implements this port.
 * GATE-2 consumes it through its dependencies, so the two items never share a file.
 * Each rule is a pure function of its input: no network, no clock, no state.
 */
export interface GateRules {
  /**
   * Check that branch protection on the target branch requires every check in
   * `required` and permits rebase merges. The check id is "branch-protection".
   */
  branchProtection(facts: BranchProtectionFacts, required: readonly string[]): GateCheck;
  /**
   * Check that every workflow `uses:` ref is a full 40-hex commit SHA. A movable
   * tag or branch name fails. The check id is "workflow-pins".
   */
  workflowPins(uses: readonly WorkflowUse[]): GateCheck;
  /**
   * Check that an approving review is NOT required, because a required review
   * stops auto-merge from ever starting. The check id is "review-setting".
   */
  reviewSetting(facts: BranchProtectionFacts): GateCheck;
}

/** Combine checks into one verdict. `ok` holds only when every check is `ok`. */
export function combineChecks(checks: readonly GateCheck[]): GateVerdict {
  return { ok: checks.every((c) => c.ok), checks };
}