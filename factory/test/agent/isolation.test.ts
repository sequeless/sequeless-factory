import { dirname, isAbsolute } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentTask } from "../../src/ports";
import {
  DOCKER_DIRS,
  RUNNER_NETWORK,
  buildKillArgv,
  buildRunArgv,
  createOpencodeAgent,
  dockerBinary,
  runnerName,
  type DockerClient,
} from "../../src/agent";

const IMAGE = "factory-runner:test";
const PROXY = "http://factory-egress:11434";
const opts = { image: IMAGE, proxyUrl: PROXY };

const task: AgentTask = {
  itemId: "sequeless/sequeless-home#12",
  prompt: "SECRET-PROMPT-TEXT token ghp_abc",
  model: "qwen-agent:latest",
  timeoutMin: 60,
};

const argv = (t: AgentTask = task): string[] => buildRunArgv(t, opts);
const values = (a: string[], flag: string): string[] =>
  a.flatMap((x, i) => (x === flag && i + 1 < a.length ? [a[i + 1]!] : []));
const envPairs = (a: string[]): string[] => values(a, "-e");

afterEach(() => vi.unstubAllEnvs());

describe("runner argv: network", () => {
  it("uses exactly one network, factory-runner-net", () => {
    const a = argv();
    expect(RUNNER_NETWORK).toBe("factory-runner-net");
    expect(values(a, "--network")).toEqual(["factory-runner-net"]);
    expect(a.filter((x) => x === "--network" || x === "--net" || x.startsWith("--network=") || x.startsWith("--net="))).toHaveLength(1);
  });

  it("publishes no port and adds no link or host entry", () => {
    const a = argv();
    for (const f of ["-p", "-P", "--publish", "--publish-all", "--link", "--add-host", "--network-alias"]) {
      expect(a).not.toContain(f);
    }
  });
});

describe("runner argv: no mount, no socket, no privilege", () => {
  it("has no mount of any kind", () => {
    const a = argv();
    for (const f of ["-v", "--volume", "--mount", "--volumes-from"]) expect(a).not.toContain(f);
    expect(a.some((x) => x.startsWith("--volume=") || x.startsWith("--mount="))).toBe(false);
  });

  it("names no docker.sock and no home directory", () => {
    for (const x of argv()) {
      expect(x).not.toMatch(/docker\.sock/);
      expect(x).not.toMatch(/\/Users|\/home|\$HOME|~/);
    }
  });

  it("is not privileged and shares no host namespace", () => {
    const a = argv();
    for (const f of ["--privileged", "--cap-add", "--device"]) expect(a).not.toContain(f);
    for (const f of ["--pid", "--ipc", "--uts", "--userns"]) expect(values(a, f)).not.toContain("host");
    expect(a.some((x) => /^--(pid|ipc|uts|userns|network|net)=host$/.test(x))).toBe(false);
  });

  it("drops capabilities, forbids privilege gain, is read-only and not root", () => {
    const a = argv();
    expect(values(a, "--cap-drop")).toEqual(["ALL"]);
    expect(values(a, "--security-opt")).toContain("no-new-privileges");
    expect(a).toContain("--read-only");
    const user = values(a, "--user")[0];
    expect(user).toBeDefined();
    expect(user).not.toMatch(/^(0|root)(:|$)/);
    expect(values(a, "--tmpfs")).toContain("/work");
  });

  it("removes the container, reads stdin, and puts the image last", () => {
    const a = argv();
    expect(a[0]).toBe("run");
    expect(a).toContain("--rm");
    expect(a).toContain("-i");
    expect(a[a.length - 1]).toBe(IMAGE);
    expect(a.filter((x) => x === IMAGE)).toHaveLength(1);
  });

  it("labels the container so killAll can find it", () => {
    const a = argv();
    expect(values(a, "--label")).toContain("factory.runner=1");
    expect(values(a, "--name")).toEqual([runnerName(task.itemId)]);
  });
});

describe("runner argv: environment has no credential", () => {
  it("passes exactly the fixed list of names, each with a value", () => {
    const pairs = envPairs(argv());
    expect(pairs.every((p) => p.includes("="))).toBe(true);
    const map = Object.fromEntries(pairs.map((p) => [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)]));
    expect(Object.keys(map).sort()).toEqual(["FACTORY_ITEM_ID", "FACTORY_MODEL", "OLLAMA_BASE_URL"]);
    expect(map.OLLAMA_BASE_URL).toBe(PROXY);
    expect(map.FACTORY_MODEL).toBe("qwen-agent:latest");
    expect(map.FACTORY_ITEM_ID).toBe(task.itemId);
  });

  it("uses no env file and no name that looks like a credential", () => {
    const a = argv();
    expect(a).not.toContain("--env-file");
    expect(a.some((x) => x.startsWith("--env-file=") || x.startsWith("--env="))).toBe(false);
    expect(a).not.toContain("--env");
    for (const p of envPairs(a)) {
      expect(p.slice(0, p.indexOf("="))).not.toMatch(/TOKEN|KEY|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|PAT$|COOKIE/i);
    }
  });

  it("does not copy the environment of the host", () => {
    vi.stubEnv("GITHUB_TOKEN", "ghp_HOSTSECRET");
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-HOSTSECRET");
    vi.stubEnv("HOME", "/Users/someone");
    const text = JSON.stringify(argv());
    expect(text).not.toContain("HOSTSECRET");
    expect(text).not.toContain("/Users/someone");
    expect(argv()).toEqual(buildRunArgv(task, opts));
  });

  it("never puts the prompt in the argv", () => {
    expect(JSON.stringify(argv())).not.toContain("SECRET-PROMPT-TEXT");
  });
});

describe("runner argv: inputs", () => {
  it("makes one safe argv element of a hostile item id", () => {
    const a = argv({ ...task, itemId: "x y;rm -rf /$(id)`z`\n" });
    const name = values(a, "--name")[0]!;
    expect(name).toMatch(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/);
    expect(runnerName("a b/c")).toBe("factory-runner-a-b-c");
  });

  it("rejects an empty image", () => {
    expect(() => buildRunArgv(task, { ...opts, image: "" })).toThrow();
  });

  it.each([
    "http://user:pass@factory-egress:11434",
    "ftp://factory-egress:11434",
    "not a url",
    "http://llm-proxy.tail1234.ts.net:11434",
    "http://100.101.102.103:11434",
  ])("rejects a proxy URL that reaches beyond the proxy: %s", (proxyUrl) => {
    expect(() => buildRunArgv(task, { image: IMAGE, proxyUrl })).toThrow();
  });

  it("builds the kill argv", () => {
    expect(buildKillArgv("factory-runner-a")).toEqual(["kill", "factory-runner-a"]);
  });
});

describe("createOpencodeAgent", () => {
  it("gives the client the built argv, the prompt on stdin and the run timeout", async () => {
    const calls: { argv: string[]; stdin: string; timeoutMs: number }[] = [];
    const docker: DockerClient = {
      exec: async (a, o) => {
        calls.push({ argv: a, stdin: o.stdin, timeoutMs: o.timeoutMs });
        return { exitCode: 0, stdout: JSON.stringify({ files: [], log: "" }), timedOut: false, killed: false };
      },
      kill: async () => {},
      killAllRunners: async () => {},
    };
    const agent = createOpencodeAgent({ docker, image: IMAGE, proxyUrl: PROXY });
    const r = await agent.run({ ...task, timeoutMin: 7 });
    expect(r.outcome).toBe("ok");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.argv).toEqual(buildRunArgv({ ...task, timeoutMin: 7 }, opts));
    expect(calls[0]!.stdin).toBe(task.prompt);
    expect(calls[0]!.timeoutMs).toBe(7 * 60_000);
  });
});

describe("docker binary", () => {
  it("is an absolute path in a fixed directory, or the bare name when no fixed directory has it", () => {
    const bin = dockerBinary();
    expect(bin === "docker" || (isAbsolute(bin) && DOCKER_DIRS.includes(dirname(bin)))).toBe(true);
  });
});
