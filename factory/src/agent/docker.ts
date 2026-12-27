// The Docker client. The real launch goes through an injected ProcessRunner, so tests never start Docker.
import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { buildKillArgv, buildListRunnersArgv } from "./argv";

export interface ExecOptions {
  stdin: string;
  timeoutMs: number;
}

export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  timedOut: boolean;
  killed: boolean;
}

/** The Docker operations that the adapter needs. */
export interface DockerClient {
  /** Runs `docker <argv>`. On a timeout, the client kills the container by its name. */
  exec(argv: string[], o: ExecOptions): Promise<ExecResult>;
  kill(name: string): Promise<void>;
  /** Kills every runner container, found by label. In-flight exec calls report `killed`. */
  killAllRunners(): Promise<void>;
}

/** Runs `docker <args>` with no shell, writes stdin, enforces the timeout, and honours the signal. */
export type ProcessRunner = (args: string[], o: ExecOptions & { signal: AbortSignal }) => Promise<ExecResult>;

const CONTROL_TIMEOUT_MS = 30_000;
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;

/**
 * Fixed directories where the docker CLI is looked for, in this order. PATH is not searched first,
 * so a writable PATH entry cannot supply a different `docker` when one of these has it.
 */
export const DOCKER_DIRS: readonly string[] = [
  "/usr/local/bin",
  "/opt/homebrew/bin",
  "/usr/bin",
  "/bin",
  "/Applications/Docker.app/Contents/Resources/bin",
];

/**
 * The docker CLI as an absolute path in a fixed directory. If no fixed directory has it, this returns
 * the bare name, and execFile then searches PATH as it did before, so unusual installs keep working.
 */
export function dockerBinary(): string {
  for (const dir of DOCKER_DIRS) {
    const candidate = `${dir}/docker`;
    if (isExecutable(candidate)) return candidate;
  }
  return "docker";
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The real ProcessRunner. It uses execFile, never a shell. Call it only from the live path. */
export const execFileRunner: ProcessRunner = (args, o) =>
  new Promise<ExecResult>((resolve) => {
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const child = execFile(
      dockerBinary(),
      args,
      { encoding: "utf8", maxBuffer: MAX_STDOUT_BYTES, windowsHide: true, signal: o.signal },
      (error, stdout) => {
        if (timer !== undefined) clearTimeout(timer);
        let exitCode: number | null = 0;
        if (error !== null) {
          exitCode = typeof error.code === "number" ? error.code : null;
        }
        resolve({ exitCode, stdout, timedOut, killed: o.signal.aborted });
      },
    );
    timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, o.timeoutMs);
    // The docker CLI may exit before it reads the prompt. That is not an error for this code.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(o.stdin);
  });

export function createDockerClient(run: ProcessRunner): DockerClient {
  const inflight = new Set<AbortController>();

  const control = (args: string[]): Promise<ExecResult> =>
    run(args, { stdin: "", timeoutMs: CONTROL_TIMEOUT_MS, signal: new AbortController().signal });

  const kill = async (name: string): Promise<void> => {
    const r = await control(buildKillArgv(name));
    if (r.exitCode !== 0 || r.timedOut) throw new Error(`docker kill of ${name} failed`);
  };

  return {
    async exec(argv, o) {
      const ctl = new AbortController();
      inflight.add(ctl);
      let res: ExecResult;
      try {
        res = await run(argv, { ...o, signal: ctl.signal });
      } finally {
        inflight.delete(ctl);
      }
      if (res.timedOut) {
        // Killing the docker CLI does not stop the container, so kill it by name.
        const i = argv.indexOf("--name");
        const name = i === -1 ? undefined : argv[i + 1];
        if (name !== undefined) await kill(name);
      }
      return { ...res, killed: res.killed || ctl.signal.aborted };
    },

    kill,

    async killAllRunners() {
      for (const ctl of inflight) ctl.abort();
      const ps = await control(buildListRunnersArgv());
      if (ps.exitCode !== 0 || ps.timedOut) throw new Error("docker ps of the runner containers failed");
      const failed: string[] = [];
      for (const id of ps.stdout.split(/\s+/).filter((s) => s !== "")) {
        try {
          await kill(id);
        } catch {
          failed.push(id);
        }
      }
      if (failed.length > 0) throw new Error(`could not kill ${failed.length} runner container(s)`);
    },
  };
}
