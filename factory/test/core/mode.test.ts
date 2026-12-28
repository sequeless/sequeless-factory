import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { dbFileForMode, resolveSettings, SettingsError, type FactoryMode } from "../../src/core/settings";

const DEFAULTS = {
  org: "sequeless",
  intakeRepo: "sequeless/sequeless-home",
  targetRepo: "sequeless/sequeless-prototype",
  label: "factory",
  slots: 1,
  attempts: 1,
  runTimeoutMin: 60,
  model: "qwen-agent:latest",
  mode: "gcp",
};

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");

describe("mode setting", () => {
  it("defaults to gcp from the committed settings.json", () => {
    const raw = JSON.parse(readFileSync(join(repoRoot, "factory/config/settings.json"), "utf8")) as {
      mode?: unknown;
    };
    expect(raw.mode).toBe("gcp");
  });

  it.each(["gcp", "local"] as const)("accepts mode %s and returns it on the frozen result", (mode) => {
    const s = resolveSettings(DEFAULTS, { mode });
    expect(s.mode).toBe(mode satisfies FactoryMode);
    expect(Object.isFrozen(s)).toBe(true);
  });

  it("keeps the default mode when the local file sets nothing", () => {
    expect(resolveSettings(DEFAULTS, undefined).mode).toBe("gcp");
  });

  it.each(["GCP", "Local", "local ", " gcp", "", "docker", 1, null, true])(
    "rejects mode %j with an issue naming mode",
    (value) => {
      try {
        resolveSettings(DEFAULTS, { mode: value });
        expect.unreachable("must throw");
      } catch (e) {
        expect(e).toBeInstanceOf(SettingsError);
        expect((e as SettingsError).issues.join(" ")).toContain("mode");
      }
    },
  );

  it("treats a missing mode in the defaults as an error", () => {
    const { mode: _m, ...noMode } = DEFAULTS;
    expect(() => resolveSettings(noMode, undefined)).toThrow(SettingsError);
  });

  it("does not mutate its inputs", () => {
    const d = structuredClone(DEFAULTS);
    const l = { mode: "local" };
    resolveSettings(d, l);
    expect(d).toEqual(DEFAULTS);
    expect(l).toEqual({ mode: "local" });
  });
});

describe("dbFileForMode", () => {
  it("puts the gcp database in a gcp subdirectory", () => {
    expect(dbFileForMode("state", "gcp")).toBe(join("state", "gcp", "factory.db"));
  });

  it("puts the local database in a local subdirectory", () => {
    expect(dbFileForMode("state", "local")).toBe(join("state", "local", "factory.db"));
  });

  it("gives different paths for the two modes", () => {
    expect(dbFileForMode("state", "gcp")).not.toBe(dbFileForMode("state", "local"));
  });

  it("ignores a trailing slash on the state directory", () => {
    expect(dbFileForMode("state/", "local")).toBe(dbFileForMode("state", "local"));
    expect(dbFileForMode("state/", "gcp")).toBe(dbFileForMode("state", "gcp"));
  });

  it("joins an absolute state directory", () => {
    expect(dbFileForMode("/var/lib/factory", "local")).toBe(join("/var/lib/factory", "local", "factory.db"));
  });
});
