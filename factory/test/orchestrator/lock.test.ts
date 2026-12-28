import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireInstanceLock, InstanceLockError } from "../../src/orchestrator/lock";

let dir: string;
let lockFile: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "factory-lock-"));
  lockFile = join(dir, ".factory.lock");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("acquireInstanceLock", () => {
  it("creates the file and the release removes it", () => {
    expect(existsSync(lockFile)).toBe(false);
    const release = acquireInstanceLock(lockFile);
    expect(existsSync(lockFile)).toBe(true);
    release();
    expect(existsSync(lockFile)).toBe(false);
  });

  it("throws InstanceLockError while another holder is active", () => {
    const release = acquireInstanceLock(lockFile);
    expect(() => acquireInstanceLock(lockFile)).toThrow(InstanceLockError);
    release();
  });

  it("allows a new acquire after release", () => {
    acquireInstanceLock(lockFile)();
    const release = acquireInstanceLock(lockFile);
    expect(existsSync(lockFile)).toBe(true);
    release();
  });

  it("releasing twice is harmless", () => {
    const release = acquireInstanceLock(lockFile);
    release();
    expect(() => release()).not.toThrow();
    expect(existsSync(lockFile)).toBe(false);
  });
});
