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

type FetchCall = { path: string; method: string; authTyp: string | null; authTag: string | null; authScheme: string | null };

// Runs the built CLI with fetch replaced by a fake that behaves like the live service:
// - The refresh endpoint hands back the workspace token it last issued while that is still valid,
//   and only then a new one (FAKE_NEW_WT). FAKE_SERVER_WT seeds what it last issued.
//   FAKE_REFRESH_STATUS=<n> makes it refuse with that status (-420 = session over).
//   FAKE_LOGOUT_DURING_REFRESH=1 deletes the config while the refresh is in flight.
//   FAKE_SKEW_S=<n> runs the service's clock n seconds ahead, so a token can run out mid-command.
// - The data API rejects expired tokens, tokens of type FAKE_REJECT_TYP, and tokens whose `tag`
//   claim is FAKE_REJECT_TAG.
// Every call is logged without its token.
async function cli(home: string, args: string[], { env = {}, input }: { env?: Record<string, string>; input?: string } = {}) {
  const preload = path.join(home, "fake-fetch.mjs");
  const log = path.join(home, "fetch.log");
  const state = path.join(home, "server-wt");
  await fs.mkdir(home, { recursive: true });
  if (env.FAKE_SERVER_WT) await fs.writeFile(state, env.FAKE_SERVER_WT);
  await fs.writeFile(
    preload,
    [
      'import fs from "node:fs";',
      'import path from "node:path";',
      "const part = (t, i) => { try { return JSON.parse(Buffer.from(t.split('.')[i], 'base64url').toString()); } catch { return null; } };",
      "const live = (t) => { const p = part(t, 1); return !!p && typeof p.exp === 'number' && p.exp * 1000 > Date.now() + Number(process.env.FAKE_SKEW_S || 0) * 1000; };",
      "const res = (status, json) => ({ ok: status < 400, status, statusText: String(status), json: async () => json });",
      "globalThis.fetch = async (url, init = {}) => {",
      "  const u = new URL(String(url));",
      "  const raw = String(init.headers?.authorization ?? '');",
      "  const token = raw.replace(/^bearer\\s+/i, '');",
      "  fs.appendFileSync(process.env.FAKE_FETCH_LOG, JSON.stringify({ path: u.pathname, method: init.method ?? 'GET', authTyp: part(token, 0)?.typ ?? null, authTag: part(token, 1)?.tag ?? null, authScheme: raw.split(' ')[0] || null }) + '\\n');",
      "  if (u.pathname.startsWith('/user-app/auth/workspace/refresh/')) {",
      "    if (process.env.FAKE_LOGOUT_DURING_REFRESH === '1') fs.rmSync(path.join(process.env.XDG_CONFIG_HOME, 'plaud', 'config.json'), { force: true });",
      "    if (process.env.FAKE_REFRESH_STATUS) return res(200, { status: Number(process.env.FAKE_REFRESH_STATUS), msg: 'refused by fake' });",
      "    let issued = null;",
      "    try { issued = fs.readFileSync(process.env.FAKE_SERVER_STATE, 'utf8'); } catch {}",
      "    if (!issued || !live(issued)) { issued = process.env.FAKE_NEW_WT; fs.writeFileSync(process.env.FAKE_SERVER_STATE, issued); }",
      "    return res(200, { status: 0, data: { workspace_token: issued, expires_in: 86400, refresh_token: process.env.FAKE_NEW_WRT || token, workspace_id: u.pathname.split('/').pop() } });",
      "  }",
      "  const typ = part(token, 0)?.typ;",
      "  if (process.env.FAKE_AUTH_STATUS && part(token, 1)?.tag !== 'fresh') return res(200, { status: Number(process.env.FAKE_AUTH_STATUS), msg: 'workspace token expired' });",
      "  if (!live(token) || (process.env.FAKE_REJECT_TYP && typ === process.env.FAKE_REJECT_TYP) || (process.env.FAKE_REJECT_TAG && part(token, 1)?.tag === process.env.FAKE_REJECT_TAG)) return res(401, { detail: 'unauthorized' });",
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
      FAKE_SERVER_STATE: state,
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

test("a saved session renews its 24-hour token once it runs out, and only then", async () => {
  await withTemp(async (home) => {
    const refresh = wrt(20);
    const old = wt(-60, "old");
    const fresh = wt(23 * HOUR_S, "fresh");
    await writeCfg(home, { authToken: old, refreshToken: refresh, workspaceId: WID });

    const doc = await cli(home, ["doctor", "--json"], { env: { FAKE_SERVER_WT: old, FAKE_NEW_WT: fresh } });
    assert.equal(doc.exitCode, 0, doc.stderr);
    const refreshCalls = doc.calls.filter((c) => c.path.startsWith("/user-app/auth/workspace/refresh/"));
    assert.equal(refreshCalls.length, 1);
    assert.equal(refreshCalls[0].path, `/user-app/auth/workspace/refresh/${WID}`);
    assert.equal(refreshCalls[0].authTyp, "WRT");
    assert.equal(refreshCalls[0].authScheme, "Bearer");
    // The data calls used the new token, and it was saved.
    const dataCalls = doc.calls.filter((c) => !c.path.includes("/refresh/"));
    assert.ok(dataCalls.length > 0 && dataCalls.every((c) => c.authTag === "fresh"));
    assert.equal((await readCfg(home)).authToken, fresh);
    const parsed = JSON.parse(doc.stdout);
    assert.equal(parsed.data.renewable, true);
    assert.equal(Math.floor(parsed.data.expiry.daysLeft), 19);
    assert.match(parsed.data.checks.find((c: any) => c.name === "token.expiry").detail, /^renews daily until /);

    // Fresh token: no refresh call.
    const again = await cli(home, ["auth", "status"]);
    assert.equal(again.exitCode, 0, again.stderr);
    assert.equal(again.calls.filter((c) => c.path.includes("/refresh/")).length, 0);
    assert.match(again.stdout, /^Signed in as user@example\.com \(config\)\. Session renews daily until \d{4}-\d{2}-\d{2} \(19 days left\)\.$/);

    // Outside the renewal window, keep the current token.
    await writeCfg(home, { authToken: wt(6 * 60, "soon"), refreshToken: refresh, workspaceId: WID });
    const soon = await cli(home, ["files", "list", "--json", "--limit", "1"]);
    assert.equal(soon.exitCode, 0, soon.stderr);
    assert.equal(soon.calls.filter((c) => c.path.includes("/refresh/")).length, 0);
    // A three-minute poller can miss the last minute entirely.
    await writeCfg(home, { authToken: wt(3 * 60, "last-poll"), refreshToken: refresh, workspaceId: WID });
    const early = await cli(home, ["files", "list", "--json", "--limit", "1"], { env: { FAKE_SERVER_WT: fresh } });
    assert.equal(early.exitCode, 0, early.stderr);
    assert.equal(early.calls.filter(c => c.path.includes("/refresh/")).length, 1);
    assert.equal(early.calls.at(-1)?.authTag, "fresh");
    assert.equal((await readCfg(home)).authToken, fresh);
  });
});

test("a renewal that gets the same token back leaves the config file alone", async () => {
  await withTemp(async (home) => {
    const current = wt(30, "current");
    await writeCfg(home, { authToken: current, refreshToken: wrt(20), workspaceId: WID });
    const before = await fs.readFile(configPath(home), "utf8");
    const r = await cli(home, ["files", "list", "--json", "--limit", "1"], { env: { FAKE_SERVER_WT: current, FAKE_NEW_WT: wt(DAY_S, "unused") } });
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(r.calls.filter((c) => c.path.includes("/refresh/")).length, 1);
    assert.equal(await fs.readFile(configPath(home), "utf8"), before);
    assert.equal(r.stderr, "");

    const explicit = await cli(home, ["auth", "refresh", "--json"], { env: { FAKE_SERVER_WT: current, FAKE_NEW_WT: wt(DAY_S, "unused") } });
    assert.equal(explicit.exitCode, 0, explicit.stdout);
    assert.equal(JSON.parse(explicit.stdout).data.saved, "unchanged");
    assert.equal(JSON.parse(explicit.stdout).data.renewed, false);
    assert.equal(JSON.parse(explicit.stdout).data.advanced, false);
  });
});

test("a token that runs out mid-command is renewed once and the calls retried", async () => {
  await withTemp(async (home) => {
    // The service's clock is two hours ahead: to it, the saved token (one hour left here) has run out.
    const old = wt(HOUR_S, "old");
    await writeCfg(home, { authToken: old, refreshToken: wrt(20), workspaceId: WID });
    const r = await cli(home, ["doctor", "--json"], { env: { FAKE_SKEW_S: String(2 * HOUR_S), FAKE_SERVER_WT: old, FAKE_NEW_WT: wt(DAY_S, "fresh") } });
    assert.equal(r.exitCode, 0, r.stdout);
    // One renewal for the whole command; later calls still holding the old token switch without another.
    assert.equal(r.calls.filter((c) => c.path.includes("/refresh/")).length, 1);
    const data = r.calls.filter((c) => !c.path.includes("/refresh/")).map((c) => c.authTag);
    assert.ok(data.includes("old") && data.at(-1) === "fresh", JSON.stringify(data));
    assert.ok(data.filter((t) => t === "old").length >= 2, `more than one call started with the old token: ${JSON.stringify(data)}`);
    assert.equal(tokenKind((await readCfg(home)).authToken), "WT");
    assert.notEqual((await readCfg(home)).authToken, old);

    // PLAUD_AUTH_TOKEN is never renewed: the 401 stands.
    const env = await cli(home, ["files", "list", "--json", "--limit", "1"], { env: { PLAUD_AUTH_TOKEN: old, FAKE_SKEW_S: String(2 * HOUR_S), FAKE_NEW_WT: wt(DAY_S, "x") } });
    assert.equal(env.exitCode, 1);
    assert.equal(env.calls.filter((c) => c.path.includes("/refresh/")).length, 0);
  });
});

test("v4 access expiry in a successful HTTP response refreshes and retries once", async () => {
  await withTemp(async (home) => {
    const old = wt(HOUR_S, "old");
    await writeCfg(home, { authToken: old, refreshToken: wrt(20), workspaceId: WID });
    const r = await cli(home, ["files", "list", "--json", "--limit", "1"], {
      env: { FAKE_AUTH_STATUS: "-419", FAKE_NEW_WT: wt(DAY_S, "fresh") },
    });
    assert.equal(r.exitCode, 0, r.stderr);
    assert.deepEqual(r.calls.map(c => c.path.includes("/refresh/") ? "refresh" : c.authTag), ["old", "refresh", "fresh"]);
  });
});

test("expired workspace credentials are auth errors, not malformed listings or successful profile checks", async () => {
  await withTemp(async (home) => {
    await writeCfg(home, { authToken: wt(HOUR_S, "old"), refreshToken: wrt(20), workspaceId: WID });
    for (const code of ["-419", "-420"]) {
      const env = { FAKE_AUTH_STATUS: code, FAKE_REFRESH_STATUS: "-420" };
      const list = await cli(home, ["files", "list", "--json", "--raw", "--all"], { env });
      assert.equal(list.exitCode, 1);
      const { error } = JSON.parse(list.stdout);
      assert.equal(error.code, "AUTH_INVALID");
      assert.equal(error.http, undefined);
      assert.match(error.message, /auth login --force/);
      assert.equal(list.calls.filter(c => c.path.includes("/refresh/")).length, code === "-419" ? 1 : 0);
      const status = await cli(home, ["auth", "status", "--json"], { env });
      assert.equal(status.exitCode, 1);
      assert.equal(JSON.parse(status.stdout).data.validation.ok, false);
    }
  });
});

test("a 401 on a token the service still considers current stands after one renewal attempt", async () => {
  await withTemp(async (home) => {
    // Rejected for some other reason: renewing hands back the same token, so there is nothing to retry with.
    const current = wt(2 * HOUR_S, "revoked");
    await writeCfg(home, { authToken: current, refreshToken: wrt(20), workspaceId: WID });
    const r = await cli(home, ["files", "list", "--json", "--limit", "1"], { env: { FAKE_REJECT_TAG: "revoked", FAKE_SERVER_WT: current, FAKE_NEW_WT: wt(DAY_S, "unused") } });
    assert.equal(r.exitCode, 1);
    assert.deepEqual(
      r.calls.map((c) => (c.path.includes("/refresh/") ? "refresh" : "data")),
      ["data", "refresh"],
    );
    assert.equal((await readCfg(home)).authToken, current);
  });
});

test("a renewal never writes the old session back over a logout that happened meanwhile", async () => {
  await withTemp(async (home) => {
    await writeCfg(home, { authToken: wt(-60, "old"), refreshToken: wrt(20), workspaceId: WID });
    const r = await cli(home, ["files", "list", "--json", "--limit", "1"], { env: { FAKE_LOGOUT_DURING_REFRESH: "1", FAKE_NEW_WT: wt(DAY_S, "fresh") } });
    assert.equal(r.exitCode, 0, r.stderr);
    await assert.rejects(fs.readFile(configPath(home)));
  });
});

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

test("a renewal is saved in place when the config folder isn't writable", { skip: isRoot && "root ignores file modes" }, async () => {
  await withTemp(async (home) => {
    await writeCfg(home, { authToken: wt(-60, "old"), refreshToken: wrt(20), workspaceId: WID });
    const dir = path.dirname(configPath(home));
    await fs.chmod(configPath(home), 0o600);
    await fs.chmod(dir, 0o500);
    try {
      const fresh = wt(DAY_S, "fresh");
      const r = await cli(home, ["files", "list", "--json", "--limit", "1"], { env: { FAKE_NEW_WT: fresh } });
      assert.equal(r.exitCode, 0, r.stderr);
      assert.equal(r.stderr, "");
      assert.equal((await readCfg(home)).authToken, fresh);
      assert.equal(((await fs.stat(configPath(home))).mode & 0o777).toString(8), "600");
    } finally {
      await fs.chmod(dir, 0o700);
    }
  });
});

test("a renewed token is still used when the config can't be written at all", { skip: isRoot && "root ignores file modes" }, async () => {
  await withTemp(async (home) => {
    const old = wt(-60, "old");
    await writeCfg(home, { authToken: old, refreshToken: wrt(20), workspaceId: WID });
    const dir = path.dirname(configPath(home));
    await fs.chmod(configPath(home), 0o400);
    await fs.chmod(dir, 0o500);
    try {
      const r = await cli(home, ["files", "list", "--json", "--limit", "1"], { env: { FAKE_NEW_WT: wt(DAY_S, "fresh") } });
      assert.equal(r.exitCode, 0, r.stderr);
      assert.match(r.stderr, /renewed the session but couldn't save it/);
      assert.deepEqual(r.calls.filter((c) => !c.path.includes("/refresh/")).map((c) => c.authTag), ["fresh"]);
      assert.equal((await readCfg(home)).authToken, old);

      // `auth refresh` exists to save the renewal, so there it is a failure.
      const explicit = await cli(home, ["auth", "refresh", "--json"], { env: { FAKE_NEW_WT: wt(DAY_S, "fresh2") } });
      assert.equal(explicit.exitCode, 1);
      assert.equal(JSON.parse(explicit.stdout).meta.saved, "failed");
    } finally {
      await fs.chmod(dir, 0o700);
      await fs.chmod(configPath(home), 0o600);
    }
  });
});

test("when renewal is refused the command says so once and carries on with the current token", async () => {
  await withTemp(async (home) => {
    const current = wt(30, "current");
    await writeCfg(home, { authToken: current, refreshToken: wrt(20), workspaceId: WID });
    const r = await cli(home, ["files", "list", "--json", "--limit", "1"], { env: { FAKE_REFRESH_STATUS: "-420" } });
    assert.equal(r.exitCode, 0, r.stderr);
    assert.match(r.stderr, /couldn't renew the saved session \(Plaud refused to renew the session \(refused by fake\)\)/);
    assert.equal((r.stderr.match(/couldn't renew/g) || []).length, 1);
    assert.equal((await readCfg(home)).authToken, current);

    // -420 means the session is over; anything else may pass.
    const over = await cli(home, ["auth", "refresh", "--json"], { env: { FAKE_REFRESH_STATUS: "-420" } });
    assert.equal(over.exitCode, 1);
    assert.equal(JSON.parse(over.stdout).error.code, "AUTH_INVALID");
    const odd = await cli(home, ["auth", "refresh", "--json"], { env: { FAKE_REFRESH_STATUS: "-500" } });
    assert.equal(odd.exitCode, 1);
    const oddErr = JSON.parse(odd.stdout).error;
    assert.notEqual(oddErr.code, "AUTH_INVALID");
    assert.equal(oddErr.retryable, true);
  });
});

test("auth token never prints a token that has run out", async () => {
  await withTemp(async (home) => {
    await writeCfg(home, { authToken: wt(-60), refreshToken: wrt(20), workspaceId: WID });
    const r = await cli(home, ["auth", "token"], { env: { FAKE_REFRESH_STATUS: "-420" } });
    assert.equal(r.exitCode, 2);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /ran out .* couldn't be renewed/);

    await writeCfg(home, { authToken: wt(-60), refreshToken: wrt(-1), workspaceId: WID });
    const ended = await cli(home, ["auth", "token", "--refresh-token"]);
    assert.equal(ended.exitCode, 2);
    assert.equal(ended.stdout, "");
    assert.match(ended.stderr, /session ended/);
  });
});

test("login --with-token never passes a rejected token by renewing the saved session", async () => {
  await withTemp(async (home) => {
    const saved = { authToken: wt(2 * HOUR_S, "saved"), refreshToken: wrt(20), workspaceId: WID };
    await writeCfg(home, saved);
    const r = await cli(home, ["auth", "login", "--with-token", "--json"], { input: wt(10 * HOUR_S, "stale"), env: { FAKE_REJECT_TAG: "stale", FAKE_NEW_WT: wt(DAY_S, "x") } });
    assert.equal(r.exitCode, 1);
    assert.equal(JSON.parse(r.stdout).error.code, "AUTH_INVALID");
    assert.equal(r.calls.filter((c) => c.path.includes("/refresh/")).length, 0);
    assert.deepEqual(await readCfg(home), saved);
  });
});

test("login --har builds a session from a refresh token when the HAR has one, else saves the workspace token", async () => {
  await withTemp(async (home) => {
    const entry = (method: string, url: string, token: string) => ({ request: { method, url, headers: [{ name: "authorization", value: `bearer ${token}` }] } });
    const access = wt(20 * HOUR_S, "har");
    const refresh = wrt(25);
    const both = path.join(home, "both.har");
    await fs.mkdir(home, { recursive: true });
    await fs.writeFile(both, JSON.stringify({ log: { entries: [entry("POST", `https://api.example/user-app/auth/workspace/refresh/${WID}`, refresh), entry("GET", "https://api.example/user/me", access)] } }));
    // Both: the refresh token wins, so the result renews.
    const renewed = wt(DAY_S, "renewed");
    const r = await cli(path.join(home, "a"), ["auth", "login", "--har", both, "--json"], { env: { FAKE_NEW_WT: renewed } });
    assert.equal(r.exitCode, 0, r.stdout);
    assert.deepEqual(await readCfg(path.join(home, "a")), { authToken: renewed, refreshToken: refresh, workspaceId: WID });

    // Only a workspace token: saved as is (24 hours, no renewal).
    const accessOnly = path.join(home, "access.har");
    await fs.writeFile(accessOnly, JSON.stringify({ log: { entries: [entry("GET", "https://api.example/user/me", access)] } }));
    const w = await cli(path.join(home, "c"), ["auth", "login", "--har", accessOnly, "--json"]);
    assert.equal(w.exitCode, 0, w.stdout);
    assert.equal((await readCfg(path.join(home, "c"))).authToken, access);
    assert.equal(JSON.parse(w.stdout).data.renewable, false);

    const lone = path.join(home, "lone.har");
    await fs.writeFile(lone, JSON.stringify({ log: { entries: [entry("POST", `https://api.example/user-app/auth/workspace/refresh/${WID}`, refresh)] } }));
    const minted = wt(DAY_S, "minted");
    const l = await cli(path.join(home, "b"), ["auth", "login", "--har", lone, "--json"], { env: { FAKE_NEW_WT: minted } });
    assert.equal(l.exitCode, 0, l.stdout);
    assert.equal(JSON.parse(l.stdout).data.renewable, true);
    assert.deepEqual(await readCfg(path.join(home, "b")), { authToken: minted, refreshToken: refresh, workspaceId: WID });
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
