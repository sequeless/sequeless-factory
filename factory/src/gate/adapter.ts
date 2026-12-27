// The read-only gate adapter. It reads GitHub with GET requests only, builds the facts,
// calls the three rules through `deps.rules` and combines their checks. It never throws:
// a failed read gives one "gate-error" check. It imports contract.ts and nothing else.
import {
  combineChecks,
  type BranchProtectionFacts,
  type Gate,
  type GateRules,
  type GateVerdict,
  type WorkflowUse,
} from "./contract";

export interface GateAdapterDeps {
  /** Injected in tests. Resolves for each HTTP status. Never logs. */
  fetchImpl: (url: string, init?: { headers?: Record<string, string> }) =>
    Promise<{ status: number; text(): Promise<string> }>;
  owner: string;
  repo: string;
  branch: string;
  /** The check contexts that the build item must pass, from the spec or the settings. */
  required: readonly string[];
  rules: GateRules;
}

const PROTECTION_STEP = "read branch protection";
const WORKFLOWS_DIR = ".github/workflows";
const WORKFLOWS_STEP = `read ${WORKFLOWS_DIR}`;
const USES_TOKEN = "uses:";
const MERGE_METHODS = [
  ["merge", "allow_merge_commit"],
  ["squash", "allow_squash_merge"],
  ["rebase", "allow_rebase_merge"],
] as const;

/** A read that gave no usable data. The message holds only the step and a fixed reason. */
class ReadFailure extends Error {
  constructor(step: string, reason: string) {
    super(`${step} failed: ${reason}`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Build the branch protection facts from the standard fields of the protection JSON. */
function protectionFacts(json: unknown): BranchProtectionFacts {
  if (!isRecord(json)) throw new ReadFailure(PROTECTION_STEP, "response is not a JSON object");
  const statusChecks = json.required_status_checks;
  const contexts = isRecord(statusChecks) ? statusChecks.contexts : undefined;
  const reviews = json.required_pull_request_reviews;
  return {
    requiredChecks: Array.isArray(contexts)
      ? contexts.filter((c): c is string => typeof c === "string")
      : [],
    allowedMergeMethods: MERGE_METHODS.filter(([, flag]) => json[flag] === true).map(
      ([method]) => method,
    ),
    requiresApprovingReview: reviews !== undefined && reviews !== null,
  };
}

/**
 * Scan one workflow file line by line for the first `uses:` token of each line.
 * The token is split at its last "@". A token with no "@" gets an empty ref, which fails the pins rule.
 */
function scanUses(path: string, text: string): WorkflowUse[] {
  const uses: WorkflowUse[] = [];
  for (const line of text.split("\n")) {
    const at = line.indexOf(USES_TOKEN);
    if (at === -1) continue;
    const token = line.slice(at + USES_TOKEN.length).trim().split(/\s+/, 1)[0] ?? "";
    if (token === "") continue;
    const sep = token.lastIndexOf("@");
    uses.push({
      path,
      repo: sep === -1 ? token : token.slice(0, sep),
      ref: sep === -1 ? "" : token.slice(sep + 1),
    });
  }
  return uses;
}

/** The gate adapter. `inspect()` sends GET requests only, and it never throws. */
export function createGateAdapter(deps: GateAdapterDeps): Gate {
  const repoUrl = `https://api.github.com/repos/${encodeURIComponent(deps.owner)}/${encodeURIComponent(deps.repo)}`;

  /** One GET. A transport error or a non-2xx status throws a ReadFailure. The body is not read on failure. */
  async function readText(step: string, url: string): Promise<string> {
    let res: { status: number; text(): Promise<string> };
    try {
      res = await deps.fetchImpl(url);
    } catch {
      throw new ReadFailure(step, "request did not complete");
    }
    if (res.status < 200 || res.status > 299) throw new ReadFailure(step, `HTTP ${res.status}`);
    try {
      return await res.text();
    } catch {
      throw new ReadFailure(step, "response could not be read");
    }
  }

  async function readJson(step: string, url: string): Promise<unknown> {
    const text = await readText(step, url);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new ReadFailure(step, "response is not valid JSON");
    }
  }

  return {
    async inspect(): Promise<GateVerdict> {
      try {
        const protectionUrl = `${repoUrl}/branches/${encodeURIComponent(deps.branch)}/protection`;
        const facts = protectionFacts(await readJson(PROTECTION_STEP, protectionUrl));

        const listing = await readJson(WORKFLOWS_STEP, `${repoUrl}/contents/${WORKFLOWS_DIR}`);
        if (!Array.isArray(listing)) throw new ReadFailure(WORKFLOWS_STEP, "response is not a JSON list");

        const uses: WorkflowUse[] = [];
        for (const entry of listing) {
          if (!isRecord(entry)) continue;
          const name = entry.name;
          if (typeof name !== "string" || !(name.endsWith(".yml") || name.endsWith(".yaml"))) continue;
          const path = `${WORKFLOWS_DIR}/${name}`;
          const step = `read ${path}`;
          const downloadUrl = entry.download_url;
          if (typeof downloadUrl !== "string") throw new ReadFailure(step, "no download URL");
          uses.push(...scanUses(path, await readText(step, downloadUrl)));
        }

        const bp = deps.rules.branchProtection(facts, deps.required);
        const pins = deps.rules.workflowPins(uses);
        const review = deps.rules.reviewSetting(facts);
        return combineChecks([bp, pins, review]);
      } catch (err) {
        const detail = err instanceof ReadFailure ? err.message : "inspect failed: unexpected error";
        return combineChecks([{ id: "gate-error", ok: false, detail }]);
      }
    },
  };
}
