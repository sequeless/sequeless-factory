import { describe, expect, it } from "vitest";
import { checkCodeCommit } from "../../src/code/rules";

const SPEC_PATHS = [
  "docs/specs/demo/README.md",
  "factory/test/demo.test.ts",
];

describe("checkCodeCommit", () => {
  it("passes an ordinary source file", () => {
    const out = checkCodeCommit(SPEC_PATHS, ["src/main/java/org/sequeless/App.java"]);
    expect(out.ok).toBe(true);
    expect(out.violations).toEqual([]);
  });

  it("passes when nothing changed", () => {
    expect(checkCodeCommit(SPEC_PATHS, []).ok).toBe(true);
  });

  it("rejects a change to a spec file", () => {
    const out = checkCodeCommit(SPEC_PATHS, ["docs/specs/demo/README.md"]);
    expect(out.ok).toBe(false);
    expect(out.violations).toHaveLength(1);
    expect(out.violations[0]).toContain("docs/specs/demo/README.md");
  });

  it("rejects a change to an acceptance test from the spec commit", () => {
    const out = checkCodeCommit(SPEC_PATHS, ["factory/test/demo.test.ts"]);
    expect(out.ok).toBe(false);
    expect(out.violations[0]).toContain("factory/test/demo.test.ts");
  });

  it("matches a spec path after stripping a leading ./", () => {
    const out = checkCodeCommit(SPEC_PATHS, ["./factory/test/demo.test.ts"]);
    expect(out.ok).toBe(false);
    expect(out.violations[0]).toContain("factory/test/demo.test.ts");
  });

  it.each([
    "pom.xml",
    "build/pom.xml",
    "package.json",
    "package-lock.json",
    "build.gradle",
    "build.gradle.kts",
    "Makefile",
    "CMakeLists.txt",
    "Cargo.toml",
    "go.mod",
    "go.sum",
  ])("rejects the build file %s", (path) => {
    const out = checkCodeCommit(SPEC_PATHS, [path]);
    expect(out.ok).toBe(false);
    expect(out.violations).toHaveLength(1);
    expect(out.violations[0]).toContain(path);
  });

  it("does not treat a similar name as a build file", () => {
    expect(checkCodeCommit(SPEC_PATHS, ["pom.xml.bak"]).ok).toBe(true);
  });

  it.each([".github", ".github/workflows/ci.yml", ".github/dependabot.yml"])(
    "rejects the .github path %s",
    (path) => {
      const out = checkCodeCommit(SPEC_PATHS, [path]);
      expect(out.ok).toBe(false);
      expect(out.violations[0]).toContain(path);
    },
  );

  it("rejects absolute and dot-segment paths", () => {
    for (const path of ["/etc/passwd", "../escape.java", "src/../App.java", "src/./App.java"]) {
      const out = checkCodeCommit(SPEC_PATHS, [path]);
      expect(out.ok).toBe(false);
      expect(out.violations[0]).toContain(path);
    }
  });

  it("lists one violation per rejected path, in changed-path order", () => {
    const out = checkCodeCommit(SPEC_PATHS, [
      "src/ok.java",
      "pom.xml",
      "docs/specs/demo/README.md",
      ".github/workflows/ci.yml",
    ]);
    expect(out.ok).toBe(false);
    expect(out.violations).toHaveLength(3);
    expect(out.violations[0]).toContain("pom.xml");
    expect(out.violations[1]).toContain("docs/specs/demo/README.md");
    expect(out.violations[2]).toContain(".github/workflows/ci.yml");
  });

  it("does not change its inputs", () => {
    const spec = Object.freeze([...SPEC_PATHS]);
    const changed = Object.freeze(["pom.xml"]);
    expect(() => checkCodeCommit(spec, changed)).not.toThrow();
    expect(changed).toEqual(["pom.xml"]);
  });
});
