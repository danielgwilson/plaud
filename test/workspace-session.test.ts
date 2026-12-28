import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "playwright-core";
import { readConfig, writeConfig, type SessionCookies } from "../src/config.js";
import { getMe, renewSavedSession, resolveSavedToken } from "../src/plaud-api.js";
import { exchangeWorkspace, recoveryExpiry, sessionCookiesForApi } from "../src/workspace-session.js";

const expiry = Math.floor(Date.now()/1000) + 86400;
function token(typ: string, exp: number, sub = "one", wid = "home") {
  return [{ typ }, { sub, wid, exp }].map(o => Buffer.from(JSON.stringify(o)).toString("base64url")).join(".") + ".synthetic";
}
const cookie: SessionCookies[number] = {
  secure: true, httpOnly: true, domain: ".plaud.ai", path: "/auth/refresh-user-token",
  name: "synthetic", value: "sensitive-fixture", sameSite: "Lax", expires: expiry,
};
const prior = {
  authToken: token("WT", 1), refreshToken: token("WRT", expiry), workspaceId: "home", sessionCookies: [cookie],
};
const issued = { workspace_token: token("WT", expiry), refresh_token: token("WRT", expiry + 1) };
const ok = { status: 0, data: issued };
const refused = { status: -420 };

function fakeBrowser(t: TestContext, responses: unknown[]) {
  const calls: string[] = [];
  t.mock.method(request, "newContext", async (options: any) => {
    assert.deepEqual(options.storageState, { cookies: [cookie], origins: [] });
    return {
      async post(url: string, opts: any) {
        assert.equal(opts.maxRedirects, 0);
        assert.equal(new URL(url).origin, "https://api.plaud.ai");
        calls.push(new URL(url).pathname);
        const entry = responses.shift();
        if (entry instanceof Error) throw entry;
        return { status: () => entry === refused ? 401 : 200, ok: () => entry !== refused, json: async () => entry };
      },
      async storageState() { return { cookies: [{ ...cookie, value: "rotated" }] }; },
      async dispose() {},
    };
  });
  return calls;
}

async function isolate(t: TestContext, current = prior) {
  const before = process.env.XDG_CONFIG_HOME;
  const tmp = await mkdtemp(join(tmpdir(), "exchange-test-"));
  process.env.XDG_CONFIG_HOME = tmp;
  t.after(async () => {
    if (before === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = before;
    await rm(tmp, {recursive: true, force: true});
  });
  await writeConfig(current);
}

test("only live secure API sign-in cookies survive browser login", () => {
  assert.deepEqual(sessionCookiesForApi([cookie, { ...cookie, httpOnly: false }, { ...cookie, expires: 1 },
    { ...cookie, secure: false }, { ...cookie, domain: "other.plaud.ai" }, { ...cookie, domain: "id.example.org" },
    { ...cookie, path: "/unrelated" }]), [cookie]);
  assert.equal(recoveryExpiry(prior), new Date(expiry * 1000).toISOString());
});

test("waking after expiry with rejected refresh and expired user access can recover silently", async t => {
  await isolate(t);
  const calls = fakeBrowser(t, [refused, {status: 0}, ok]);
  t.mock.method(globalThis, "fetch", async () => Response.json(refused));
  assert.equal(await resolveSavedToken(), issued.workspace_token);
  assert.deepEqual(calls, ["/user-app/auth/workspace/token/home", "/auth/refresh-user-token", "/user-app/auth/workspace/token/home"]);
  const config = await readConfig();
  assert.equal(config.sessionCookies?.[0]?.value, "rotated");
  assert.equal(config.refreshToken, issued.refresh_token);
  assert.equal(config.authToken, issued.workspace_token);
});

test("direct -420 retries with a new session, even before the local expiration", async t => {
  const wt = token("WT", expiry - 600);
  await isolate(t, {...prior, authToken: wt});
  const calls = fakeBrowser(t, [ok]);
  t.mock.method(globalThis, "fetch", async (_: string, opt: any) =>
    Response.json(opt.headers.authorization === "bearer " + issued.workspace_token ? {status:0} : refused));
  assert.equal((await getMe({token: wt})).status, 0);
  assert.equal(calls.length, 1);
});

test("do not exchange a session on transient errors or switch accounts", async t => {
  await isolate(t);
  const calls = fakeBrowser(t, [{status: 0, data: {...issued, workspace_token: token("WT", expiry, "two")}},
    {status: 0, data: {...issued, workspace_token: token("WT", expiry, "one", "elsewhere")}}]);
  t.mock.method(globalThis, "fetch", async () => Response.json({status: -500}));
  await assert.rejects(renewSavedSession(), /refused/);
  assert.equal(calls.length, 0);
  for (let i = 0; i < 2; i++) {
    await assert.rejects(renewSavedSession({ reexchange: true }), {status:401});
    assert.deepEqual(await readConfig(), prior);
  }
});

test("end an expired browser session after one retry and suppress sensitive diagnostics", async t => {
  const calls = fakeBrowser(t, [refused, refused, new Error(cookie.value)]);
  await assert.rejects(exchangeWorkspace(prior), {status:401});
  assert.equal(calls.length, 2);
  await assert.rejects(exchangeWorkspace(prior), {message:"Browser session renewal request failed"});
  await assert.rejects(exchangeWorkspace({...prior,sessionCookies:[]}), {status:401});
  assert.equal(calls.length, 3);
});
