/**
 * Clean test container (CONT-1). The orchestrator starts it, not the runner. It runs on
 * the internal network with no credential, no home mount and no docker.sock.
 * The executor is injected: this module never imports child_process.
 */

export type CleanRunResultKind = "ok" | "timeout" | "error";

export interface CleanRunOptions {
  name: string;
  image: string;
  mountDir: string;
  network?: string; // default "factory-runner-net"
  timeoutMin?: number; // default 60
  command: readonly string[];
}

export interface CleanExecResult {
  exitCode: number | null;
  timedOut: boolean;
}

export type CleanExec = (
  argv: readonly string[],
  o: { timeoutMs: number },
) => Promise<CleanExecResult>;

export interface CleanRunResult {
  kind: CleanRunResultKind;
  exitCode: number | null;
}

const DEFAULT_NETWORK = "factory-runner-net";
const DEFAULT_TIMEOUT_MIN = 60;

/** Builds one `docker run` argv. It mounts only `mountDir`, and adds no env, privilege or socket. */
export function buildCleanContainerArgv(o: CleanRunOptions): string[] {
  return [
    "run",
    "--rm",
    "--name",
    o.name,
    "--network",
    o.network ?? DEFAULT_NETWORK,
    "--read-only",
    "--workdir",
    "/work",
    "-v",
    `${o.mountDir}:/work`,
    o.image,
    ...o.command,
  ];
}

/** The clean container gets no environment at all, so no credential enters it. */
export function buildCleanContainerEnv(): Record<string, string> {
  return {};
}

/** Runs the clean container through the injected executor and maps the outcome. */
export async function runCleanContainer(
  o: CleanRunOptions,
  exec: CleanExec,
): Promise<CleanRunResult> {
  const argv = buildCleanContainerArgv(o);
  const timeoutMs = (o.timeoutMin ?? DEFAULT_TIMEOUT_MIN) * 60_000;

  let result: CleanExecResult;
  try {
    result = await exec(argv, { timeoutMs });
  } catch {
    return { kind: "error", exitCode: null };
  }

  if (result.timedOut) return { kind: "timeout", exitCode: result.exitCode };
  if (result.exitCode === 0) return { kind: "ok", exitCode: 0 };
  return { kind: "error", exitCode: result.exitCode };
}
