import fs from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { readConfig, writeConfig, type SessionCookies } from "./config.js";
import { withSessionLock } from "./session-lock.js";
import { sessionCookiesForApi } from "./workspace-session.js";
import { getMe, refreshWorkspaceToken, resolveSavedToken } from "./plaud-api.js";
import {
  credentialExpiry,
  isRefreshToken,
  sessionFromWebStorage,
  tokenKind,
  workspaceIdOf,
  type SavedCredential,
  type TokenExpiry,
} from "./token-info.js";

export type StatusUpdate = { msg: string; elapsedMs: number };

function cleanToken(token: string): string {
  return String(token || "")
    .trim()
    .replace(/^bearer\s+/i, "");
}

function isProbablyJwt(token: string): boolean {
  const t = cleanToken(token);
  return t.startsWith("eyJ") && t.length > 20;
}

function stripUrlQuery(url: string): string {
  try {
    const u = new URL(String(url));
    u.search = "";
    return u.toString();
  } catch {
    return "";
  }
}

export type SanitizedMe = {
  status: number | null;
  user: {
    id: string | null;
    email: string | null;
    nickname: string | null;
    country: string | null;
    userAreaName: string | null;
    avatarUrl: string | null;
  } | null;
  state: {
    isMembership: number | null;
    membershipType: string | null;
    membershipFlag: string | null;
  } | null;
};

export function sanitizeMe(me: any): SanitizedMe | null {
  if (!me || typeof me !== "object") return null;
  const dataUser = me.data_user && typeof me.data_user === "object" ? me.data_user : null;
  const dataState = me.data_state && typeof me.data_state === "object" ? me.data_state : null;

  const user = dataUser
    ? {
        id: dataUser.id || null,
        email: dataUser.email || null,
        nickname: dataUser.nickname || null,
        country: dataUser.country || null,
        userAreaName: dataUser.user_area_name || null,
        avatarUrl: dataUser.avatar ? stripUrlQuery(dataUser.avatar) : null,
      }
    : null;

  const state = dataState
    ? {
        isMembership: dataState.is_membership ?? null,
        membershipType: dataState.membership_type ?? null,
        membershipFlag: dataState.membership_flag ?? null,
      }
    : null;

  return { status: me.status ?? null, user, state };
}

// Checks the token with /user/me. renewOn401 lets the saved session renew and retry when the token
// is its own; leave it off when checking a token that isn't saved yet.
export async function validateToken(
  token: string,
  { renewOn401 = false }: { renewOn401?: boolean } = {},
): Promise<{ ok: true; me: SanitizedMe | null } | { ok: false; reason: string }> {
  if (!token) return { ok: false, reason: "missing" };
  try {
    const me = await getMe({ token, renewOn401 });
    return { ok: true, me: sanitizeMe(me) };
  } catch (error: any) {
    return { ok: false, reason: error?.message || "invalid" };
  }
}

export async function saveToken(token: string): Promise<string> {
  const clean = cleanToken(token);
  if (!isProbablyJwt(clean)) throw new Error("Invalid token format");
  await withSessionLock(() => writeConfig({ authToken: clean }));
  return clean;
}

export async function saveCredential(cred: SavedCredential, cookies?: SessionCookies): Promise<SavedCredential> {
  const clean: SavedCredential = { authToken: cleanToken(cred.authToken) };
  if (!isProbablyJwt(clean.authToken)) throw new Error("Invalid token format");
  if (cred.refreshToken) {
    clean.refreshToken = cleanToken(cred.refreshToken);
    clean.workspaceId = cred.workspaceId || workspaceIdOf(clean.refreshToken) || undefined;
  }
  await withSessionLock(() => writeConfig({
    ...clean, ...(clean.refreshToken && cookies?.length ? { sessionCookies: cookies } : {}),
  }));
  return clean;
}

// Turn what `login --with-token` read from stdin into a credential. A refresh token (typ "WRT")
// is renewed once right away, which both checks it and gives the 24-hour token to send.
export async function credentialFromInput(input: string): Promise<SavedCredential> {
  const token = cleanToken(input);
  if (!isProbablyJwt(token)) throw Object.assign(new Error("Invalid token. Provide the JWT starting with `eyJ`."), { code: "VALIDATION" });
  if (!isRefreshToken(token)) return { authToken: token };
  return await refreshWorkspaceToken({ refreshToken: token });
}

export type KeepDecision =
  | { keep: false }
  | { keep: true; currentExpiry: TokenExpiry; newExpiry: TokenExpiry; checked: boolean };

// Login never swaps a working saved credential for one that ends sooner (on 2026-12-09 a fresh
// sign-in replaced a 300-day token with a 24-hour one). Replacing it on purpose takes `auth logout`.
export async function shouldKeepSavedCredential(next: SavedCredential): Promise<KeepDecision> {
  const cfg = await readConfig();
  if (!cfg?.authToken) return { keep: false };
  const current: SavedCredential = { authToken: cfg.authToken, refreshToken: cfg.refreshToken, workspaceId: cfg.workspaceId };
  const currentExpiry = credentialExpiry(current);
  const newExpiry = credentialExpiry(next);
  if (!currentExpiry.expiresAt || currentExpiry.expired) return { keep: false };
  if (newExpiry.expiresAt && Date.parse(newExpiry.expiresAt) >= Date.parse(currentExpiry.expiresAt)) return { keep: false };
  // The saved one lasts longer. Keep it only while Plaud still accepts it.
  try {
    await getMe({ token: await resolveSavedToken() });
    return { keep: true, currentExpiry, newExpiry, checked: true };
  } catch (err: any) {
    const status = err?.status;
    if (status === 401 || status === 403 || err?.data?.status === -419 || err?.data?.status === -420) return { keep: false };
    // Couldn't tell (network, 5xx): keep the longer one rather than risk losing it.
    return { keep: true, currentExpiry, newExpiry, checked: false };
  }
}

export async function importTokenFromHar(harPath: string): Promise<string> {
  const raw = await fs.readFile(harPath, "utf8");
  const har = JSON.parse(raw);
  const entries = har?.log?.entries;
  if (!Array.isArray(entries)) {
    throw new Error("Invalid HAR: missing log.entries");
  }

  // The web app signs data calls with the 24-hour workspace token and its renewal call with the
  // refresh token. Prefer the refresh token (it renews into a full session, and a HAR older than a
  // day has no working workspace token), then the most recent workspace token, then an older-style token.
  let workspaceToken = "";
  let otherToken = "";
  let refreshToken = "";
  for (const entry of entries) {
    const req = entry?.request;
    const headers = req?.headers;
    if (!Array.isArray(headers)) continue;
    const auth = headers.find((h: any) => String(h?.name || "").toLowerCase() === "authorization")?.value;
    if (!auth) continue;
    if (!String(auth).toLowerCase().startsWith("bearer ")) continue;

    const token = cleanToken(auth);
    if (!isProbablyJwt(token)) continue;
    if (isRefreshToken(token)) refreshToken = token;
    else if (tokenKind(token) === "WT") workspaceToken = token;
    else otherToken ||= token;
  }

  const best = refreshToken || workspaceToken || otherToken;
  if (best) return best;
  throw new Error("No bearer token found in HAR");
}

export type BrowserCapture = {
  credential: SavedCredential;
  sessionCookies?: SessionCookies;
  // How the session was found: the web app's saved workspace entry, a fresh one minted from the
  // signed-in browser, or only the 24-hour token (no renewal) / an older long-lived token.
  via: "web-storage" | "minted" | "header-only" | "legacy-token";
  // The window closed before the session could be read, which is why it's header-only.
  windowClosedEarly?: boolean;
};

const API_ORIGIN = "https://api.plaud.ai";

// Opens Chrome on the web app, waits for the user to sign in, then saves what lets the CLI keep
// working: since late 2026 that is the workspace session (24-hour token + refresh token), read from
// the app's localStorage. The first Authorization header alone is only good for 24 hours.
export async function captureSessionFromBrowser({
  url = "https://web.plaud.ai/",
  timeoutMs = 180_000,
  channel = "chrome",
  headless = false,
  onStatus,
  launcher,
}: {
  url?: string;
  timeoutMs?: number;
  channel?: string;
  headless?: boolean;
  onStatus?: (s: StatusUpdate) => void;
  /** Stands in for playwright-core's `chromium` (tests). */
  launcher?: { launch(options: { headless: boolean; channel: string }): Promise<any> };
}): Promise<BrowserCapture> {
  let chromium = launcher;
  if (!chromium) {
    try {
      ({ chromium } = await import("playwright-core"));
    } catch {
      throw new Error("Missing dependency: playwright-core");
    }
  }
  const startedAt = Date.now();
  const status = (msg: string) => {
    if (typeof onStatus === "function") onStatus({ msg, elapsedMs: Date.now() - startedAt });
  };

  status(`Launching browser (${channel}${headless ? ", headless" : ""})`);

  let browser: any;
  try {
    browser = await chromium!.launch({ headless, channel });
  } catch {
    throw new Error(
      `Failed to launch browser channel "${channel}". Install Chrome/Edge, or use \`plaud auth login --with-token\`.`,
    );
  }

  try {
    const context = await browser.newContext();
    const capture = async (credential: SavedCredential, via: BrowserCapture["via"]): Promise<BrowserCapture> => {
      const cookies = context.cookies ? sessionCookiesForApi(await context.cookies().catch(() => [])) : [];
      return { credential, via, ...(cookies.length ? { sessionCookies: cookies } : {}) };
    };
    const page = await context.newPage();

    // The person can close the sign-in window, or quit the browser, at any time. Waits below sleep on
    // a plain timer (not the page, which dies with the window) and check this, so closing the window
    // ends login with a plain message. Sign-in can move to another tab (a provider's popup), so only
    // the last tab closing counts.
    const openPages = (): any[] =>
      browser.isConnected() ? context.pages().filter((p: any) => !p.isClosed()) : [];
    const windowClosed = () => openPages().length === 0;
    const windowClosedError = () =>
      new Error(
        "The sign-in window was closed before sign-in finished. Run `plaud auth login` again, or use `plaud auth login --with-token`.",
      );

    let workspaceToken = "";
    let otherToken = "";

    const maybeCapture = (request: any) => {
      try {
        const reqUrl = new URL(request.url());
        if (reqUrl.origin !== API_ORIGIN) return;
        const headers = request.headers?.() || {};
        const auth = headers.authorization || headers.Authorization;
        if (!auth || !String(auth).toLowerCase().startsWith("bearer ")) return;
        const token = cleanToken(auth);
        if (!isProbablyJwt(token)) return;
        if (tokenKind(token) === "WT") workspaceToken = token;
        else if (!isRefreshToken(token)) otherToken = token;
      } catch {
        // ignore
      }
    };

    page.on("request", maybeCapture);
    context.on("request", maybeCapture);

    status("Opening Plaud (sign in in the browser window)");
    try {
      await page.goto(url, { waitUntil: "domcontentloaded" });
    } catch (err: any) {
      // Closing during the first load can fail the load (net::ERR_ABORTED) a moment before the tab
      // reports closed, so give it that moment before deciding which happened.
      if (!windowClosed() && !page.isClosed()) await sleep(300);
      if (windowClosed()) throw windowClosedError();
      // The first tab closed but another is open: keep waiting there.
      if (!page.isClosed()) {
        const reason = String(err?.message || err).split("\n")[0].replace(/^page\.goto:\s*/, "");
        throw new Error(`Couldn't open ${url} in the browser (${reason}).`);
      }
    }

    const appPage = (): any => {
      const pages = openPages();
      return pages.find((p: any) => /^https:\/\/(?:web|app)\.plaud\.ai\//.test(p.url()));
    };
    const readStorage = async (): Promise<Array<[string, string | null]>> => {
      const target = appPage();
      if (!target) return [];
      return await target
        .evaluate(() =>
          Object.keys(localStorage)
            .filter((k) => k.endsWith(":workspaceList") || k.endsWith(":currentWorkspaceId"))
            .map((k) => [k, localStorage.getItem(k)] as [string, string | null]),
        )
        .catch(() => [] as Array<[string, string | null]>);
    };

    // Wait for the app to open a workspace: its saved session, or at least a workspace token on a
    // request. An older-style token alone can appear first (the app trades it for a workspace, and
    // someone with several workspaces may still be picking one), so it doesn't end the wait.
    status("Waiting for sign-in");
    const deadline = startedAt + timeoutMs;
    let lastStorageRead = 0;
    let otherSeenAt = 0;
    // After an older-style token shows up, allow a minute for picking a workspace before settling for it.
    const giveUpAt = () => (otherSeenAt ? Math.min(deadline, otherSeenAt + 60_000) : deadline);
    while (!workspaceToken && Date.now() < giveUpAt()) {
      if (otherToken && !otherSeenAt) otherSeenAt = Date.now();
      if (Date.now() - lastStorageRead >= 1_000) {
        lastStorageRead = Date.now();
        const session = sessionFromWebStorage(await readStorage());
        if (session) return await capture(session, "web-storage");
      }
      if (windowClosed()) {
        // A token seen before the close (it can land while storage is being read) still works, so
        // use it; the code after the loop handles both kinds.
        if (workspaceToken || otherToken) break;
        throw windowClosedError();
      }
      await sleep(250);
    }
    if (!workspaceToken) {
      if (otherToken) return { credential: { authToken: otherToken }, via: "legacy-token" };
      throw new Error(
        "Timed out waiting for sign-in. Complete it in the opened browser window, or use `plaud auth login --with-token`.",
      );
    }

    status("Reading the session");
    const storageDeadline = Date.now() + 10_000;
    while (Date.now() < storageDeadline && !windowClosed()) {
      const session = sessionFromWebStorage(await readStorage());
      if (session) return await capture(session, "web-storage");
      await sleep(500);
    }

    // No saved entry: mint a workspace session from the signed-in browser, as the app itself does.
    // The sign-in cookie is what authorizes this (checked live 2026-12-09; no bearer needed).
    // Minting replaces the previous workspace session for this sign-in, which is only this
    // browser's own, closed right after.
    const workspaceId = workspaceIdOf(workspaceToken);
    const mintPage = appPage();
    if (workspaceId && mintPage) {
      const minted = await mintPage
        .evaluate(
          async ({ origin, wid }: { origin: string; wid: string }) => {
            const r = await fetch(`${origin}/user-app/auth/workspace/token/${encodeURIComponent(wid)}`, {
              method: "POST",
              credentials: "include",
              headers: { "content-type": "application/json", "app-platform": "web", "edit-from": "web" },
              body: "{}",
            });
            const body = await r.json().catch(() => null);
            const d = body?.data;
            return body?.status === 0 && d ? { wt: d.workspace_token ?? d.access_token ?? null, wrt: d.refresh_token ?? null } : null;
          },
          { origin: API_ORIGIN, wid: workspaceId },
        )
        .catch(() => null);
      if (minted?.wt && minted?.wrt && isRefreshToken(minted.wrt)) {
        return await capture({ authToken: cleanToken(minted.wt), refreshToken: cleanToken(minted.wrt), workspaceId }, "minted");
      }
    }

    return { credential: { authToken: workspaceToken }, via: "header-only", ...(windowClosed() ? { windowClosedEarly: true } : {}) };
  } finally {
    status("Closing browser");
    // Already gone if the person quit it; nothing left to close.
    await browser.close().catch(() => {});
  }
}
