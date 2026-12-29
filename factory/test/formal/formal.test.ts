// FORMAL-1: formal-check runner (OpenJML / TLC) behind a port.
// In-memory doubles only: the exec is a fake. No Docker, no OpenJML, no TLC.
import { describe, expect, it, vi } from "vitest";
import {
  brokenExampleFails,
  brokenExampleFilesOf,
  buildFormalCheckArgv,
  buildFormalCheckEnv,
  formalFilesOf,
  runFormalCheck,
  type FormalCheckOptions,
  type FormalExec,
  type FormalRunResult,
} from "../../src/formal";
import type { FileChange } from "../../src/ports";

const jmlOpts: FormalCheckOptions = {
  kind: "jml",
  name: "factory-formal-1",
  image: "factory-formal-test:latest",
  mountDir: "/tmp/stage",
  file: "formal/Check.jml",
};

const tlaOpts: FormalCheckOptions = { ...jmlOpts, kind: "tla", file: "formal/Check.tla" };

const after = (argv: string[], flag: string): string | undefined => {
  const i = argv.indexOf(flag);
  return i === -1 ? undefined : argv[i + 1];
};

describe("buildFormalCheckArgv", () => {
  it("builds one rm run on the internal network with the staged workdir", () => {
    const argv = buildFormalCheckArgv(jmlOpts);
    expect(argv[0]).toBe("run");
    expect(argv).toContain("--rm");
    expect(after(argv, "--name")).toBe("factory-formal-1");
    expect(after(argv, "--network")).toBe("factory-runner-net");
    expect(argv).toContain("--read-only");
    expect(after(argv, "--workdir")).toBe("/work");
    expect(after(argv, "-v")).toBe("/tmp/stage:/work");
    expect(argv.indexOf("factory-formal-test:latest")).toBeGreaterThan(argv.indexOf("/tmp/stage:/work"));
  });

  it("uses the given network when one is set", () => {
    expect(after(buildFormalCheckArgv({ ...jmlOpts, network: "other-net" }), "--network")).toBe("other-net");
  });

  it("runs the OpenJML command for a jml check", () => {
    expect(buildFormalCheckArgv(jmlOpts).slice(-3)).toEqual(["jml", "-check", "formal/Check.jml"]);
  });

  it("runs the TLC command for a tla check", () => {
    expect(buildFormalCheckArgv(tlaOpts).slice(-5)).toEqual([
      "java",
      "-jar",
      "/opt/tla2tools.jar",
      "-modelcheck",
      "formal/Check.tla",
    ]);
  });

  it("adds no env, privilege, docker.sock or home mount", () => {
    const argv = buildFormalCheckArgv(jmlOpts);
    expect(argv).not.toContain("--env");
    expect(argv).not.toContain("--privileged");
    expect(argv.join(" ")).not.toContain("docker.sock");
    const mounts = argv.filter((a, i) => argv[i - 1] === "-v");
    expect(mounts).toEqual(["/tmp/stage:/work"]);
  });

  it("does not change its input", () => {
    const o = Object.freeze({ ...jmlOpts });
    expect(() => buildFormalCheckArgv(o)).not.toThrow();
  });
});

describe("buildFormalCheckEnv", () => {
  it("returns no environment at all, so no credential enters the check", () => {
    expect(buildFormalCheckEnv()).toEqual({});
    for (const key of Object.keys(buildFormalCheckEnv())) {
      expect(key).not.toMatch(/token|key|secret|password/i);
    }
  });
});

describe("runFormalCheck", () => {
  it("maps exit code 0 to ok", async () => {
    const exec: FormalExec = vi.fn(async () => ({ exitCode: 0, timedOut: false }));
    await expect(runFormalCheck(jmlOpts, exec)).resolves.toEqual({ kind: "ok", exitCode: 0 });
  });

  it("maps a non-zero exit code to error", async () => {
    const exec: FormalExec = vi.fn(async () => ({ exitCode: 1, timedOut: false }));
    await expect(runFormalCheck(tlaOpts, exec)).resolves.toEqual({ kind: "error", exitCode: 1 });
  });

  it("maps a timeout to timeout", async () => {
    const exec: FormalExec = vi.fn(async () => ({ exitCode: null, timedOut: true }));
    await expect(runFormalCheck(jmlOpts, exec)).resolves.toEqual({ kind: "timeout", exitCode: null });
  });

  it("maps an exec error to error with a null exit code", async () => {
    const exec: FormalExec = vi.fn(async () => {
      throw new Error("docker missing");
    });
    await expect(runFormalCheck(jmlOpts, exec)).resolves.toEqual({ kind: "error", exitCode: null });
  });

  it("passes the timeout in milliseconds, defaulting to 60 minutes", async () => {
    const exec: FormalExec = vi.fn(async () => ({ exitCode: 0, timedOut: false }));
    await runFormalCheck(jmlOpts, exec);
    expect(exec).toHaveBeenCalledWith(expect.any(Array), { timeoutMs: 60 * 60_000 });
    await runFormalCheck({ ...jmlOpts, timeoutMin: 2 }, exec);
    expect(exec).toHaveBeenLastCalledWith(expect.any(Array), { timeoutMs: 2 * 60_000 });
  });
});

describe("formalFilesOf / brokenExampleFilesOf", () => {
  const files: FileChange[] = [
    { path: "docs/specs/demo/README.md", content: "# Spec demo" },
    { path: "docs/specs/demo/formal/Check.tla", content: "---- MODULE Check ----" },
    { path: "docs/specs/demo/formal/Check.jml", content: "class Check {}" },
    { path: "docs/specs/demo/formal/CheckBroken.tla", content: "---- MODULE CheckBroken ----" },
    { path: "docs/specs/demo/other/Other.tla", content: "---- MODULE Other ----" },
    { path: "factory/test/demo.test.ts", content: "// test\n" },
  ];

  it("returns the formal checks with their kind, in input order", () => {
    expect(formalFilesOf(files)).toEqual([
      { kind: "tla", file: files[1] },
      { kind: "jml", file: files[2] },
    ]);
  });

  it("returns only the broken examples for brokenExampleFilesOf", () => {
    expect(brokenExampleFilesOf(files)).toEqual([{ kind: "tla", file: files[3] }]);
  });

  it("does not change its input", () => {
    const copy = structuredClone(files);
    formalFilesOf(files);
    brokenExampleFilesOf(files);
    expect(files).toEqual(copy);
  });
});

describe("brokenExampleFails", () => {
  it("is true when the checker completes and rejects the example", () => {
    const result: FormalRunResult = { kind: "error", exitCode: 1 };
    expect(brokenExampleFails(result)).toBe(true);
  });

  it.each([
    ["ok", { kind: "ok", exitCode: 0 }],
    ["timeout", { kind: "timeout", exitCode: null }],
    ["error with a null exit code (exec error)", { kind: "error", exitCode: null }],
  ] as Array<[string, FormalRunResult]>)("is false when the broken example does not fail: %s", (_n, result) => {
    expect(brokenExampleFails(result)).toBe(false);
  });
});
