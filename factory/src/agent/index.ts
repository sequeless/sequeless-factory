// The Agent adapter: opencode in a runner container. Joins the argv builders and the injected DockerClient.
import type { Agent, AgentTask, FileChange, RunResult } from "../ports";
import { assertRunOptions, buildRunArgv, type RunOptions } from "./argv";
import type { DockerClient, ExecResult } from "./docker";

export * from "./argv";
export * from "./docker";

/** Exit code of the runner when it could not reach the model. */
export const EXIT_UNREACHABLE = 75;

const MS_PER_MIN = 60_000;

export interface OpencodeAgentDeps extends RunOptions {
  docker: DockerClient;
}

export function createOpencodeAgent(deps: OpencodeAgentDeps): Agent {
  const { docker } = deps;
  const opts: RunOptions = { image: deps.image, proxyUrl: deps.proxyUrl };
  // A bad image or proxy URL is a wiring error, so fail at construction, not per run.
  assertRunOptions(opts);

  /** Never rejects: every failure becomes an outcome. */
  async function execute(task: AgentTask): Promise<RunResult> {
    try {
      if (!Number.isFinite(task.timeoutMin) || task.timeoutMin <= 0) {
        return failed("timeoutMin must be a positive number");
      }
      const argv = buildRunArgv(task, opts);
      const r = await docker.exec(argv, { stdin: task.prompt, timeoutMs: task.timeoutMin * MS_PER_MIN });
      return toRunResult(r);
    } catch (err) {
      return failed(`client error: ${describe(err)}`);
    }
  }

  /** Each in-flight run registers a resolver. killAll resolves each one with "killed". */
  const inflight = new Set<(r: RunResult) => void>();

  return {
    async run(task) {
      let stop!: (r: RunResult) => void;
      const stopped = new Promise<RunResult>((resolve) => {
        stop = resolve;
      });
      inflight.add(stop);
      try {
        return await Promise.race([execute(task), stopped]);
      } finally {
        inflight.delete(stop);
      }
    },

    async killAll() {
      for (const stop of [...inflight]) stop(killed());
      await docker.killAllRunners();
    },
  };
}

/** Precedence: killed wins over timeout. */
function toRunResult(r: ExecResult): RunResult {
  if (r.killed) return killed();
  if (r.timedOut) return { outcome: "timeout", files: [], log: "run timeout" };
  if (r.exitCode === EXIT_UNREACHABLE) {
    return { outcome: "unreachable", files: [], log: "model endpoint unreachable" };
  }
  if (r.exitCode !== 0) return failed(`exit code ${r.exitCode ?? "none"}`);
  const parsed = parseResult(r.stdout);
  if (parsed === undefined) return failed("stdout is not a valid result");
  return { outcome: "ok", files: parsed.files, log: parsed.log };
}

function killed(): RunResult {
  return { outcome: "killed", files: [], log: "stopped" };
}

function failed(log: string): RunResult {
  return { outcome: "error", files: [], log };
}

/** The result is untrusted agent output. It must be `{ files: [{path, content}], log }`, with relative paths. */
function parseResult(stdout: string): { files: FileChange[]; log: string } | undefined {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!isRecord(value) || typeof value.log !== "string" || !Array.isArray(value.files)) return undefined;
  const files: FileChange[] = [];
  for (const f of value.files as unknown[]) {
    if (!isRecord(f) || typeof f.path !== "string" || typeof f.content !== "string") return undefined;
    if (!isRelativeSafePath(f.path)) return undefined;
    files.push({ path: f.path, content: f.content });
  }
  return { files, log: value.log };
}

function isRelativeSafePath(p: string): boolean {
  if (p === "" || p.startsWith("/") || p.includes("\\") || p.includes("\0")) return false;
  return p.split("/").every((seg) => seg !== "" && seg !== "..");
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
