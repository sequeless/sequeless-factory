import { describe, expect, it, vi } from "vitest";
import {
  buildCleanContainerArgv,
  buildCleanContainerEnv,
  runCleanContainer,
  type CleanExec,
  type CleanRunOptions,
} from "../../src/container/clean";

const opts: CleanRunOptions = {
  name: "factory-clean-1",
  image: "factory-clean-test:latest",
  mountDir: "/tmp/stage",
  command: ["npm", "test"],
};

const after = (argv: string[], flag: string): string | undefined => {
  const i = argv.indexOf(flag);
  return i === -1 ? undefined : argv[i + 1];
};

describe("buildCleanContainerArgv", () => {
  it("builds a single rm run on the internal network with the staged workdir", () => {
    const argv = buildCleanContainerArgv(opts);
    expect(argv[0]).toBe("run");
    expect(argv).toContain("--rm");
    expect(after(argv, "--name")).toBe("factory-clean-1");
    expect(after(argv, "--network")).toBe("factory-runner-net");
    expect(argv).toContain("--read-only");
    expect(after(argv, "--workdir")).toBe("/work");
    expect(after(argv, "-v")).toBe("/tmp/stage:/work");
    expect(argv.indexOf("factory-clean-test:latest")).toBeGreaterThan(argv.indexOf("/tmp/stage:/work"));
    expect(argv.slice(-2)).toEqual(["npm", "test"]);
  });

  it("uses the given network when one is set", () => {
    expect(after(buildCleanContainerArgv({ ...opts, network: "other-net" }), "--network")).toBe("other-net");
  });

  it("adds no env, privilege, docker.sock or home mount", () => {
    const argv = buildCleanContainerArgv(opts);
    expect(argv).not.toContain("--env");
    expect(argv).not.toContain("--privileged");
    expect(argv.join(" ")).not.toContain("docker.sock");
    const mounts = argv.filter((a, i) => argv[i - 1] === "-v");
    expect(mounts).toEqual(["/tmp/stage:/work"]);
  });

  it("does not change its input", () => {
    const o = Object.freeze({ ...opts, command: Object.freeze(["npm", "test"]) });
    expect(() => buildCleanContainerArgv(o)).not.toThrow();
  });
});

describe("buildCleanContainerEnv", () => {
  it("returns no environment at all, so no credential enters the container", () => {
    const env = buildCleanContainerEnv();
    expect(env).toEqual({});
    for (const key of Object.keys(env)) {
      expect(key).not.toMatch(/token|key|secret|password/i);
    }
  });
});

describe("runCleanContainer", () => {
  it("maps exit code 0 to ok and passes the timeout in milliseconds", async () => {
    const exec: CleanExec = vi.fn(async () => ({ exitCode: 0, timedOut: false }));
    const out = await runCleanContainer(opts, exec);
    expect(out).toEqual({ kind: "ok", exitCode: 0 });
    expect(exec).toHaveBeenCalledOnce();
    expect(exec.mock.calls[0]![1]).toEqual({ timeoutMs: 3_600_000 });
    expect(exec.mock.calls[0]![0]).toEqual(buildCleanContainerArgv(opts));
  });

  it("uses the given timeoutMin", async () => {
    const exec: CleanExec = vi.fn(async () => ({ exitCode: 0, timedOut: false }));
    await runCleanContainer({ ...opts, timeoutMin: 5 }, exec);
    expect(exec.mock.calls[0]![1]).toEqual({ timeoutMs: 300_000 });
  });

  it("maps a non-zero exit code to error", async () => {
    const exec: CleanExec = async () => ({ exitCode: 1, timedOut: false });
    expect(await runCleanContainer(opts, exec)).toEqual({ kind: "error", exitCode: 1 });
  });

  it("maps a null exit code to error", async () => {
    const exec: CleanExec = async () => ({ exitCode: null, timedOut: false });
    expect(await runCleanContainer(opts, exec)).toEqual({ kind: "error", exitCode: null });
  });

  it("maps a timeout to timeout, whatever the exit code", async () => {
    const exec: CleanExec = async () => ({ exitCode: 0, timedOut: true });
    expect(await runCleanContainer(opts, exec)).toEqual({ kind: "timeout", exitCode: 0 });
  });

  it("maps a thrown error to error with a null exit code", async () => {
    const exec: CleanExec = async () => {
      throw new Error("docker missing");
    };
    expect(await runCleanContainer(opts, exec)).toEqual({ kind: "error", exitCode: null });
  });
});
