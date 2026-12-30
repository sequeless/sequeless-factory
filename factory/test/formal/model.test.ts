// MODEL-1: structural tests for the TLA+ model of the item state machine and
// the auto-merge decision. TLC does not run here (no Docker); these tests prove
// the artifacts exist and encode the door rule. FORMAL-1 runs TLC live.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (name: string): string =>
  readFileSync(new URL(`../../formal/${name}`, import.meta.url), "utf8");

const MASTER_STATES = new Set([
  "queued",
  "spec",
  "awaiting_signature",
  "queued_for_build",
  "build",
  "gates",
  "ready",
  "blocked",
  "merged",
]);

describe("FactoryState.tla", () => {
  it("defines Init, Next and a Safety property over the decision variables", () => {
    const model = read("FactoryState.tla");
    expect(model).toContain("VARIABLES state, specTwoWay, codeTwoWay, autoMergeOn");
    expect(model).toContain("Init ==");
    expect(model).toContain("Next ==");
    expect(model).toContain("Safety ==");
  });

  it("names only states from the master spec's state table", () => {
    const model = read("FactoryState.tla");
    const named = [...model.matchAll(/state = "([^"]+)"/g)].map((m) => m[1]!);
    const inSet = [...model.matchAll(/state \\in \{([^}]+)\}/g)]
      .flatMap((m) => (m[1] ?? "").split(",").map((s) => s.trim().replaceAll('"', "")));
    const all = [...new Set([...named, ...inSet])];
    expect(all.length).toBeGreaterThan(0);
    for (const name of all) expect(MASTER_STATES.has(name)).toBe(true);
    for (const required of ["queued", "spec", "queued_for_build", "build", "ready", "merged"]) {
      expect(all).toContain(required);
    }
  });

  it("guards the auto-merge enable with both two-way flags", () => {
    const model = read("FactoryState.tla");
    expect(model).toContain("autoMergeOn' = (specTwoWay /\\ codeTwoWay)");
    expect(model).toContain("(autoMergeOn => (specTwoWay /\\ codeTwoWay))");
  });
});

describe("FactoryStateBroken.tla", () => {
  it("enables auto-merge unconditionally, so the Safety property fails", () => {
    const model = read("FactoryStateBroken.tla");
    expect(model).toContain("autoMergeOn' = TRUE");
    expect(model).not.toContain("autoMergeOn' = (specTwoWay");
    expect(model).toContain("(autoMergeOn => (specTwoWay /\\ codeTwoWay))");
  });
});

describe("TLC configs", () => {
  it.each(["FactoryState.cfg", "FactoryStateBroken.cfg"])("%s names its specification and invariant", (name) => {
    const cfg = read(name);
    expect(cfg).toContain("SPECIFICATION Spec");
    expect(cfg).toContain("INVARIANTS Safety");
  });
});
