/**
 * Formal-check runner (FORMAL-1). Runs OpenJML (`jml`) or TLC (`tla`) in a clean container,
 * the same way CONT-1 runs the tests: one `docker run` argv, no credential, no home mount,
 * no docker.sock. The orchestrator starts it, not the runner. The executor is injected:
 * this module never imports child_process.
 */
import type { FileChange } from "../ports";

export type FormalCheckKind = "jml" | "tla";

export interface FormalCheckOptions {
  kind: FormalCheckKind;
  name: string;
  image: string;
  mountDir: string;
  network?: string; // default "factory-runner-net"
  timeoutMin?: number; // default 60
  file: string; // formal file inside /work
}

export interface FormalExecResult {
  exitCode: number | null;
  timedOut: boolean;
}

export type FormalExec = (
  argv: readonly string[],
  o: { timeoutMs: number },
) => Promise<FormalExecResult>;

export interface FormalRunResult {
  kind: "ok" | "timeout" | "error";
  exitCode: number | null;
}

export interface FormalFile {
  kind: FormalCheckKind;
  file: FileChange;
}

const DEFAULT_NETWORK = "factory-runner-net";
const DEFAULT_TIMEOUT_MIN = 60;

const CHECKER_COMMAND: Record<FormalCheckKind, readonly string[]> = {
  jml: ["jml", "-check"],
  tla: ["java", "-jar", "/opt/tla2tools.jar", "-modelcheck"],
};

/** Builds one `docker run` argv. It mounts only `mountDir`, and adds no env, privilege or socket. */
export function buildFormalCheckArgv(o: FormalCheckOptions): string[] {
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
    ...CHECKER_COMMAND[o.kind],
    o.file,
  ];
}

/** The formal check gets no environment at all, so no credential enters it. */
export function buildFormalCheckEnv(): Record<string, string> {
  return {};
}

/** Runs the formal check through the injected executor and maps the outcome. */
export async function runFormalCheck(
  o: FormalCheckOptions,
  exec: FormalExec,
): Promise<FormalRunResult> {
  const argv = buildFormalCheckArgv(o);
  const timeoutMs = (o.timeoutMin ?? DEFAULT_TIMEOUT_MIN) * 60_000;

  let result: FormalExecResult;
  try {
    result = await exec(argv, { timeoutMs });
  } catch {
    return { kind: "error", exitCode: null };
  }

  if (result.timedOut) return { kind: "timeout", exitCode: result.exitCode };
  if (result.exitCode === 0) return { kind: "ok", exitCode: 0 };
  return { kind: "error", exitCode: result.exitCode };
}

/** A broken example fails only when the checker completed and rejected it. */
export function brokenExampleFails(result: FormalRunResult): boolean {
  return result.kind === "error" && result.exitCode !== null;
}

const FORMAL_PATH = /^docs\/specs\/[^/]+\/formal\/([^/]+)\.(jml|tla)$/;

function formalFilesWhere(
  files: readonly FileChange[],
  wantBroken: boolean,
): FormalFile[] {
  const out: FormalFile[] = [];
  for (const file of files) {
    const match = FORMAL_PATH.exec(file.path);
    if (match === null) continue;
    const [, base = "", ext] = match;
    if (ext !== "jml" && ext !== "tla") continue;
    if (base.endsWith("Broken") !== wantBroken) continue;
    out.push({ kind: ext, file });
  }
  return out;
}

/** The formal checks (base not ending in `Broken`) among a spec's files, in input order. */
export function formalFilesOf(files: readonly FileChange[]): FormalFile[] {
  return formalFilesWhere(files, false);
}

/** The broken examples (base ending in `Broken`) among a spec's files, in input order. */
export function brokenExampleFilesOf(files: readonly FileChange[]): FormalFile[] {
  return formalFilesWhere(files, true);
}
