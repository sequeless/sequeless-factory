import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** `gcp` runs on the GCP instance; `local` runs on one computer with its own state file. */
export type FactoryMode = "gcp" | "local";

// A type alias, not an interface: the test casts Settings to Record<string, unknown>,
// which needs the implicit index signature that only type literals have.
export type Settings = {
  org: string;
  intakeRepo: string;
  targetRepo: string;
  label: string;
  slots: number;
  attempts: number;
  runTimeoutMin: number;
  model: string;
  mode: FactoryMode;
  ownerLogin?: string;
  authorIds?: number[];
  botId?: number;
  projectNumber?: number;
  ollamaBase?: string;
};

export type LiveSettings = Settings &
  Required<Pick<Settings, "ownerLogin" | "authorIds" | "botId" | "projectNumber" | "ollamaBase">>;

export class SettingsError extends Error {
  readonly missing: readonly string[];
  readonly issues: readonly string[];

  constructor(issues: readonly string[], missing: readonly string[] = []) {
    super(`invalid settings: ${problemList(issues, missing).join("; ")}`);
    this.name = "SettingsError";
    this.issues = issues;
    this.missing = missing;
  }
}

interface Rule {
  /** Owner values are required only for live paths. */
  owner: boolean;
  expect: string;
  ok: (v: unknown) => boolean;
}

const nonEmpty = (v: unknown): boolean => typeof v === "string" && v.length > 0;
const posInt = (v: unknown): boolean => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
const posIntList = (v: unknown): boolean => Array.isArray(v) && v.length > 0 && v.every(posInt);
const isMode = (v: unknown): boolean => v === "gcp" || v === "local";

const SCHEMA: Record<keyof Settings, Rule> = {
  org: { owner: false, expect: "a non-empty string", ok: nonEmpty },
  intakeRepo: { owner: false, expect: "a non-empty string", ok: nonEmpty },
  targetRepo: { owner: false, expect: "a non-empty string", ok: nonEmpty },
  label: { owner: false, expect: "a non-empty string", ok: nonEmpty },
  slots: { owner: false, expect: "an integer >= 1", ok: posInt },
  attempts: { owner: false, expect: "an integer >= 1", ok: posInt },
  runTimeoutMin: { owner: false, expect: "an integer >= 1", ok: posInt },
  model: { owner: false, expect: "a non-empty string", ok: nonEmpty },
  mode: { owner: false, expect: '"gcp" or "local"', ok: isMode },
  ownerLogin: { owner: true, expect: "a non-empty string", ok: nonEmpty },
  authorIds: { owner: true, expect: "a non-empty array of integers >= 1", ok: posIntList },
  botId: { owner: true, expect: "an integer >= 1", ok: posInt },
  projectNumber: { owner: true, expect: "an integer >= 1", ok: posInt },
  ollamaBase: { owner: true, expect: "a non-empty string", ok: nonEmpty },
};

const CONFIG_DIR = fileURLToPath(new URL("../../config", import.meta.url));

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The issue texts, then one "missing" entry for each missing key. */
function problemList(issues: readonly string[], missing: readonly string[]): string[] {
  return [...issues, ...missing.map((k) => `missing ${k}`)];
}

/** The local overlay. No local file gives an empty overlay. Throws SettingsError if it is not an object. */
function overlayOf(local: unknown): Record<string, unknown> {
  if (local === undefined) return {};
  if (!isObject(local)) throw new SettingsError(["local settings must be a JSON object"]);
  return local;
}

/** One issue for each key of the merged settings that the schema does not know. */
function unknownKeyIssues(merged: Record<string, unknown>): string[] {
  return Object.keys(merged)
    .filter((key) => !Object.hasOwn(SCHEMA, key))
    .map((key) => `unknown setting "${key}"`);
}

/** Owner values are required only for live paths. */
function isRequired(rule: Rule, live: boolean | undefined): boolean {
  return !rule.owner || Boolean(live);
}

/** A list is copied and frozen. Any other value is returned as it is. */
function frozenCopy(value: unknown): unknown {
  return Array.isArray(value) ? Object.freeze([...value]) : value;
}

/**
 * Overlays `local` on `defaults`, key by key. Neither input is mutated.
 * `local` may be undefined (no local file). Throws SettingsError on any problem.
 */
export function resolveSettings(defaults: unknown, local: unknown, opts: { live: true }): LiveSettings;
export function resolveSettings(defaults: unknown, local?: unknown, opts?: { live?: false }): Settings;
export function resolveSettings(defaults: unknown, local?: unknown, opts: { live?: boolean } = {}): Settings {
  if (!isObject(defaults)) throw new SettingsError(["defaults must be a JSON object"]);

  const merged: Record<string, unknown> = { ...defaults, ...overlayOf(local) };
  const issues = unknownKeyIssues(merged);
  const missing: string[] = [];
  const out: Record<string, unknown> = {};

  for (const [key, rule] of Object.entries(SCHEMA)) {
    const value = Object.hasOwn(merged, key) ? merged[key] : undefined;
    if (value === undefined) {
      if (isRequired(rule, opts.live)) missing.push(key);
    } else if (rule.ok(value)) {
      out[key] = frozenCopy(value);
    } else {
      issues.push(`${key} must be ${rule.expect} (got ${JSON.stringify(value)})`);
    }
  }

  if (issues.length > 0 || missing.length > 0) throw new SettingsError(issues, missing);
  return Object.freeze(out) as unknown as Settings;
}

function readJson(path: string, required: boolean): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if (!required && (e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new SettingsError([`cannot read ${path}: ${(e as Error).message}`]);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new SettingsError([`${path} is not valid JSON`]);
  }
}

/**
 * Reads `settings.json` (required) and `settings.local.json` (optional, git-ignored)
 * from `configDir`, which defaults to `factory/config`.
 */
export function loadSettings(opts: { configDir?: string; live: true }): LiveSettings;
export function loadSettings(opts?: { configDir?: string; live?: false }): Settings;
export function loadSettings(opts: { configDir?: string; live?: boolean } = {}): Settings {
  const dir = opts.configDir ?? CONFIG_DIR;
  const defaults = readJson(join(dir, "settings.json"), true);
  const local = readJson(join(dir, "settings.local.json"), false);
  return opts.live
    ? resolveSettings(defaults, local, { live: true })
    : resolveSettings(defaults, local, { live: false });
}

/** The SQLite file for one mode, inside `stateDir`. Pure: no I/O. */
export function dbFileForMode(stateDir: string, mode: FactoryMode): string {
  return join(stateDir, mode, "factory.db");
}
