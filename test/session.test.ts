// Renewable sessions (since late 2026): a 24-hour workspace token ("WT") plus a refresh token
// ("WRT") whose own end date is fixed when the session starts. Tokens here are built at runtime.
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  credentialExpiry,
  describeCredential,
  isRefreshToken,
  sessionFromWebStorage,
  tokenKind,
  workspaceIdOf,
} from "../src/token-info.js";

const HOUR_S = 3600;
const DAY_S = 86_400;
const WID = "wsSynthetic01";

function jwt(typ: string, payload: Record<string, unknown>): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${enc({ alg: "HS256", typ })}.${enc(payload)}.synthetic-signature`;
}
const now = () => Math.floor(Date.now() / 1000);
// A workspace token that ends in `secondsLeft`, and a refresh token that ends in `daysLeft` days.
const wt = (secondsLeft: number, tag = "a") => jwt("WT", { sub: "u", wid: WID, tag, iat: now() - 60, exp: now() + secondsLeft });
const wrt = (daysLeft: number, tag = "a") => jwt("WRT", { sub: "u", wid: WID, tag, iat: now() - 60, exp: now() + Math.round(daysLeft * DAY_S) });
const fixed = (daysLeft: number) => jwt("UT", { sub: "u", client_id: "web", iat: now() - 200 * DAY_S, exp: now() + Math.round(daysLeft * DAY_S) });

test("tokenKind, isRefreshToken and workspaceIdOf read the header and claims", () => {
  assert.equal(tokenKind(wt(HOUR_S)), "WT");
  assert.equal(tokenKind(`Bearer ${wrt(30)}`), "WRT");
  assert.equal(tokenKind("not-a-jwt"), null);
  assert.equal(isRefreshToken(wrt(30)), true);
  assert.equal(isRefreshToken(wt(HOUR_S)), false);
  assert.equal(workspaceIdOf(wrt(30)), WID);
  assert.equal(workspaceIdOf(fixed(90)), null);
});

test("a renewable session's expiry is the refresh token's, with a 7-day warning by default", () => {
  const session = { authToken: wt(HOUR_S), refreshToken: wrt(6) };
  const e = credentialExpiry(session);
  assert.equal(Math.floor(e.daysLeft ?? 0), 5);
  assert.equal(e.expiresSoon, true);
  assert.equal(credentialExpiry({ authToken: wt(HOUR_S), refreshToken: wrt(8) }).expiresSoon, false);
  assert.match(describeCredential(session, e), /^renews daily until \d{4}-\d{2}-\d{2} \(5 days left\)$/);
  // A fixed token keeps the 14-day window and the plain wording.
  const f = credentialExpiry({ authToken: fixed(10) });
  assert.equal(f.expiresSoon, true);
  assert.match(describeCredential({ authToken: fixed(10) }, f), /^expires /);
});

test("sessionFromWebStorage picks the current workspace's token pair from the app's localStorage", () => {
  const a = { workspaceId: WID, workspaceToken: wt(HOUR_S, "a"), refreshToken: wrt(30, "a"), domain: "https://api.example" };
  const b = { workspaceId: "other", workspaceToken: wt(HOUR_S, "b"), refreshToken: wrt(30, "b") };
  const entries: Array<[string, string | null]> = [
    ["pld_x:workspaceList", JSON.stringify([b, a])],
    ["pld_x:currentWorkspaceId", JSON.stringify(WID)],
  ];
  assert.deepEqual(sessionFromWebStorage(entries), { authToken: a.workspaceToken, refreshToken: a.refreshToken, workspaceId: WID });
  // One workspace and no current id: use it.
  assert.equal(sessionFromWebStorage([["k:workspaceList", JSON.stringify([a])]])?.workspaceId, WID);
  // Several and no current id, entries without a refresh token, or nothing saved: no guess.
  assert.equal(sessionFromWebStorage([["k:workspaceList", JSON.stringify([a, b])]]), null);
  assert.equal(sessionFromWebStorage([["k:workspaceList", JSON.stringify([{ ...a, refreshToken: wt(HOUR_S) }])]]), null);
  assert.equal(sessionFromWebStorage([["k:workspaceList", "not json"]]), null);
  assert.equal(sessionFromWebStorage([]), null);
});

async function withTemp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "plaud-session-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

type FetchCall = { path: string; method: string; authTyp: string | null; authScheme: string | null };

// Runs the built CLI with fetch replaced: the refresh endpoint hands back FAKE_NEW_WT (and
// FAKE_NEW_WRT if set), FAKE_REFRESH_REJECT=1 makes it refuse, FAKE_REJECT_TYP=<typ> makes the
// data API reject tokens of that type. Every call is logged without its token.
async function cli(home: string, args: string[], { env = {}, input }: { env?: Record<string, string>; input?: string } = {}) {
  const preload = path.join(home, "fake-fetch.mjs");
  const log = path.join(home, "fetch.log");
  await fs.mkdir(home, { recursive: true });
  await fs.writeFile(
    preload,
    [
      'import fs from "node:fs";',
      "const typOf = (t) => { try { return JSON.parse(Buffer.from(t.split('.')[0], 'base64url').toString()).typ ?? null; } catch { return null; } };",
      "const res = (status, json) => ({ ok: status < 400, status, statusText: String(status), json: async () => json });",
      "globalThis.fetch = async (url, init = {}) => {",
      "  const u = new URL(String(url));",
      "  const raw = String(init.headers?.authorization ?? '');",
      "  const token = raw.replace(/^bearer\\s+/i, '');",
      "  fs.appendFileSync(process.env.FAKE_FETCH_LOG, JSON.stringify({ path: u.pathname, method: init.method ?? 'GET', authTyp: typOf(token), authScheme: raw.split(' ')[0] || null }) + '\\n');",
      "  if (u.pathname.startsWith('/user-app/auth/workspace/refresh/')) {",
      "    if (process.env.FAKE_REFRESH_REJECT === '1') return res(200, { status: -302, msg: 'refresh token expired' });",
      "    return res(200, { status: 0, data: { workspace_token: process.env.FAKE_NEW_WT, expires_in: 86400, refresh_token: process.env.FAKE_NEW_WRT || token, workspace_id: u.pathname.split('/').pop() } });",
      "  }",
      "  if (process.env.FAKE_REJECT_TYP && typOf(token) === process.env.FAKE_REJECT_TYP) return res(401, { detail: 'unauthorized' });",
      "  return res(200, u.pathname === '/user/me' ? { status: 0, data_user: { email: 'user@example.com' } } : { status: 0, data_file_list: [] });",
      "};",
    ].join("\n"),
  );
  await fs.appendFile(log, "");
  const child = spawn(process.execPath, [path.resolve(process.cwd(), "dist/cli.js"), ...args], {
    env: {
      ...process.env,
      PLAUD_AUTH_TOKEN: "",
      XDG_CONFIG_HOME: path.join(home, "config"),
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
      FAKE_FETCH_LOG: log,
      ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.end(input ?? "");
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout.on("data", (d) => out.push(d));
  child.stderr.on("data", (d) => err.push(d));
  const exitCode: number = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 0));
  });
  const calls = (await fs.readFile(log, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as FetchCall);
  await fs.writeFile(log, "");
  return { exitCode, stdout: Buffer.concat(out).toString("utf8").trim(), stderr: Buffer.concat(err).toString("utf8").trim(), calls };
}

const configPath = (home: string) => path.join(home, "config", "plaud", "config.json");
const readCfg = async (home: string) => JSON.parse(await fs.readFile(configPath(home), "utf8"));
async function writeCfg(home: string, cfg: Record<string, unknown>) {
  await fs.mkdir(path.dirname(configPath(home)), { recursive: true });
  await fs.writeFile(configPath(home), JSON.stringify(cfg));
}

test("a saved session renews its 24-hour token when it's about to run out, and only then", async () => {
  await withTemp(async (home) => {
    const refresh = wrt(20);
    const fresh = wt(23 * HOUR_S, "fresh");
    await writeCfg(home, { authToken: wt(5 * 60, "old"), refreshToken: refresh, workspaceId: WID });

    const doc = await cli(home, ["doctor", "--json"], { env: { FAKE_NEW_WT: fresh } });
    assert.equal(doc.exitCode, 0, doc.stderr);
    const refreshCalls = doc.calls.filter((c) => c.path.startsWith("/user-app/auth/workspace/refresh/"));
    assert.equal(refreshCalls.length, 1);
    assert.equal(refreshCalls[0].path, `/user-app/auth/workspace/refresh/${WID}`);
    assert.equal(refreshCalls[0].authTyp, "WRT");
    assert.equal(refreshCalls[0].authScheme, "Bearer");
    // The data calls used the new token, and it was saved.
    assert.ok(doc.calls.filter((c) => c.path === "/user/me").every((c) => c.authTyp === "WT"));
    assert.equal((await readCfg(home)).authToken, fresh);
    const parsed = JSON.parse(doc.stdout);
    assert.equal(parsed.data.renewable, true);
    assert.equal(Math.floor(parsed.data.expiry.daysLeft), 19);
    assert.match(parsed.data.checks.find((c: any) => c.name === "token.expiry").detail, /^renews daily until /);

    // Fresh token: no refresh call.
    const again = await cli(home, ["auth", "status"], { env: { FAKE_NEW_WT: wt(23 * HOUR_S, "x") } });
    assert.equal(again.exitCode, 0, again.stderr);
    assert.equal(again.calls.filter((c) => c.path.includes("/refresh/")).length, 0);
    assert.match(again.stdout, /^Signed in as user@example\.com \(config\)\. Session renews daily until \d{4}-\d{2}-\d{2} \(19 days left\)\.$/);
  });
});

test("when renewal is refused the command says so once and carries on with the current token", async () => {
  await withTemp(async (home) => {
    const current = wt(60, "current");
    await writeCfg(home, { authToken: current, refreshToken: wrt(20), workspaceId: WID });
    const r = await cli(home, ["files", "list", "--json", "--limit", "1"], { env: { FAKE_REFRESH_REJECT: "1" } });
    assert.equal(r.exitCode, 0, r.stderr);
    assert.match(r.stderr, /couldn't renew the saved session \(Plaud refused to renew the session \(refresh token expired\)\)/);
    assert.equal((r.stderr.match(/couldn't renew/g) || []).length, 1);
    assert.equal((await readCfg(home)).authToken, current);

    const explicit = await cli(home, ["auth", "refresh", "--json"], { env: { FAKE_REFRESH_REJECT: "1" } });
    assert.equal(explicit.exitCode, 1);
    assert.equal(JSON.parse(explicit.stdout).error.code, "AUTH_INVALID");
  });
});

test("once the session has ended there is no renewal attempt, and doctor fails the expiry check", async () => {
  await withTemp(async (home) => {
    await writeCfg(home, { authToken: wt(-HOUR_S), refreshToken: wrt(-1), workspaceId: WID });
    const r = await cli(home, ["doctor", "--json"], { env: { FAKE_REJECT_TYP: "WT" } });
    assert.equal(r.exitCode, 1);
    assert.equal(r.calls.filter((c) => c.path.includes("/refresh/")).length, 0);
    const out = JSON.parse(r.stdout);
    assert.equal(out.meta.checks.find((c: any) => c.name === "token.expiry").ok, false);
    assert.equal(out.meta.renewable, true);
  });
});

test("the copy pipe: token --refresh-token on one machine, login --with-token on another", async () => {
  await withTemp(async (home) => {
    const mac = path.join(home, "mac");
    const vm = path.join(home, "vm");
    const refresh = wrt(25);
    await writeCfg(mac, { authToken: wt(20 * HOUR_S), refreshToken: refresh, workspaceId: WID });

    const printed = await cli(mac, ["auth", "token", "--refresh-token"]);
    assert.equal(printed.exitCode, 0, printed.stderr);
    assert.equal(printed.stdout, refresh);
    assert.equal(printed.calls.length, 0);

    const minted = wt(24 * HOUR_S, "vm");
    const login = await cli(vm, ["auth", "login", "--with-token", "--json"], { input: `${printed.stdout}\n`, env: { FAKE_NEW_WT: minted } });
    assert.equal(login.exitCode, 0, login.stderr);
    const out = JSON.parse(login.stdout);
    assert.equal(out.data.via, "refresh-token");
    assert.equal(out.data.renewable, true);
    assert.equal(Math.floor(out.data.expiry.daysLeft), 24);
    assert.deepEqual(await readCfg(vm), { authToken: minted, refreshToken: refresh, workspaceId: WID });

    // `auth token` prints the current access token for other commands.
    const tok = await cli(vm, ["auth", "token"]);
    assert.equal(tok.stdout, minted);
  });
});

test("login never swaps a working saved token for one that ends sooner; logout first to replace it", async () => {
  await withTemp(async (home) => {
    const longLived = fixed(90);
    await writeCfg(home, { authToken: longLived });

    const r = await cli(home, ["auth", "login", "--with-token", "--json"], { input: wrt(30), env: { FAKE_NEW_WT: wt(24 * HOUR_S) } });
    assert.equal(r.exitCode, 2);
    const out = JSON.parse(r.stdout);
    assert.equal(out.error.code, "EXISTING_TOKEN_LONGER");
    assert.match(out.error.message, /run `plaud auth logout` first/);
    assert.equal((await readCfg(home)).authToken, longLived);

    // If Plaud rejects the saved one, it is replaced.
    const rejected = await cli(home, ["auth", "login", "--with-token", "--json"], { input: wrt(30), env: { FAKE_NEW_WT: wt(24 * HOUR_S), FAKE_REJECT_TYP: "UT" } });
    assert.equal(rejected.exitCode, 0, rejected.stdout);
    assert.ok((await readCfg(home)).refreshToken);

    // A longer one replaces a shorter one without fuss.
    const longer = fixed(200);
    const up = await cli(home, ["auth", "login", "--with-token", "--json"], { input: longer });
    assert.equal(up.exitCode, 0, up.stdout);
    assert.deepEqual(await readCfg(home), { authToken: longer });

    // logout, then the shorter one is accepted.
    const out2 = await cli(home, ["auth", "logout", "--json"]);
    assert.equal(JSON.parse(out2.stdout).data.hadToken, true);
    const after = await cli(home, ["auth", "login", "--with-token", "--json"], { input: wrt(30), env: { FAKE_NEW_WT: wt(24 * HOUR_S) } });
    assert.equal(after.exitCode, 0, after.stdout);
  });
});

test("login --with-token checks a plain token first and saves nothing Plaud rejects", async () => {
  await withTemp(async (home) => {
    const r = await cli(home, ["auth", "login", "--with-token", "--json"], { input: fixed(90), env: { FAKE_REJECT_TYP: "UT" } });
    assert.equal(r.exitCode, 1);
    assert.equal(JSON.parse(r.stdout).error.code, "AUTH_INVALID");
    await assert.rejects(fs.readFile(configPath(home)));

    const skip = await cli(home, ["auth", "login", "--with-token", "--no-verify", "--json"], { input: fixed(90), env: { FAKE_REJECT_TYP: "UT" } });
    assert.equal(skip.exitCode, 0, skip.stdout);
    assert.equal(skip.calls.length, 0);

    const bad = await cli(home, ["auth", "login", "--with-token", "--json"], { input: "not a token" });
    assert.equal(bad.exitCode, 2);
    assert.equal(JSON.parse(bad.stdout).error.code, "VALIDATION");
  });
});

test("token --refresh-token and refresh explain that a fixed token doesn't renew", async () => {
  await withTemp(async (home) => {
    await writeCfg(home, { authToken: fixed(90) });
    const t = await cli(home, ["auth", "token", "--refresh-token"]);
    assert.equal(t.exitCode, 2);
    assert.equal(t.stdout, "");
    assert.match(t.stderr, /doesn't renew.*plaud auth token \| ssh <host> plaud auth login --with-token/);
    const r = await cli(home, ["auth", "refresh", "--json"]);
    assert.equal(r.exitCode, 2);
    assert.equal(JSON.parse(r.stdout).error.code, "NO_REFRESH_TOKEN");
  });
});

test("old names still work, hidden, and point to the new ones", async () => {
  await withTemp(async (home) => {
    const token = fixed(90);
    const set = await cli(home, ["auth", "set", "--stdin", "--json"], { input: token });
    assert.equal(set.exitCode, 0, set.stderr);
    assert.match(set.stderr, /`plaud auth set` is deprecated; use `plaud auth login --with-token`/);
    assert.equal((await readCfg(home)).authToken, token);

    const show = await cli(home, ["auth", "show", "--json"]);
    assert.equal(show.exitCode, 0);
    assert.equal(JSON.parse(show.stdout).data.hasToken, true);
    assert.equal(show.calls.length, 0, "show stays offline");
    assert.match(show.stderr, /use `plaud auth status`/);

    const help = await cli(home, ["auth", "--help"]);
    for (const name of ["login", "logout", "status", "token", "refresh"]) assert.match(help.stdout, new RegExp(`^  ${name}\\b`, "m"));
    for (const name of ["show", "set", "import-har", "clear", "push"]) assert.doesNotMatch(help.stdout, new RegExp(`^  ${name}\\b`, "m"));

    const clear = await cli(home, ["auth", "clear", "--json"]);
    assert.equal(clear.exitCode, 0);
    assert.match(clear.stderr, /use `plaud auth logout`/);
    await assert.rejects(fs.readFile(configPath(home)));
  });
});

test("the old push refuses a renewable session and gives the pipe instead, before touching ssh", async () => {
  await withTemp(async (home) => {
    await writeCfg(home, { authToken: wt(20 * HOUR_S), refreshToken: wrt(25), workspaceId: WID });
    const r = await cli(home, ["auth", "push", "vi-vm-01", "--json"], { env: { PLAUD_SSH_BIN: "/nonexistent/ssh" } });
    assert.equal(r.exitCode, 2);
    const out = JSON.parse(r.stdout);
    assert.equal(out.error.code, "VALIDATION");
    assert.match(out.error.message, /plaud auth token --refresh-token \| ssh vi-vm-01 plaud auth login --with-token/);
  });
});
