// Entry point. It wires the real adapters and starts the orchestrator.
// The live path is behind FACTORY_LIVE=1. Without it, the process prints a notice and exits.
//
// Environment (live path):
//   FACTORY_GITHUB_TOKEN_FILE      the bot token, in a file with mode 600
//   FACTORY_WEBHOOK_SECRET_FILE    the webhook secret, in a file with mode 600
//   FACTORY_RUNNER_IMAGE           the runner image (AGENT-1)
//   FACTORY_PROXY_URL              the egress proxy URL that the runner may reach
//   FACTORY_STATE_DIR              optional, default ./state (SQLite file and the STOP file)
//   FACTORY_WEBHOOK_PORT           optional, default 8443
import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { createDockerClient, createOpencodeAgent, execFileRunner } from "./agent";
import { loadSettings } from "./core/settings";
import { rulesFromSettings } from "./intake/rules";
import { createOrchestrator, type Orchestrator } from "./orchestrator";
import { createSqliteStore } from "./orchestrator/sqlite-store";
import { createWebhookIntake } from "./orchestrator/webhook";
import { createPage, PAGE_PORT } from "./page/page";
import { createFetchGitHubClient, createTracker } from "./tracker";

const DEFAULT_WEBHOOK_PORT = 8443;

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") throw new Error(`${name} is not set`);
  return value;
}

/** Reads a secret file. Refuses a file that group or others can read. */
function readSecretFile(path: string): string {
  if ((statSync(path).mode & 0o077) !== 0) {
    throw new Error(`${path} must not be readable by group or others (mode 600)`);
  }
  const text = readFileSync(path, "utf8").trim();
  if (text === "") throw new Error(`${path} is empty`);
  return text;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function main(): Promise<void> {
  if (process.env.FACTORY_LIVE !== "1") {
    console.error("factory: the live path is off. Set FACTORY_LIVE=1 to start it.");
    process.exitCode = 2;
    return;
  }

  const settings = loadSettings({ live: true });
  const stateDir = resolve(process.env.FACTORY_STATE_DIR ?? "state");
  const webhookPort = Number(process.env.FACTORY_WEBHOOK_PORT ?? DEFAULT_WEBHOOK_PORT);
  if (!Number.isInteger(webhookPort) || webhookPort < 1 || webhookPort > 65535) {
    throw new Error("FACTORY_WEBHOOK_PORT is not a port number");
  }

  const store = createSqliteStore(join(stateDir, "factory.db"));
  const tracker = createTracker({
    client: createFetchGitHubClient({ token: readSecretFile(requireEnv("FACTORY_GITHUB_TOKEN_FILE")) }),
    org: settings.org,
    projectNumber: settings.projectNumber,
    botId: settings.botId,
  });
  const agent = createOpencodeAgent({
    docker: createDockerClient(execFileRunner),
    image: requireEnv("FACTORY_RUNNER_IMAGE"),
    proxyUrl: requireEnv("FACTORY_PROXY_URL"),
  });
  const intake = createWebhookIntake({
    secret: readSecretFile(requireEnv("FACTORY_WEBHOOK_SECRET_FILE")),
    rules: rulesFromSettings(settings),
    store,
    port: webhookPort,
  });

  let orch!: Orchestrator;
  const page = createPage({
    ownerLogin: settings.ownerLogin,
    items: () => orch.items(),
    stopFile: join(stateDir, "run", "STOP"),
    agent,
  });
  orch = createOrchestrator({
    settings,
    store,
    tracker,
    agent,
    intake,
    page,
    // S1 has no CI gate yet. The factory's own spec check is the only gate here. S2 replaces this.
    ciAccepted: async () => true,
    onError: (err) => console.error("factory:", errorText(err)),
  });

  await page.listen(PAGE_PORT, "127.0.0.1");
  await orch.start();
  console.error(`factory: running. Webhook on port ${webhookPort}, private page on ${PAGE_PORT}.`);

  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    await orch.stop();
    await page.close();
    store.close();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

try {
  await main();
} catch (err: unknown) {
  console.error("factory: failed to start:", errorText(err));
  process.exitCode = 1;
}
