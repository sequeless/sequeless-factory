// Entry point. It wires the real adapters and starts the orchestrator.
// The live path is behind FACTORY_LIVE=1. Without it, the process prints a notice and exits.
//
// Environment (live path):
//   FACTORY_GITHUB_TOKEN_FILE      the bot token, in a file with mode 600
//   FACTORY_WEBHOOK_SECRET_FILE    the webhook secret, in a file with mode 600 (gcp mode only)
//   FACTORY_RUNNER_IMAGE           the runner image (AGENT-1)
//   FACTORY_CLEAN_IMAGE            the clean test image (CONT-1), with no credential in it
//   FACTORY_CLEAN_COMMAND          optional, a JSON array of strings, default ["npm","test"]
//   FACTORY_PROXY_URL              the egress proxy URL that the runner may reach
//   FACTORY_STATE_DIR              optional, default ./state (per-mode SQLite file and STOP file, and the instance lock)
//   FACTORY_WEBHOOK_PORT           optional, default 8443 (gcp mode only)
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { createDockerClient, createOpencodeAgent, execFileRunner, type DockerClient } from "./agent";
import { runCleanContainer, type CleanRunResult } from "./container/clean";
import { dbFileForMode, loadSettings } from "./core/settings";
import { rulesFromSettings } from "./intake/rules";
import type { FileChange, Intake, Reviewer } from "./ports";
import { createOrchestrator, type Orchestrator } from "./orchestrator";
import { acquireInstanceLock } from "./orchestrator/lock";
import { createSqliteStore } from "./orchestrator/sqlite-store";
import { createWebhookIntake } from "./orchestrator/webhook";
import { createPage, PAGE_PORT } from "./page/page";
import { createFetchGitHubClient, createTracker } from "./tracker";

const DEFAULT_WEBHOOK_PORT = 8443;
const DEFAULT_CLEAN_COMMAND: readonly string[] = ["npm", "test"];

/** Set once the instance lock is taken. Released on shutdown, and on a failed start. */
let releaseLock: (() => void) | undefined;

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

/** The clean command, from FACTORY_CLEAN_COMMAND (a JSON array of strings) or the default. */
function cleanCommand(): string[] {
  const raw = process.env.FACTORY_CLEAN_COMMAND;
  if (raw === undefined || raw.trim() === "") return [...DEFAULT_CLEAN_COMMAND];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((s) => typeof s === "string")) {
    throw new Error("FACTORY_CLEAN_COMMAND must be a JSON array of strings");
  }
  return parsed as string[];
}

/**
 * The orchestrator's cleanRun: stages the files in a fresh directory under the state dir, then runs the clean
 * container on that directory (CONT-1). The paths come from the agent, so each one must stay inside the directory.
 */
function makeCleanRun(o: {
  docker: DockerClient;
  image: string;
  stateDir: string;
  command: readonly string[];
}): (files: FileChange[]) => Promise<CleanRunResult> {
  return async (files) => {
    const dir = mkdtempSync(join(o.stateDir, "clean-"));
    try {
      for (const f of files) {
        const target = resolve(dir, f.path);
        if (!target.startsWith(dir + sep)) return { kind: "error", exitCode: null };
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, f.content, "utf8");
      }
      return await runCleanContainer(
        { name: `factory-clean-${randomUUID()}`, image: o.image, mountDir: dir, command: o.command },
        async (argv, x) => {
          const r = await o.docker.exec([...argv], { stdin: "", timeoutMs: x.timeoutMs });
          return { exitCode: r.exitCode, timedOut: r.timedOut };
        },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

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
  const local = settings.mode === "local";

  // One instance per state directory. The lock is taken before the store opens, so a second instance touches no state.
  mkdirSync(stateDir, { recursive: true });
  releaseLock = acquireInstanceLock(join(stateDir, ".factory.lock"));

  const store = createSqliteStore(dbFileForMode(stateDir, settings.mode));
  const tracker = createTracker({
    client: createFetchGitHubClient({ token: readSecretFile(requireEnv("FACTORY_GITHUB_TOKEN_FILE")) }),
    org: settings.org,
    projectNumber: settings.projectNumber,
    botId: settings.botId,
    targetRepo: settings.targetRepo,
  });
  const docker = createDockerClient(execFileRunner);
  const agent = createOpencodeAgent({
    docker,
    image: requireEnv("FACTORY_RUNNER_IMAGE"),
    proxyUrl: requireEnv("FACTORY_PROXY_URL"),
  });
  // The reviewer (REV-1) needs a review model client, which this entry point does not wire yet. The build half
  // needs a reviewer: without one the orchestrator would pass every review and turn on auto-merge. So it is armed
  // only when a reviewer is set here, and it stays off until then. A queued_for_build item then waits, as in S1.
  const reviewer: Reviewer | undefined = undefined;
  // Local mode has no webhook. The orchestrator starts no intake there, so this one only fills the port.
  const intake: Intake = local
    ? { start: async () => {}, stop: async () => {} }
    : createWebhookIntake({
        secret: readSecretFile(requireEnv("FACTORY_WEBHOOK_SECRET_FILE")),
        rules: rulesFromSettings(settings),
        store,
        port: webhookPort,
      });

  let orch!: Orchestrator;
  const page = createPage({
    ownerLogin: settings.ownerLogin,
    items: () => orch.items(),
    stopFile: join(stateDir, settings.mode, "run", "STOP"),
    agent,
    mode: settings.mode,
    // The fetch button (PAGE-2) exists only in local mode.
    ...(local ? { fetchNow: () => orch.fetchNow() } : {}),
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
    ...(reviewer !== undefined
      ? {
          reviewer,
          cleanRun: makeCleanRun({
            docker,
            image: requireEnv("FACTORY_CLEAN_IMAGE"),
            stateDir,
            command: cleanCommand(),
          }),
        }
      : {}),
    onError: (err) => console.error("factory:", errorText(err)),
  });

  // 0.0.0.0, not loopback: Docker forwards a loopback-published port to the
  // container IP, and the compose file limits host exposure to 127.0.0.1.
  await page.listen(PAGE_PORT, "0.0.0.0");
  await orch.start();
  console.error(
    local
      ? `factory: running in local mode. Private page on ${PAGE_PORT}.`
      : `factory: running. Webhook on port ${webhookPort}, private page on ${PAGE_PORT}.`,
  );
  if (reviewer === undefined) console.error("factory: the build half is off: no reviewer is wired (REV-1).");

  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    await orch.stop();
    await page.close();
    store.close();
    releaseLock?.();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

try {
  await main();
} catch (err: unknown) {
  console.error("factory: failed to start:", errorText(err));
  // Frees the lock taken above. It is unset when another instance holds the lock, so that lock is left alone.
  releaseLock?.();
  process.exitCode = 1;
}
