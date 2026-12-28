import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import lockfile from "proper-lockfile";
import { getConfigPath } from "./config.js";

// Every process must read the current session inside this lock before changing it.
// Lock the directory so first login, atomic config replacement and logout share
// one lock, even when the config file is absent or its directory is read-only.
export async function withSessionLock<T>(action: () => Promise<T>): Promise<T> {
  const directory = dirname(getConfigPath());
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const release = await lockfile.lock(directory, {
    stale: 30_000,
    update: 5_000,
    retries: { retries: 60, minTimeout: 50, maxTimeout: 1_000, randomize: true },
  });
  try {
    return await action();
  } finally {
    await release();
  }
}
