// Pure argv builders for the runner container. No process.env, no I/O, no docker word.
import type { AgentTask } from "../ports";

/** The internal network. Its only other member is the egress proxy. */
export const RUNNER_NETWORK = "factory-runner-net";

/** The label that killAllRunners uses to find the runner containers. */
export const RUNNER_LABEL = "factory.runner=1";

const NAME_PREFIX = "factory-runner-";

export interface RunOptions {
  image: string;
  proxyUrl: string;
}

/** Name of the runner container for one item. Safe as one argv element. */
export function runnerName(itemId: string): string {
  return NAME_PREFIX + itemId.replace(/[^A-Za-z0-9_.-]/g, "-");
}

export function buildKillArgv(name: string): string[] {
  return ["kill", name];
}

/** Lists the ids of the running runner containers. */
export function buildListRunnersArgv(): string[] {
  return ["ps", "--quiet", "--filter", `label=${RUNNER_LABEL}`];
}

/** Throws unless the image is a plain reference and the proxy URL stays inside the proxy. */
export function assertRunOptions(opts: RunOptions): void {
  const { image, proxyUrl } = opts;
  if (image.trim() === "") throw new Error("image must not be empty");
  if (image.startsWith("-") || /\s/.test(image)) throw new Error("image is not a valid reference");
  assertProxyUrl(proxyUrl);
}

function assertProxyUrl(proxyUrl: string): void {
  let u: URL;
  try {
    u = new URL(proxyUrl);
  } catch {
    throw new Error("proxyUrl is not a URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("proxyUrl must be http or https");
  if (u.username !== "" || u.password !== "") throw new Error("proxyUrl must not carry user info");
  if (u.hostname === "") throw new Error("proxyUrl has no host");
  if (isTailnetHost(u.hostname)) throw new Error("proxyUrl must not name a tailnet host");
}

/** A `.ts.net` name, a 100.64.0.0/10 address, or the Tailscale IPv6 prefix. */
function isTailnetHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, "");
  if (h === "ts.net" || h.endsWith(".ts.net")) return true;
  if (h.startsWith("[fd7a:115c:a1e0")) return true;
  const m = /^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h);
  if (m === null) return false;
  const second = Number(m[1]);
  return second >= 64 && second <= 127;
}

/**
 * The docker run argv for one runner, without the `docker` word. The prompt is not in it:
 * the adapter passes the prompt on stdin. The only environment entries are named values.
 */
export function buildRunArgv(task: AgentTask, opts: RunOptions): string[] {
  assertRunOptions(opts);
  return [
    "run",
    "--rm",
    "-i",
    "--name",
    runnerName(task.itemId),
    "--label",
    RUNNER_LABEL,
    "--label",
    `factory.item=${task.itemId}`,
    "--network",
    RUNNER_NETWORK,
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--read-only",
    "--user",
    "1000:1000",
    "--tmpfs",
    "/work",
    "--tmpfs",
    "/tmp",
    "--workdir",
    "/work",
    // Each -e has NAME=value. A bare -e NAME would copy the host value.
    "-e",
    `OLLAMA_BASE_URL=${opts.proxyUrl}`,
    "-e",
    `FACTORY_MODEL=${task.model}`,
    "-e",
    `FACTORY_ITEM_ID=${task.itemId}`,
    opts.image,
  ];
}
