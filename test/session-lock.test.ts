import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, stat, utimes, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import lockfile from "proper-lockfile";
import { getConfigPath } from "../src/config.js";
import { withSessionLock } from "../src/session-lock.js";

async function withTempConfig(action: (dir: string) => Promise<void>) {
  const home = await mkdtemp(path.join(tmpdir(), "session-lock-test-"));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = home;
  try {
    await action(path.dirname(getConfigPath()));
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
}

test("separate CLI processes cannot overlap, even before first login", async () => {
  await withTempConfig(async (dir) => {
    const worker = `
      import { withSessionLock } from "./src/session-lock.ts";
      import { writeFile, unlink } from "node:fs/promises";
      import { setTimeout } from "node:timers/promises";
      await withSessionLock(async () => {
        const marker = process.argv[1];
        await writeFile(marker, "", { flag: "wx" });
        await setTimeout(200);
        await unlink(marker);
      });
    `;
    const run = promisify(execFile);
    const workers = Array.from({ length: 3 }, () =>
      run(process.execPath, ["--import", "tsx", "--input-type=module", "-e", worker, path.join(dir, "busy")], {
        cwd: new URL("../", import.meta.url),
        env: { ...process.env, XDG_CONFIG_HOME: path.dirname(dir) },
      }),
    );
    const results = await Promise.allSettled(workers);
    for (const result of results) if (result.status === "rejected") throw result.reason;
    await assert.rejects(stat(getConfigPath()), { code: "ENOENT" });
    await assert.rejects(stat(dir + ".lock"), { code: "ENOENT" });
  });
});

test("a thrown action releases the lock and preserves the original error", async () => {
  await withTempConfig(async (dir) => {
    const failure = new Error("renewal failed");
    await assert.rejects(withSessionLock(async () => { throw failure; }), (error) => error === failure);
    await assert.rejects(stat(dir + ".lock"), { code: "ENOENT" });
    assert.equal(await withSessionLock(async () => "ok"), "ok");
  });
});

test("the action never runs after exhausting lock retries", async (t) => {
  await withTempConfig(async () => {
    const timeout = Object.assign(new Error("busy"), { code: "ELOCKED" });
    t.mock.method(lockfile, "lock", async () => { throw timeout; });
    const action = t.mock.fn(async () => "unexpected");
    await assert.rejects(withSessionLock(action), { code: "ELOCKED" });
    assert.equal(action.mock.callCount(), 0);
  });
});

test("abandoned locks recover after the owner's heartbeat stops", async () => {
  await withTempConfig(async (dir) => {
    const stale = new Date(Date.now() - 120_000);
    await mkdir(dir + ".lock");
    await utimes(dir + ".lock", stale, stale);
    assert.equal(await withSessionLock(async () => "recovered"), "recovered");
  });
});
