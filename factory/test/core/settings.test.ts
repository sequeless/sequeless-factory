import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadSettings, resolveSettings, SettingsError } from "../../src/core/settings";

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
const OWNER = {
  ownerLogin: "owner",
  authorIds: [42],
  botId: 7,
  projectNumber: 3,
  ollamaBase: "http://llm-proxy:11434",
};
const OWNER_KEYS = Object.keys(OWNER).sort();

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");

describe("committed files", () => {
  it("settings.json holds exactly the nine defaults and no owner value", () => {
    const raw = JSON.parse(readFileSync(join(repoRoot, "factory/config/settings.json"), "utf8"));
    expect(raw).toEqual(DEFAULTS);
  });

  it(".gitignore lists the local settings file and node_modules", () => {
    const lines = readFileSync(join(repoRoot, ".gitignore"), "utf8").split("\n").map((l) => l.trim());
    expect(lines).toContain("factory/config/settings.local.json");
    expect(lines).toContain("node_modules/");
  });
});

describe("resolveSettings", () => {
  it("returns the defaults when there is no local file", () => {
    expect(resolveSettings(DEFAULTS, undefined)).toEqual(DEFAULTS);
  });

  it("lets the local values override defaults key by key", () => {
    const s = resolveSettings(DEFAULTS, { model: "other:1", slots: 2 });
    expect(s.model).toBe("other:1");
    expect(s.slots).toBe(2);
    expect(s.org).toBe("sequeless");
    expect(s.attempts).toBe(1);
  });

  it("merges owner values from the local file", () => {
    expect(resolveSettings(DEFAULTS, OWNER)).toEqual({ ...DEFAULTS, ...OWNER });
  });

  it("does not mutate its inputs and returns a frozen result", () => {
    const d = structuredClone(DEFAULTS);
    const l = { slots: 3 };
    const s = resolveSettings(d, l);
    expect(d).toEqual(DEFAULTS);
    expect(l).toEqual({ slots: 3 });
    expect(Object.isFrozen(s)).toBe(true);
  });

  it("accepts missing owner values when not live", () => {
    const s = resolveSettings(DEFAULTS, undefined, { live: false });
    for (const k of OWNER_KEYS) expect((s as Record<string, unknown>)[k]).toBeUndefined();
  });

  it("requires every owner value when live and lists all missing names", () => {
    try {
      resolveSettings(DEFAULTS, undefined, { live: true });
      expect.unreachable("must throw");
    } catch (e) {
      expect(e).toBeInstanceOf(SettingsError);
      expect([...(e as SettingsError).missing].sort()).toEqual(OWNER_KEYS);
    }
  });

  it("lists only the absent owner values when live", () => {
    const { botId: _b, ollamaBase: _o, ...partial } = OWNER;
    try {
      resolveSettings(DEFAULTS, partial, { live: true });
      expect.unreachable("must throw");
    } catch (e) {
      expect(e).toBeInstanceOf(SettingsError);
      expect([...(e as SettingsError).missing].sort()).toEqual(["botId", "ollamaBase"]);
    }
  });

  it("returns all owner values when live and complete", () => {
    const s = resolveSettings(DEFAULTS, OWNER, { live: true });
    expect(s.ownerLogin).toBe("owner");
    expect(s.authorIds).toEqual([42]);
    expect(s.botId).toBe(7);
    expect(s.projectNumber).toBe(3);
    expect(s.ollamaBase).toBe("http://llm-proxy:11434");
  });

  it("rejects an unknown key and names it", () => {
    expect(() => resolveSettings(DEFAULTS, { slotz: 2 })).toThrow(SettingsError);
    try {
      resolveSettings(DEFAULTS, { slotz: 2 });
    } catch (e) {
      expect((e as SettingsError).issues.join(" ")).toContain("slotz");
    }
  });

  it.each([
    ["slots", 0],
    ["slots", 1.5],
    ["slots", "2"],
    ["attempts", -1],
    ["runTimeoutMin", 0],
    ["model", ""],
    ["label", 5],
    ["authorIds", []],
    ["authorIds", ["1"]],
    ["authorIds", [1.5]],
    ["botId", "7"],
    ["projectNumber", null],
    ["ownerLogin", ""],
  ])("rejects a wrong value for %s: %j", (key, value) => {
    try {
      resolveSettings(DEFAULTS, { [key]: value });
      expect.unreachable("must throw");
    } catch (e) {
      expect(e).toBeInstanceOf(SettingsError);
      expect((e as SettingsError).issues.join(" ")).toContain(key);
    }
  });

  it("rejects defaults that are not an object or lack a default", () => {
    expect(() => resolveSettings(null, undefined)).toThrow(SettingsError);
    const { model: _m, ...noModel } = DEFAULTS;
    expect(() => resolveSettings(noModel, undefined)).toThrow(SettingsError);
  });

  it("rejects a local file that is not an object", () => {
    expect(() => resolveSettings(DEFAULTS, [1, 2])).toThrow(SettingsError);
    expect(() => resolveSettings(DEFAULTS, "x")).toThrow(SettingsError);
  });
});

describe("loadSettings", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "factory-settings-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads the defaults when the local file is absent", () => {
    writeFileSync(join(dir, "settings.json"), JSON.stringify(DEFAULTS));
    expect(loadSettings({ configDir: dir })).toEqual(DEFAULTS);
  });

  it("overlays settings.local.json on settings.json", () => {
    writeFileSync(join(dir, "settings.json"), JSON.stringify(DEFAULTS));
    writeFileSync(join(dir, "settings.local.json"), JSON.stringify({ ...OWNER, slots: 2 }));
    expect(loadSettings({ configDir: dir, live: true })).toEqual({ ...DEFAULTS, ...OWNER, slots: 2 });
  });

  it("throws for live without owner values", () => {
    writeFileSync(join(dir, "settings.json"), JSON.stringify(DEFAULTS));
    expect(() => loadSettings({ configDir: dir, live: true })).toThrow(SettingsError);
  });

  it("throws when settings.json is missing", () => {
    expect(() => loadSettings({ configDir: dir })).toThrow(SettingsError);
  });

  it("throws on malformed JSON in either file", () => {
    writeFileSync(join(dir, "settings.json"), "{not json");
    expect(() => loadSettings({ configDir: dir })).toThrow(SettingsError);
    writeFileSync(join(dir, "settings.json"), JSON.stringify(DEFAULTS));
    writeFileSync(join(dir, "settings.local.json"), "{not json");
    expect(() => loadSettings({ configDir: dir })).toThrow(SettingsError);
  });
});
