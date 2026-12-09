import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { describeExpiry, tokenExpiry } from "../src/token-info.js";
import { remoteCommand, validatePushTarget } from "../src/push.js";

const DAY_S = 86_400;
const REMOTE_BIN = "~/.nvm/versions/node/v24.0.0/bin/plaud";

// Synthetic JWT built at runtime (never a literal token in the repo).
function fakeJwt(payload: Record<string, unknown>): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${enc({ alg: "HS256", typ: "UT" })}.${enc(payload)}.synthetic-signature`;
}

function tokenExpiringIn(days: number): string {
  const now = Math.floor(Date.now() / 1000);
  return fakeJwt({ sub: "synthetic-user", client_id: "web", iat: now - 10 * DAY_S, exp: now + Math.round(days * DAY_S) });
}

test("tokenExpiry reads exp and iat and counts days left", () => {
  const now = Date.parse("2026-12-07T00:00:00Z");
  const token = fakeJwt({ iat: now / 1000 - 200 * DAY_S, exp: now / 1000 + 93 * DAY_S });
  const e = tokenExpiry(token, { now });
  assert.equal(e.expiresAt, "2027-03-10T00:00:00.000Z");
  assert.equal(e.issuedAt, "2026-05-21T00:00:00.000Z");
  assert.equal(e.daysLeft, 93);
  assert.equal(e.expired, false);
  assert.equal(e.expiresSoon, false);
  assert.equal(describeExpiry(e), "expires 2027-03-10 (93 days left)");
});

test("tokenExpiry flags close and past expiry on exact time, and tolerates a bearer prefix", () => {
  const now = Date.parse("2026-12-07T00:00:00Z");
  const soon = tokenExpiry(`Bearer ${fakeJwt({ exp: now / 1000 + 3 * DAY_S })}`, { now });
  assert.equal(soon.expiresSoon, true);
  assert.equal(soon.expired, false);
  assert.equal(tokenExpiry(fakeJwt({ exp: now / 1000 + 20 * DAY_S }), { now, warnDays: 30 }).expiresSoon, true);
  // 0 means never warn, even in the last hour.
  assert.equal(tokenExpiry(fakeJwt({ exp: now / 1000 + 3000 }), { now, warnDays: 0 }).expiresSoon, false);
  // 14.04 days left is not within 14.
  assert.equal(tokenExpiry(fakeJwt({ exp: now / 1000 + 14.04 * DAY_S }), { now }).expiresSoon, false);

  const past = tokenExpiry(fakeJwt({ exp: now / 1000 - 5 * DAY_S }), { now });
  assert.equal(past.expired, true);
  assert.equal(past.expiresSoon, false);
  assert.equal(describeExpiry(past), "expired 2026-12-02");

  const hours = tokenExpiry(fakeJwt({ exp: now / 1000 + 23 * 3600 }), { now });
  assert.equal(describeExpiry(hours), "expires 2026-12-07 (less than a day left)");
});

test("tokenExpiry treats unreadable or out-of-range claims as no expiry instead of crashing", () => {
  for (const token of ["", "not-a-jwt", "a.b.c", fakeJwt({ sub: "x" }), fakeJwt({ exp: 1e13 }), fakeJwt({ exp: true }), fakeJwt({ exp: "1700000000" }), fakeJwt({ exp: [5] })]) {
    const e = tokenExpiry(token);
    assert.equal(e.expiresAt, null, token);
    assert.equal(e.expired, null, token);
    assert.equal(describeExpiry(e), "no expiry in token");
  }
});

test("validatePushTarget allows aliases, user@host and remote paths, and rejects shell syntax", () => {
  for (const [host, bin] of [
    ["vi-vm-01", "plaud"],
    ["azureuser@10.0.0.4", "~/.nvm/versions/node/v24.21.0/bin/plaud"],
    ["box.example.com", "/usr/local/bin/plaud"],
  ]) {
    assert.doesNotThrow(() => validatePushTarget(host, bin), `${host} ${bin}`);
  }
  for (const [host, bin] of [
    ["-oProxyCommand=evil", "plaud"],
    ["host name", "plaud"],
    ["vi-vm-01", "plaud; rm -rf ~"],
    ["vi-vm-01", "$(whoami)"],
    ["vi-vm-01", "-v"],
    ["vi-vm-01", "plaud auth"],
    ["vi-vm-01", "~root/plaud"],
    ["vi-vm-01", "~+/plaud"],
    ["", "plaud"],
  ]) {
    assert.throws(() => validatePushTarget(host, bin), `${host} ${bin}`);
  }
});

test("remoteCommand puts a path's folder first on PATH and spells ~/ as $HOME", () => {
  assert.equal(remoteCommand("plaud", "doctor --json"), "plaud doctor --json");
  assert.equal(
    remoteCommand("~/.nvm/versions/node/v24.21.0/bin/plaud", "auth set --stdin --json"),
    'PATH="$HOME"/.nvm/versions/node/v24.21.0/bin:"$PATH" "$HOME"/.nvm/versions/node/v24.21.0/bin/plaud auth set --stdin --json',
  );
  assert.equal(remoteCommand("/usr/local/bin/plaud", "doctor --json"), 'PATH=/usr/local/bin:"$PATH" /usr/local/bin/plaud doctor --json');
});

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "plaud-auth-it-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

type SshCall = { argv: string[]; stdin: string; envHasToken: boolean };

// Runs the CLI with no network and no real ssh, but with a real remote:
// - fetch is replaced in-process (local and "remote"): 200 for /user/me and the file list,
//   401 when FAKE_API_REJECT=1, 503 when FAKE_API_DOWN=1.
// - PLAUD_SSH_BIN is a fake ssh that logs argv/stdin, then runs the command with /bin/sh in a
//   bare environment: HOME is a fake remote home, PATH has no node. The remote `plaud` is this
//   repo's built CLI, installed like nvm does (plaud and node side by side in one bin folder),
//   so the test fails if push relies on node being on the remote PATH.
async function runAuthCli(
  tmp: string,
  args: string[],
  { token, env = {}, remoteToken }: { token: string; env?: Record<string, string>; remoteToken?: string },
) {
  const preload = path.join(tmp, "fake-fetch.mjs");
  await fs.writeFile(
    preload,
    [
      "globalThis.fetch = async (url) => {",
      '  if (process.env.FAKE_API_REJECT === "1") return { ok: false, status: 401, statusText: "Unauthorized", json: async () => ({ detail: "unauthorized" }) };',
      '  if (process.env.FAKE_API_DOWN === "1") return { ok: false, status: 503, statusText: "Unavailable", json: async () => ({ detail: "down" }) };',
      "  const u = String(url);",
      '  const json = u.includes("/user/me") ? { status: 0, data_user: { email: "user@example.com" } } : { status: 0, data_file_list: [] };',
      '  return { ok: true, status: 200, statusText: "OK", json: async () => json };',
      "};",
    ].join("\n"),
  );

  const remoteHome = path.join(tmp, "remote");
  const nvmBin = path.join(remoteHome, ".nvm/versions/node/v24.0.0/bin");
  const emptyBin = path.join(tmp, "empty-bin");
  await fs.mkdir(nvmBin, { recursive: true });
  await fs.mkdir(emptyBin, { recursive: true });
  await fs.symlink(process.execPath, path.join(nvmBin, "node")).catch(() => {});
  await fs.symlink(path.resolve(process.cwd(), "dist/cli.js"), path.join(nvmBin, "plaud")).catch(() => {});
  if (remoteToken) {
    await fs.mkdir(path.join(remoteHome, ".config/plaud"), { recursive: true });
    await fs.writeFile(path.join(remoteHome, ".config/plaud/config.json"), JSON.stringify({ authToken: remoteToken }));
  }

  const sshLog = path.join(tmp, "ssh.log");
  const fakeSsh = path.join(tmp, "fake-ssh.mjs");
  await fs.writeFile(
    fakeSsh,
    [
      `#!${process.execPath}`,
      'import fs from "node:fs";',
      'import { spawn, spawnSync } from "node:child_process";',
      "const chunks = [];",
      "for await (const c of process.stdin) chunks.push(c);",
      'const stdin = Buffer.concat(chunks).toString("utf8");',
      "const argv = process.argv.slice(2);",
      "fs.appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify({ argv, stdin, envHasToken: !!process.env.PLAUD_AUTH_TOKEN }) + \"\\n\");",
      'if (process.env.FAKE_SSH_EXIT === "255") { console.error("ssh: connect to host vi-vm-01 port 22: Connection refused"); process.exit(255); }',
      // Hang like a wrapper whose child keeps the pipes open after ssh is killed.
      'if (process.env.FAKE_SSH_HANG === "1") { spawn("sleep", ["15"], { stdio: "inherit" }); setInterval(() => {}, 1000); }',
      "else {",
      "  const remoteEnv = { PATH: process.env.FAKE_EMPTY_BIN, HOME: process.env.FAKE_REMOTE_HOME, NODE_OPTIONS: process.env.NODE_OPTIONS };",
      '  if (process.env.FAKE_REMOTE_ENV_TOKEN) remoteEnv.PLAUD_AUTH_TOKEN = process.env.FAKE_REMOTE_ENV_TOKEN;',
      '  if (process.env.FAKE_REMOTE_API_REJECT) remoteEnv.FAKE_API_REJECT = "1";',
      '  const r = spawnSync("/bin/sh", ["-c", argv[argv.length - 1]], { input: stdin, env: remoteEnv, stdio: ["pipe", "inherit", "inherit"] });',
      "  process.exit(r.status ?? 1);",
      "}",
    ].join("\n"),
  );
  await fs.chmod(fakeSsh, 0o755);
  await fs.writeFile(sshLog, "");

  const child = spawn(process.execPath, [path.resolve(process.cwd(), "dist/cli.js"), ...args], {
    env: {
      ...process.env,
      XDG_CONFIG_HOME: path.join(tmp, "config"),
      PLAUD_AUTH_TOKEN: token,
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
      PLAUD_SSH_BIN: fakeSsh,
      FAKE_SSH_LOG: sshLog,
      FAKE_REMOTE_HOME: remoteHome,
      FAKE_EMPTY_BIN: emptyBin,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout.on("data", (d) => out.push(d));
  child.stderr.on("data", (d) => err.push(d));
  const exitCode: number = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 0));
  });
  const calls = (await fs.readFile(sshLog, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as SshCall);
  const remoteConfig = await fs
    .readFile(path.join(remoteHome, ".config/plaud/config.json"), "utf8")
    .then((t) => JSON.parse(t).authToken as string)
    .catch(() => null);
  return {
    exitCode,
    stdout: Buffer.concat(out).toString("utf8").trim(),
    stderr: Buffer.concat(err).toString("utf8").trim(),
    calls,
    remoteConfig,
  };
}

test("auth push saves the token on an nvm-only remote via ssh stdin, then confirms doctor uses it", async () => {
  await withTempDir(async (tmp) => {
    const token = tokenExpiringIn(90);
    const r = await runAuthCli(tmp, ["auth", "push", "vi-vm-01", "--remote-bin", REMOTE_BIN, "--json"], { token });
    assert.equal(r.exitCode, 0, r.stdout + r.stderr);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.data.pushed, true);
    assert.equal(parsed.data.remoteBefore.hasToken, false);
    assert.equal(parsed.data.remoteDoctor.ok, true);
    assert.equal(parsed.data.remoteDoctor.sameToken, true);
    assert.equal(r.remoteConfig, token, "the remote config holds the pushed token");

    assert.deepEqual(
      r.calls.map((c) => c.argv[c.argv.length - 1].split(" ").slice(-2).join(" ")),
      ["show --json", "--stdin --json", "doctor --json"],
    );
    for (const call of r.calls) {
      assert.deepEqual(call.argv.slice(0, 7), ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "--", "vi-vm-01"]);
      assert.ok(!call.argv.join(" ").includes(token), "token must not be in ssh argv");
      assert.equal(call.envHasToken, false, "PLAUD_AUTH_TOKEN must not reach ssh's environment");
    }
    assert.equal(r.calls[1].stdin.trim(), token);
    assert.ok(!r.stdout.includes(token) && !r.stderr.includes(token), "token must not be printed");
  });
});

test("auth push --no-verify skips the remote doctor", async () => {
  await withTempDir(async (tmp) => {
    const r = await runAuthCli(tmp, ["auth", "push", "vi-vm-01", "--remote-bin", REMOTE_BIN, "--no-verify", "--json"], { token: tokenExpiringIn(90) });
    assert.equal(r.exitCode, 0, r.stdout + r.stderr);
    assert.equal(JSON.parse(r.stdout).data.remoteDoctor, null);
    assert.equal(r.calls.length, 2);
  });
});

test("auth push won't replace a remote token that lasts longer, unless --force", async () => {
  await withTempDir(async (tmp) => {
    const local = tokenExpiringIn(10);
    const remote = tokenExpiringIn(200);
    const refused = await runAuthCli(tmp, ["auth", "push", "vi-vm-01", "--remote-bin", REMOTE_BIN, "--json"], { token: local, remoteToken: remote });
    assert.equal(refused.exitCode, 2);
    const out = JSON.parse(refused.stdout);
    assert.equal(out.error.code, "REMOTE_NEWER");
    assert.match(out.error.message, /--force/);
    assert.equal(refused.remoteConfig, remote, "remote token untouched");
    assert.equal(refused.calls.length, 1);

    const forced = await runAuthCli(tmp, ["auth", "push", "vi-vm-01", "--remote-bin", REMOTE_BIN, "--force", "--json"], { token: local, remoteToken: remote });
    assert.equal(forced.exitCode, 0, forced.stdout + forced.stderr);
    assert.equal(forced.remoteConfig, local);
  });
});

test("auth push fails when the remote plaud keeps using another token (env override)", async () => {
  await withTempDir(async (tmp) => {
    const r = await runAuthCli(tmp, ["auth", "push", "vi-vm-01", "--remote-bin", REMOTE_BIN, "--json"], {
      token: tokenExpiringIn(90),
      env: { FAKE_REMOTE_ENV_TOKEN: tokenExpiringIn(50) },
    });
    assert.equal(r.exitCode, 1);
    const out = JSON.parse(r.stdout);
    assert.equal(out.error.code, "REMOTE_CHECK_FAILED");
    assert.match(out.error.message, /PLAUD_AUTH_TOKEN/);
    assert.equal(out.meta.remoteDoctor.sameToken, false);
  });
});

test("auth push refuses expired, rejected or missing tokens and bad hosts before touching ssh", async () => {
  await withTempDir(async (tmp) => {
    const expired = await runAuthCli(tmp, ["auth", "push", "vi-vm-01", "--json"], { token: tokenExpiringIn(-3) });
    assert.equal(expired.exitCode, 2);
    assert.equal(JSON.parse(expired.stdout).error.code, "AUTH_EXPIRED");
    assert.equal(expired.calls.length, 0);

    const rejected = await runAuthCli(tmp, ["auth", "push", "vi-vm-01", "--json"], { token: tokenExpiringIn(90), env: { FAKE_API_REJECT: "1" } });
    assert.equal(rejected.exitCode, 1);
    assert.equal(JSON.parse(rejected.stdout).error.code, "AUTH_INVALID");
    assert.equal(rejected.calls.length, 0);

    const down = await runAuthCli(tmp, ["auth", "push", "vi-vm-01", "--json"], { token: tokenExpiringIn(90), env: { FAKE_API_DOWN: "1" } });
    assert.equal(down.exitCode, 1);
    const downErr = JSON.parse(down.stdout).error;
    assert.equal(downErr.code, "UPSTREAM_5XX");
    assert.equal(downErr.retryable, true);
    assert.doesNotMatch(downErr.message, /login/, "an outage must not send anyone to log in again");
    assert.equal(down.calls.length, 0);

    const missing = await runAuthCli(tmp, ["auth", "push", "vi-vm-01", "--json"], { token: "" });
    assert.equal(missing.exitCode, 2);
    assert.equal(JSON.parse(missing.stdout).error.code, "AUTH_MISSING");

    const badHost = await runAuthCli(tmp, ["auth", "push", "--json", "--", "-oProxyCommand=x"], { token: tokenExpiringIn(90) });
    assert.equal(badHost.exitCode, 2);
    assert.equal(JSON.parse(badHost.stdout).error.code, "VALIDATION");
    assert.equal(badHost.calls.length, 0);
  });
});

test("auth push explains ssh failures, a remote without plaud or node, and a failing remote doctor", async () => {
  await withTempDir(async (tmp) => {
    const token = tokenExpiringIn(90);
    const refused = await runAuthCli(tmp, ["auth", "push", "vi-vm-01", "--json"], { token, env: { FAKE_SSH_EXIT: "255" } });
    assert.equal(refused.exitCode, 1);
    const refusedErr = JSON.parse(refused.stdout).error;
    assert.equal(refusedErr.code, "REMOTE_FAILED");
    assert.match(refusedErr.message, /Connection refused.*Nothing was pushed/);

    const noBin = await runAuthCli(tmp, ["auth", "push", "vi-vm-01", "--json"], { token });
    assert.equal(noBin.exitCode, 1);
    assert.match(JSON.parse(noBin.stdout).error.message, /was not found on the remote.*--remote-bin/);

    // plaud's real path but with no node beside it and none on PATH: the shebang can't run.
    const lonely = path.join(tmp, "remote/lonely");
    await fs.mkdir(lonely, { recursive: true });
    await fs.symlink(path.resolve(process.cwd(), "dist/cli.js"), path.join(lonely, "plaud"));
    const noNode = await runAuthCli(tmp, ["auth", "push", "vi-vm-01", "--remote-bin", "~/lonely/plaud", "--json"], { token });
    assert.equal(noNode.exitCode, 1);
    assert.match(JSON.parse(noNode.stdout).error.message, /no "node"/);

    const sick = await runAuthCli(tmp, ["auth", "push", "vi-vm-01", "--remote-bin", REMOTE_BIN, "--json"], { token, env: { FAKE_REMOTE_API_REJECT: "1" } });
    assert.equal(sick.exitCode, 1);
    const sickOut = JSON.parse(sick.stdout);
    assert.equal(sickOut.error.code, "REMOTE_CHECK_FAILED");
    assert.equal(sickOut.meta.remoteDoctor.ok, false);

    const noSsh = await runAuthCli(tmp, ["auth", "push", "vi-vm-01", "--json"], { token, env: { PLAUD_SSH_BIN: path.join(tmp, "no-such-ssh") } });
    assert.equal(noSsh.exitCode, 1);
    const noSshErr = JSON.parse(noSsh.stdout).error;
    assert.equal(noSshErr.code, "REMOTE_FAILED");
    assert.match(noSshErr.message, /could not start ssh/);
  });
});

test("auth push stops waiting when ssh hangs, even if a child keeps its pipes open", async () => {
  await withTempDir(async (tmp) => {
    const started = Date.now();
    const r = await runAuthCli(tmp, ["auth", "push", "vi-vm-01", "--json"], {
      token: tokenExpiringIn(90),
      env: { FAKE_SSH_HANG: "1", PLAUD_SSH_TIMEOUT_MS: "300" },
    });
    assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`);
    assert.equal(r.exitCode, 1);
    const out = JSON.parse(r.stdout);
    assert.equal(out.error.code, "REMOTE_TIMEOUT");
    assert.equal(out.error.retryable, true);
    assert.match(out.error.message, /Nothing was pushed/);
  });
});

test("doctor reports token.expiry: fails when expired, warns inside --warn-days, 0 never warns", async () => {
  await withTempDir(async (tmp) => {
    const fine = await runAuthCli(tmp, ["doctor", "--json"], { token: tokenExpiringIn(90) });
    assert.equal(fine.exitCode, 0, fine.stderr);
    const fineCheck = JSON.parse(fine.stdout).data.checks.find((c: any) => c.name === "token.expiry");
    assert.equal(fineCheck.ok, true);
    assert.match(fineCheck.detail, /^expires \d{4}-\d{2}-\d{2} \((89|90) days left\)$/);
    assert.equal(fineCheck.warning, undefined);

    const soon = await runAuthCli(tmp, ["doctor", "--json"], { token: tokenExpiringIn(5) });
    assert.equal(soon.exitCode, 0, "a warning alone must not fail doctor");
    const soonOut = JSON.parse(soon.stdout);
    assert.equal(soonOut.ok, true);
    assert.match(soonOut.data.checks.find((c: any) => c.name === "token.expiry").warning, /plaud auth login --force/);
    assert.equal(soonOut.data.expiry.expiresSoon, true);

    const never = await runAuthCli(tmp, ["doctor", "--json", "--warn-days", "0"], { token: tokenExpiringIn(5) });
    assert.equal(JSON.parse(never.stdout).data.checks.find((c: any) => c.name === "token.expiry").warning, undefined);

    const wide = await runAuthCli(tmp, ["doctor", "--json", "--warn-days", "120"], { token: tokenExpiringIn(90) });
    assert.ok(JSON.parse(wide.stdout).data.checks.find((c: any) => c.name === "token.expiry").warning);

    const bad = await runAuthCli(tmp, ["doctor", "--json", "--warn-days", "abc"], { token: tokenExpiringIn(90) });
    assert.equal(bad.exitCode, 2);
    assert.equal(JSON.parse(bad.stdout).error.code, "VALIDATION");

    // Expired alone fails doctor, even while the API still answers.
    const expired = await runAuthCli(tmp, ["doctor", "--json"], { token: tokenExpiringIn(-1) });
    assert.equal(expired.exitCode, 1);
    const expiredOut = JSON.parse(expired.stdout);
    assert.equal(expiredOut.ok, false);
    const expiredCheck = expiredOut.meta.checks.find((c: any) => c.name === "token.expiry");
    assert.equal(expiredCheck.ok, false);
    assert.match(expiredCheck.detail, /^expired /);
    assert.equal(expiredOut.meta.checks.find((c: any) => c.name === "token.valid").ok, true);
    assert.equal(expiredOut.meta.expiry.expired, true);
  });
});

test("auth show and auth status include the expiry", async () => {
  await withTempDir(async (tmp) => {
    const show = await runAuthCli(tmp, ["auth", "show", "--json"], { token: tokenExpiringIn(30) });
    assert.equal(show.exitCode, 0, show.stderr);
    assert.equal(Math.round(JSON.parse(show.stdout).data.expiry.daysLeft), 30);

    const status = await runAuthCli(tmp, ["auth", "status"], { token: tokenExpiringIn(30) });
    assert.equal(status.exitCode, 0, status.stderr);
    assert.match(status.stdout, /Token expires \d{4}-\d{2}-\d{2} \((29|30) days left\)/);
  });
});
