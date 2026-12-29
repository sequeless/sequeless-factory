// KIND-1: the spec validator accepts the formal kinds `jml` and `tla` (S5).
// In-memory doubles only: no network, no GitHub, no Docker.
import { describe, expect, it } from "vitest";
import { specPrompt, validateSpecFiles } from "../../src/orchestrator/spec";
import type { FileChange } from "../../src/ports";

function readmeWithChecks(checks: string): FileChange {
  return {
    path: "docs/specs/demo/README.md",
    content: ["# Spec demo", "", "```yaml", "slice: demo", "door: two-way", "checks:", checks, "```", ""].join("\n"),
  };
}

const testCheck = '  - id: DEMO-A1\n    says: "It works."\n    kind: test\n    targets: [factory/test/demo.test.ts]';
const jmlCheck = '  - id: DEMO-A2\n    says: "The method is correct for all permitted inputs."\n    kind: jml\n    targets: [docs/specs/demo/formal/Check.jml]';
const tlaCheck = '  - id: DEMO-A3\n    says: "The design is safe for each order of events."\n    kind: tla\n    targets: [docs/specs/demo/formal/Check.tla]';

describe("validateSpecFiles: formal kinds (KIND-1)", () => {
  it("accepts a spec whose checks use the kind jml next to a test", () => {
    expect(validateSpecFiles([readmeWithChecks(`${testCheck}\n${jmlCheck}`)])).toEqual([]);
  });

  it("accepts a spec whose checks use the kind tla next to a test", () => {
    expect(validateSpecFiles([readmeWithChecks(`${testCheck}\n${tlaCheck}`)])).toEqual([]);
  });

  it("accepts a spec whose checks use both jml and tla next to a test", () => {
    expect(validateSpecFiles([readmeWithChecks(`${testCheck}\n${jmlCheck}\n${tlaCheck}`)])).toEqual([]);
  });

  it("still rejects an unknown kind", () => {
    const bogus = testCheck.replace("kind: test", "kind: bogus");
    expect(validateSpecFiles([readmeWithChecks(bogus)])).toContain("a check has an unknown kind");
  });

  it("still rejects a spec with only formal checks and no kind: test", () => {
    expect(validateSpecFiles([readmeWithChecks(`${jmlCheck}\n${tlaCheck}`)])).toContain(
      "no check with kind: test",
    );
  });
});

describe("specPrompt (KIND-1)", () => {
  it("names the kinds as test, owner, jml or tla", () => {
    const prompt = specPrompt({ id: "demo", title: "Title", body: "Body" }, "sequeless/sequeless-prototype");
    expect(prompt).toContain("kind (test, owner, jml or tla)");
  });
});
