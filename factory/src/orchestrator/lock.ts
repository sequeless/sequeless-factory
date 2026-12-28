// The instance lock: one file in the state directory, so a local and a GCP instance (or two of either) never run
// on the same state at once. The file is created exclusively and holds the process ID.
import { closeSync, openSync, rmSync, writeSync } from "node:fs";

/** Another instance holds the lock file. */
export class InstanceLockError extends Error {
  constructor(lockFile: string) {
    super(`${lockFile} is held by another factory instance. If none is running, delete the file and start again.`);
    this.name = "InstanceLockError";
  }
}

/**
 * Takes the lock. Throws InstanceLockError when the file already exists. The returned release closes the file
 * and removes it. Releasing twice is harmless.
 */
export function acquireInstanceLock(lockFile: string): () => void {
  let fd: number;
  try {
    fd = openSync(lockFile, "wx");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new InstanceLockError(lockFile);
    throw err;
  }

  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    closeSync(fd);
    rmSync(lockFile, { force: true });
  };

  try {
    writeSync(fd, `${process.pid}\n`);
  } catch (err) {
    // The file exists but holds no lock yet: remove it, so a failed write does not block the next start.
    release();
    throw err;
  }
  return release;
}
