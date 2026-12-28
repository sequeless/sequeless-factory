// Entry point of the egress proxy. It forwards only the model HTTP paths to the Ollama endpoint, and adds no key.
// Spec: docs/specs/s4/LOCAL-1.md.
//
// Environment:
//   FACTORY_OLLAMA_BASE   the upstream, an absolute http or https URL (required)
//   FACTORY_EGRESS_PORT   the port to listen on, 1..65535 (optional, default 8080)
import { pathToFileURL } from "node:url";
import { createEgressProxy } from "./proxy";

const DEFAULT_EGRESS_PORT = "8080";
const LISTEN_HOST = "0.0.0.0";

export interface EgressEnv {
  upstream: string;
  port: number;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Reads the egress settings. Throws, naming the variable, when one is missing or not valid. */
export function parseEgressEnv(env: NodeJS.ProcessEnv): EgressEnv {
  const upstream = env.FACTORY_OLLAMA_BASE;
  if (upstream === undefined || upstream.trim() === "") throw new Error("FACTORY_OLLAMA_BASE is not set");

  const raw = env.FACTORY_EGRESS_PORT ?? DEFAULT_EGRESS_PORT;
  const port = Number(raw);
  if (!/^[0-9]+$/.test(raw) || port < 1 || port > 65535) {
    throw new Error("FACTORY_EGRESS_PORT is not a port number");
  }
  return { upstream, port };
}

async function main(): Promise<void> {
  const { upstream, port } = parseEgressEnv(process.env);
  const proxy = createEgressProxy({ upstream });
  await proxy.listen(port, LISTEN_HOST);
  console.error(`egress: listening on ${port}.`);

  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    await proxy.close();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

// Runs only when this file is the entry point, so that the tests can import parseEgressEnv.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (err: unknown) {
    console.error("egress: failed to start:", errorText(err));
    process.exitCode = 1;
  }
}
