import { describe, expect, it } from "vitest";
import { createGateAdapter } from "../../src/gate/adapter";
import {
  combineChecks,
  type GateCheck,
  type GateRules,
} from "../../src/gate/contract";

// ---------------------------------------------------------------------------
// A small fake of GitHub. No network. It knows only the routes in GATE-2.md.
// ---------------------------------------------------------------------------

const OWNER = "sequeless";
const REPO = "sequeless-prototype";
const BRANCH = "main";
const SHA = "0123456789abcdef0123456789abcdef01234567";

const PROTECTION_URL = `https://api.github.com/repos/${OWNER}/${REPO}/branches/${BRANCH}/protection`;
const WORKFLOWS_URL = `https://api.github.com/repos/${OWNER}/${REPO}/contents/.github/workflows`;
const RAW_CI = `https://raw.githubusercontent.com/${OWNER}/${REPO}/${SHA}/.github/workflows/ci.yml`;
const RAW_RELEASE = `https://raw.githubusercontent.com/${OWNER}/${REPO}/${SHA}/.github/workflows/release.yaml`;
const RAW_NOTES = `https://raw.githubusercontent.com/${OWNER}/${REPO}/${SHA}/.github/workflows/notes.txt`;

const PROTECTION_JSON = JSON.stringify({
  required_status_checks: { contexts: ["build / maven", "gate"] },
  allow_merge_commit: false,
  allow_squash_merge: false,
  allow_rebase_merge: true,
  required_pull_request_reviews: { dismiss_stale_reviews: true },
});

const WORKFLOWS_JSON = JSON.stringify([
  { name: "ci.yml", download_url: RAW_CI },
  { name: "release.yaml", download_url: RAW_RELEASE },
  { name: "notes.txt", download_url: RAW_NOTES },
]);

const CI_YAML = [
  "name: CI",
  "on: push",
  "jobs:",
  "  build:",
  `    uses: sequeless/sequeless-build@${SHA}`,
  "  lint:",
  "    uses: sequeless/sequeless-build@workflows-v0.1.5",
].join("\n");

const RELEASE_YAML = [
  "name: Release",
  "jobs:",
  "  ship:",
  `    uses: sequeless/sequeless-build@${SHA}`,
].join("\n");

const EXPECTED_FACTS = {
  requiredChecks: ["build / maven", "gate"],
  allowedMergeMethods: ["rebase"],
  requiresApprovingReview: true,
};

const EXPECTED_USES = [
  { path: ".github/workflows/ci.yml", repo: "sequeless/sequeless-build", ref: SHA },
  { path: ".github/workflows/ci.yml", repo: "sequeless/sequeless-build", ref: "workflows-v0.1.5" },
  { path: ".github/workflows/release.yaml", repo: "sequeless/sequeless-build", ref: SHA },
];

type FetchInit = { headers?: Record<string, string>; method?: string };
type Route = { status: number; text: string } | "throw";
type Recorded = { url: string; init: FetchInit | undefined };

/** A fake fetchImpl. It records every URL and init, and gives canned results. */
function createFakeFetch(routes: Record<string, Route>) {
  const calls: Recorded[] = [];
  const fetchImpl = async (url: string, init?: { headers?: Record<string, string> }) => {
    calls.push({ url, init });
    const route = routes[url];
    if (route === "throw") throw new Error("network down");
    if (route === undefined) throw new Error(`fake fetch: unhandled ${url}`);
    return { status: route.status, text: async () => route.text };
  };
  return { fetchImpl, calls };
}

type Fake = ReturnType<typeof createFakeFetch>;

/** A fake rules object. It records its calls and gives fixed checks. */
function createFakeRules() {
  const checks = {
    branchProtection: { id: "branch-protection", ok: true, detail: "protection is ok" },
    workflowPins: { id: "workflow-pins", ok: false, detail: "one ref is a movable tag" },
    reviewSetting: { id: "review-setting", ok: true, detail: "no review is required" },
  } as const;
  const calls: {
    branchProtection: { facts: unknown; required: unknown }[];
    workflowPins: unknown[];
    reviewSetting: unknown[];
  } = { branchProtection: [], workflowPins: [], reviewSetting: [] };
  const rules: GateRules = {
    branchProtection(facts, required) {
      calls.branchProtection.push({ facts, required });
      return checks.branchProtection;
    },
    workflowPins(uses) {
      calls.workflowPins.push(uses);
      return checks.workflowPins;
    },
    reviewSetting(facts) {
      calls.reviewSetting.push(facts);
      return checks.reviewSetting;
    },
  };
  return { rules, calls, checks };
}

function happyRoutes() {
  return {
    [PROTECTION_URL]: { status: 200, text: PROTECTION_JSON },
    [WORKFLOWS_URL]: { status: 200, text: WORKFLOWS_JSON },
    [RAW_CI]: { status: 200, text: CI_YAML },
    [RAW_RELEASE]: { status: 200, text: RELEASE_YAML },
  };
}

function makeAdapter(fake: Fake, rules: GateRules) {
  return createGateAdapter({
    fetchImpl: fake.fetchImpl,
    owner: OWNER,
    repo: REPO,
    branch: BRANCH,
    required: ["build / maven", "gate"],
    rules,
  });
}

// ---------------------------------------------------------------------------
// GATE-2-A1: the happy path
// ---------------------------------------------------------------------------

describe("createGateAdapter inspect", () => {
  it("reads protection then workflows, builds the facts and combines the three rule results", async () => {
    const fake = createFakeFetch(happyRoutes());
    const { rules, calls, checks } = createFakeRules();
    const gate = makeAdapter(fake, rules);

    const verdict = await gate.inspect();

    // The endpoints come in order: protection first, then the workflow files.
    expect(fake.calls.map((c) => c.url)).toEqual([PROTECTION_URL, WORKFLOWS_URL, RAW_CI, RAW_RELEASE]);

    // The rules get the exact facts, the required list and the uses.
    expect(calls.branchProtection).toHaveLength(1);
    expect(calls.branchProtection[0]!.facts).toEqual(EXPECTED_FACTS);
    expect(calls.branchProtection[0]!.required).toEqual(["build / maven", "gate"]);
    expect(calls.workflowPins).toEqual([EXPECTED_USES]);
    expect(calls.reviewSetting).toEqual([EXPECTED_FACTS]);

    // The verdict is the combination of the three rule results.
    expect(verdict).toEqual(combineChecks([checks.branchProtection, checks.workflowPins, checks.reviewSetting]));
    expect(verdict.ok).toBe(false); // one rule gives a failing check
    expect(verdict.checks).toHaveLength(3);
  });

  it("skips a workflow directory entry that is not .yml or .yaml", async () => {
    const fake = createFakeFetch(happyRoutes());
    const { rules, calls } = createFakeRules();
    const gate = makeAdapter(fake, rules);

    await gate.inspect();

    // notes.txt is never requested, and gives no use.
    expect(fake.calls.map((c) => c.url)).not.toContain(RAW_NOTES);
    expect(calls.workflowPins).toEqual([EXPECTED_USES]);
  });

  // -------------------------------------------------------------------------
  // Failure paths: the adapter never throws.
  // -------------------------------------------------------------------------

  it("gives one gate-error check and does not throw when the protection request is not 2xx", async () => {
    const fake = createFakeFetch({
      [PROTECTION_URL]: { status: 403, text: '{"message":"Forbidden"}' },
      [WORKFLOWS_URL]: { status: 200, text: WORKFLOWS_JSON },
    });
    const { rules, calls } = createFakeRules();
    const gate = makeAdapter(fake, rules);

    const verdict = await gate.inspect();

    expect(verdict.ok).toBe(false);
    expect(verdict.checks).toHaveLength(1);
    const only: GateCheck = verdict.checks[0]!;
    expect(only.id).toBe("gate-error");
    expect(only.ok).toBe(false);
    expect(only.detail.length).toBeGreaterThan(0);
    expect(calls.workflowPins).toHaveLength(0); // no rule runs after the failure
  });

  it("gives one gate-error check and does not throw when fetchImpl throws", async () => {
    const fake = createFakeFetch({ [PROTECTION_URL]: "throw" });
    const { rules } = createFakeRules();
    const gate = makeAdapter(fake, rules);

    const verdict = await gate.inspect();

    expect(verdict.ok).toBe(false);
    expect(verdict.checks).toHaveLength(1);
    expect(verdict.checks[0]!.id).toBe("gate-error");
    expect(verdict.checks[0]!.ok).toBe(false);
    expect(verdict.checks[0]!.detail.length).toBeGreaterThan(0);
  });

  // -------------------------------------------------------------------------
  // Limits: read-only, and no credential in a text.
  // -------------------------------------------------------------------------

  it("uses only GET methods: the recorded init holds method GET or none", async () => {
    const fake = createFakeFetch(happyRoutes());
    const { rules } = createFakeRules();
    const gate = makeAdapter(fake, rules);

    await gate.inspect();

    expect(fake.calls.length).toBeGreaterThan(0);
    for (const call of fake.calls) {
      expect(call.init?.method ?? "GET").toBe("GET");
    }
  });

  it("never puts a token or a header value in the detail text", async () => {
    const SECRET = "ghp_FakeTokenValue123";
    // The transport adds the credential header. The adapter must keep it out of every text.
    const inner = createFakeFetch({ [PROTECTION_URL]: { status: 403, text: "Forbidden" } });
    const fetchImpl = async (url: string, init?: { headers?: Record<string, string> }) =>
      inner.fetchImpl(url, {
        ...init,
        headers: { ...(init?.headers ?? {}), Authorization: `Bearer ${SECRET}` },
      });
    const { rules } = createFakeRules();
    const gate = createGateAdapter({
      fetchImpl,
      owner: OWNER,
      repo: REPO,
      branch: BRANCH,
      required: ["build / maven"],
      rules,
    });

    const verdict = await gate.inspect();

    expect(verdict.checks[0]!.id).toBe("gate-error");
    const text = JSON.stringify(verdict);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("Bearer");
    expect(text).not.toContain("Authorization");
  });
});