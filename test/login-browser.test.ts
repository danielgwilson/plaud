import test from "node:test";
import assert from "node:assert/strict";
import { captureSessionFromBrowser } from "../src/auth.js";

// Browser sign-in against a stand-in for Playwright's chromium, so these run without Chrome.
// What they pin down: closing the window (or quitting the browser) mid-sign-in ends login with a
// plain message, not Playwright's "Target page, context or browser has been closed".

const DAY_S = 86_400;
const WID = "wsSynthetic01";
const now = () => Math.floor(Date.now() / 1000);
function jwt(typ: string, payload: Record<string, unknown>): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${enc({ alg: "HS256", typ })}.${enc(payload)}.synthetic-signature`;
}
const wt = () => jwt("WT", { sub: "u", wid: WID, iat: now() - 60, exp: now() + DAY_S });
const wrt = () => jwt("WRT", { sub: "u", wid: WID, iat: now() - 60, exp: now() + 30 * DAY_S });
const fixed = () => jwt("UT", { sub: "u", iat: now() - 60, exp: now() + 300 * DAY_S });

const CLOSED = "Target page, context or browser has been closed";

type FakePage = {
  url(): string;
  isClosed(): boolean;
  close(): void;
  storage: Array<[string, string | null]>;
  on(event: string, fn: (r: unknown) => void): void;
  goto(url: string): Promise<void>;
  evaluate(fn: unknown, arg?: unknown): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
};

function fakeChromium({ gotoError, closeAfterGotoError }: { gotoError?: string; closeAfterGotoError?: number } = {}) {
  let connected = true;
  let onRead: (() => void) | null = null;
  let closeCalls = 0;
  const pages: FakePage[] = [];
  const requestHandlers: Array<(r: unknown) => void> = [];

  const makePage = (startUrl = "about:blank"): FakePage => {
    let closed = false;
    let current = startUrl;
    const dead = (call: string) => closed || !connected ? new Error(`page.${call}: ${CLOSED}`) : null;
    const page: FakePage = {
      url: () => current,
      isClosed: () => closed,
      close: () => {
        closed = true;
      },
      storage: [],
      on: (event, fn) => {
        if (event === "request") requestHandlers.push(fn);
      },
      goto: async (url) => {
        const err = dead("goto");
        if (err) throw err;
        if (gotoError) {
          if (closeAfterGotoError !== undefined) setTimeout(() => page.close(), closeAfterGotoError);
          throw new Error(gotoError);
        }
        current = url;
      },
      // Reading storage takes no argument; minting does (and finds nothing here).
      evaluate: async (_fn, arg) => {
        const err = dead("evaluate");
        if (err) throw err;
        if (arg !== undefined) return null;
        const hook = onRead;
        onRead = null;
        hook?.();
        return page.storage;
      },
      // Like Playwright: waits, and fails if the page is gone before or after.
      waitForTimeout: async (ms) => {
        let err = dead("waitForTimeout");
        if (err) throw err;
        await new Promise((resolve) => setTimeout(resolve, ms));
        err = dead("waitForTimeout");
        if (err) throw err;
      },
    };
    pages.push(page);
    return page;
  };

  const context = {
    newPage: async () => makePage(),
    pages: () => pages.filter((p) => !p.isClosed()),
    on: (event: string, fn: (r: unknown) => void) => {
      if (event === "request") requestHandlers.push(fn);
    },
  };
  const browser = {
    newContext: async () => context,
    isConnected: () => connected,
    close: async () => {
      closeCalls += 1;
      if (!connected) throw new Error(`browser.close: ${CLOSED}`);
      connected = false;
    },
  };

  return {
    launcher: { launch: async () => browser },
    firstPage: () => pages[0],
    openTab: (url: string) => makePage(url),
    quit: () => {
      connected = false;
    },
    sendRequest: (token: string) => {
      const request = { url: () => "https://api.plaud.ai/file/simple/web", headers: () => ({ authorization: `bearer ${token}` }) };
      for (const fn of requestHandlers) fn(request);
    },
    closeCalls: () => closeCalls,
    // Runs inside the next storage read, as if it happened while that read was in flight.
    duringNextRead: (fn: () => void) => {
      onRead = fn;
    },
  };
}

const later = (ms: number, fn: () => void) => setTimeout(fn, ms);
const signIn = (launcher: { launch(): Promise<unknown> }) =>
  captureSessionFromBrowser({ launcher: launcher as any, timeoutMs: 20_000 });

test("closing the sign-in window ends login with a plain message", async () => {
  const fake = fakeChromium();
  later(300, () => fake.firstPage().close());
  const started = Date.now();
  await assert.rejects(signIn(fake.launcher), (err: Error) => {
    assert.match(err.message, /sign-in window was closed before sign-in finished/);
    assert.doesNotMatch(err.message, /Target page/);
    return true;
  });
  assert.ok(Date.now() - started < 5_000, "gave up right away instead of waiting out the timeout");
  assert.equal(fake.closeCalls(), 1);
});

test("quitting the browser ends login the same way, and closing it again doesn't throw", async () => {
  const fake = fakeChromium();
  later(300, () => fake.quit());
  await assert.rejects(signIn(fake.launcher), /sign-in window was closed before sign-in finished/);
  assert.equal(fake.closeCalls(), 1);
});

test("sign-in that moves to another tab keeps going after the first tab closes", async () => {
  const fake = fakeChromium();
  later(200, () => {
    const other = fake.openTab("https://web.plaud.ai/");
    fake.firstPage().close();
    later(600, () => {
      other.storage = [
        ["p:workspaceList", JSON.stringify([{ workspaceId: WID, workspaceToken: wt(), refreshToken: wrt() }])],
        ["p:currentWorkspaceId", JSON.stringify(WID)],
      ];
    });
  });
  const capture = await signIn(fake.launcher);
  assert.equal(capture.via, "web-storage");
  assert.ok(capture.credential.refreshToken, "saved a renewable session");
  assert.equal(capture.credential.workspaceId, WID);
});

test("an older-style token seen before the window closed is still used", async () => {
  const fake = fakeChromium();
  const token = fixed();
  later(200, () => fake.sendRequest(token));
  later(500, () => fake.firstPage().close());
  const capture = await signIn(fake.launcher);
  assert.equal(capture.via, "legacy-token");
  assert.equal(capture.credential.authToken, token);
});

test("a 24-hour token seen before the window closed is used without waiting for storage", async () => {
  const fake = fakeChromium();
  const token = wt();
  later(200, () => {
    fake.sendRequest(token);
    fake.firstPage().close();
  });
  const started = Date.now();
  const capture = await signIn(fake.launcher);
  assert.equal(capture.via, "header-only");
  assert.equal(capture.windowClosedEarly, true);
  assert.equal(capture.credential.authToken, token);
  assert.ok(Date.now() - started < 5_000, "skipped the 10-second storage wait");
});

test("a 24-hour token that lands while storage is being read, as the window closes, is still used", async () => {
  const fake = fakeChromium();
  const token = wt();
  later(1_100, () =>
    fake.duringNextRead(() => {
      fake.sendRequest(token);
      fake.firstPage().close();
    }),
  );
  const capture = await signIn(fake.launcher);
  assert.equal(capture.via, "header-only");
  assert.equal(capture.windowClosedEarly, true);
  assert.equal(capture.credential.authToken, token);
});

test("closing the window during the first page load gives the plain message, not the load error", async () => {
  const fake = fakeChromium({ gotoError: "page.goto: net::ERR_ABORTED; maybe frame was detached?", closeAfterGotoError: 100 });
  await assert.rejects(signIn(fake.launcher), /sign-in window was closed before sign-in finished/);
});

test("a page that won't load gives a plain error", async () => {
  const fake = fakeChromium({
    gotoError: "page.goto: net::ERR_NAME_NOT_RESOLVED at https://web.plaud.ai/\nCall log:\n  - navigating to \"https://web.plaud.ai/\"",
  });
  await assert.rejects(signIn(fake.launcher), (err: Error) => {
    assert.equal(err.message, "Couldn't open https://web.plaud.ai/ in the browser (net::ERR_NAME_NOT_RESOLVED at https://web.plaud.ai/).");
    return true;
  });
});
