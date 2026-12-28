/** Result of checking a code commit against the spec lock and the build and CI rules. */
export interface CodeCommitCheck {
  /** True only when `violations` is empty. */
  ok: boolean;
  /** One plain-text sentence per rejected path, in `changedPaths` order. */
  violations: readonly string[];
}

/** Build files, matched by base name at any depth and without regard to case. */
const BUILD_FILES: ReadonlySet<string> = new Set(
  [
    "pom.xml",
    "package.json",
    "package-lock.json",
    "build.gradle",
    "build.gradle.kts",
    "Makefile",
    "CMakeLists.txt",
    "Cargo.toml",
    "Cargo.lock",
    "go.mod",
    "go.sum",
  ].map((name) => name.toLowerCase()),
);

const CI_ROOT = ".github";

function stripLeadingDotSlash(path: string): string {
  return path.startsWith("./") ? path.slice(2) : path;
}

/** The rule a changed path breaks, or undefined when the path may be committed. */
function violationFor(spec: ReadonlySet<string>, path: string): string | undefined {
  const normal = stripLeadingDotSlash(path);

  if (spec.has(normal)) {
    return `${path} is rejected: it is in the spec lock (spec files and acceptance tests), which the code commit may not change.`;
  }

  const base = normal.slice(normal.lastIndexOf("/") + 1);
  if (BUILD_FILES.has(base.toLowerCase())) {
    return `${path} is rejected: it is a build file, which the code commit may not change.`;
  }

  const segments = normal.split("/");
  if (segments[0] === CI_ROOT) {
    return `${path} is rejected: it is under ${CI_ROOT}, which the code commit may not change.`;
  }

  if (normal.startsWith("/") || segments.some((s) => s === "" || s === "." || s === "..")) {
    return `${path} is rejected: it is an absolute path or has an empty, . or .. segment.`;
  }

  return undefined;
}

/**
 * Checks the paths of a code commit against the spec lock and the build and CI rules.
 * Pure: it reads neither the network nor the file system, and it does not change its inputs.
 */
export function checkCodeCommit(
  specPaths: readonly string[],
  changedPaths: readonly string[],
): CodeCommitCheck {
  const spec: ReadonlySet<string> = new Set(specPaths.map(stripLeadingDotSlash));
  const violations: string[] = [];
  for (const path of changedPaths) {
    const violation = violationFor(spec, path);
    if (violation !== undefined) {
      violations.push(violation);
    }
  }
  return { ok: violations.length === 0, violations };
}
