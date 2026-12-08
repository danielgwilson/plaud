import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { describeExpiry, tokenExpiry } from "../src/token-info.js";
import { validatePushTarget } from "../src/push.js";

const DAY_S = 86_400;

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

test("tokenExpiry flags close and past expiry, and tolerates a bearer prefix", () => {
  const now = Date.parse("2026-12-07T00:00:00Z");
  const soon = tokenExpiry(`Bearer ${fakeJwt({ exp: now / 1000 + 3 * DAY_S })}`, { now });
  assert.equal(soon.expiresSoon, true);
  assert.equal(soon.expired, false);
  assert.equal(tokenExpiry(fakeJwt({ exp: now / 1000 + 20 * DAY_S }), { now, warnDays: 30 }).expiresSoon, true);

  const past = tokenExpiry(fakeJwt({ exp: now / 1000 - 5 * DAY_S }), { now });
  assert.equal(past.expired, true);
  assert.equal(past.expiresSoon, false);
  assert.equal(describeExpiry(past), "expired 2026-12-02");
});

test("tokenExpiry returns nulls when the token has no readable exp", () => {
  for (const token of ["", "not-a-jwt", "a.b.c", fakeJwt({ sub: "x" })]) {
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
    ["", "plaud"],
  ]) {
    assert.throws(() => validatePushTarget(host, bin), `${host} ${bin}`);
  }
});

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "plaud-auth-it-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// Runs the CLI with no network and no real ssh:
// - fetch is replaced in-process: /user/me and the file list answer 200, or 401 when FAKE_API_REJECT=1.
// - PLAUD_SSH_BIN points at a script that logs its argv and stdin, then answers like a remote plaud.
async function runAuthCli(
  tmp: string,
  args: string[],
  { token, env = {} }: { token: string; env?: Record<string, string> },
) {
  const preload = path.join(tmp, "fake-fetch.mjs");
  await fs.writeFile(
    preload,
    [
      "globalThis.fetch = async (url) => {",
      '  if (process.env.FAKE_API_REJECT === "1") return { ok: false, status: 401, statusText: "Unauthorized", json: async () => ({ detail: "unauthorized" }) };',
      '  const u = String(url);',
      '  const json = u.includes("/user/me") ? { status: 0, data_user: { email: "user@example.com" } } : { status: 0, data_file_list: [] };',
      '  return { ok: true, status: 200, statusText: "OK", json: async () => json };',
      "};",
    ].join("\n"),
  );

  const sshLog = path.join(tmp, "ssh.log");
  const fakeSsh = path.join(tmp, "fake-ssh.mjs");
  await fs.writeFile(
    fakeSsh,
    [
      `#!${process.execPath}`,
      'import fs from "node:fs";',
      "const chunks = [];",
      "for await (const c of process.stdin) chunks.push(c);",
      'const stdin = Buffer.concat(chunks).toString("utf8");',
      "const argv = process.argv.slice(2);",
      "fs.appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify({ argv, stdin }) + \"\\n\");",
      "const command = argv[argv.length - 1];",
      'if (process.env.FAKE_SSH_EXIT === "255") { console.error("ssh: connect to host vi-vm-01 port 22: Connection refused"); process.exit(255); }',
      'if (process.env.FAKE_SSH_EXIT === "127") { console.error("bash: line 1: plaud: command not found"); process.exit(127); }',
      'if (command.includes(" auth set --stdin --json")) { console.log(JSON.stringify({ ok: true, data: { saved: true, tokenRedacted: "eyJhbG…sig" } })); process.exit(0); }',
      'if (command.includes(" doctor --json")) {',
      '  if (process.env.FAKE_REMOTE_DOCTOR === "fail") { console.log(JSON.stringify({ ok: false, error: { code: "CHECK_FAILED" }, meta: { checks: [{ name: "token.valid", ok: false, detail: "unauthorized" }] } })); process.exit(1); }',
      '  console.log(JSON.stringify({ ok: true, data: { checks: [{ name: "token.present", ok: true }, { name: "token.valid", ok: true }] } })); process.exit(0);',
      "}",
      "process.exit(3);",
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
    .map((l) => JSON.parse(l) as { argv: string[]; stdin: string });
  return {
    exitCode,
    stdout: Buffer.concat(out).toString("utf8").trim(),
    stderr: Buffer.concat(err).toString("utf8").trim(),
    calls,
  };
}

test("auth push sends the token on stdin, never in argv or output, then runs doctor on the remote", async () => {
  await withTempDir(async (tmp) => {
    const token = tokenExpiringIn(90);
    const r = await runAuthCli(tmp, ["auth", "push", "vi-vm-01", "--remote-bin", "~/.nvm/versions/node/v24.21.0/bin/plaud", "--json"], {
      token,
    });
    assert.equal(r.exitCode, 0, r.stderr);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.data.host, "vi-vm-01");
    assert.equal(parsed.data.pushed, true);
    assert.equal(parsed.data.remoteDoctor.ok, true);
    assert.equal(Math.round(parsed.data.expiry.daysLeft), 90);

    assert.equal(r.calls.length, 2);
    const [set, doctor] = r.calls;
    assert.deepEqual(set.argv.slice(0, 5), ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "--"]);
    assert.equal(set.argv[5], "vi-vm-01");
    assert.equal(set.argv[6], "~/.nvm/versions/node/v24.21.0/bin/plaud auth set --stdin --json");
    assert.equal(set.stdin.trim(), token);
    assert.equal(doctor.argv[6], "~/.nvm/versions/node/v24.21.0/bin/plaud doctor --json");
    for (const call of r.calls) assert.ok(!call.argv.join(" ").includes(token), "token must not be in ssh argv");
    assert.ok(!r.stdout.includes(token) && !r.stderr.includes(token), "token must not be printed");
  });
});

test("auth push --no-verify skips the remote doctor", async () => {
  await withTempDir(async (tmp) => {
    const r = await runAuthCli(tmp, ["auth", "push", "vi-vm-01", "--no-verify", "--json"], { token: tokenExpiringIn(90) });
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).data.remoteDoctor, null);
    assert.equal(r.calls.length, 1);
  });
});

test("auth push refuses expired, rejected or missing tokens before touching ssh", async () => {
  await withTempDir(async (tmp) => {
    const expired = await runAuthCli(tmp, ["auth", "push", "vi-vm-01", "--json"], { token: tokenExpiringIn(-3) });
    assert.equal(expired.exitCode, 2);
    assert.equal(JSON.parse(expired.stdout).error.code, "AUTH_EXPIRED");
    assert.equal(expired.calls.length, 0);

    const rejected = await runAuthCli(tmp, ["auth", "push", "vi-vm-01", "--json"], {
      token: tokenExpiringIn(90),
      env: { FAKE_API_REJECT: "1" },
    });
    assert.equal(rejected.exitCode, 1);
    assert.equal(JSON.parse(rejected.stdout).error.code, "AUTH_INVALID");
    assert.equal(rejected.calls.length, 0);

    const missing = await runAuthCli(tmp, ["auth", "push", "vi-vm-01", "--json"], { token: "" });
    assert.equal(missing.exitCode, 2);
    assert.equal(JSON.parse(missing.stdout).error.code, "AUTH_MISSING");

    const badHost = await runAuthCli(tmp, ["auth", "push", "-oProxyCommand=x", "--json"], { token: tokenExpiringIn(90) });
    assert.notEqual(badHost.exitCode, 0);
    assert.equal(badHost.calls.length, 0);
  });
});

test("auth push explains ssh failures, a missing remote plaud, and a failing remote doctor", async () => {
  await withTempDir(async (tmp) => {
    const token = tokenExpiringIn(90);
    const down = await runAuthCli(tmp, ["auth", "push", "vi-vm-01", "--json"], { token, env: { FAKE_SSH_EXIT: "255" } });
    assert.equal(down.exitCode, 1);
    const downErr = JSON.parse(down.stdout).error;
    assert.equal(downErr.code, "REMOTE_FAILED");
    assert.match(downErr.message, /Connection refused/);

    const noBin = await runAuthCli(tmp, ["auth", "push", "vi-vm-01", "--json"], { token, env: { FAKE_SSH_EXIT: "127" } });
    assert.equal(noBin.exitCode, 1);
    assert.match(JSON.parse(noBin.stdout).error.message, /--remote-bin/);

    const sick = await runAuthCli(tmp, ["auth", "push", "vi-vm-01", "--json"], { token, env: { FAKE_REMOTE_DOCTOR: "fail" } });
    assert.equal(sick.exitCode, 1);
    const sickOut = JSON.parse(sick.stdout);
    assert.equal(sickOut.error.code, "REMOTE_CHECK_FAILED");
    assert.equal(sickOut.meta.remoteDoctor.ok, false);
  });
});

test("doctor reports token.expiry: fails when expired, warns inside --warn-days", async () => {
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

    const wide = await runAuthCli(tmp, ["doctor", "--json", "--warn-days", "120"], { token: tokenExpiringIn(90) });
    assert.ok(JSON.parse(wide.stdout).data.checks.find((c: any) => c.name === "token.expiry").warning);

    const expired = await runAuthCli(tmp, ["doctor", "--json"], { token: tokenExpiringIn(-1), env: { FAKE_API_REJECT: "1" } });
    assert.equal(expired.exitCode, 1);
    const expiredOut = JSON.parse(expired.stdout);
    assert.equal(expiredOut.ok, false);
    const expiredCheck = expiredOut.meta.checks.find((c: any) => c.name === "token.expiry");
    assert.equal(expiredCheck.ok, false);
    assert.match(expiredCheck.detail, /^expired /);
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
    assert.match(status.stdout, /token expires \d{4}-\d{2}-\d{2} \((29|30) days left\)/);
  });
});
