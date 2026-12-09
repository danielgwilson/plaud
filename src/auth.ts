import fs from "node:fs/promises";
import { readConfig, writeConfig } from "./config.js";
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

function sanitizeMe(me: any): SanitizedMe | null {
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

export async function validateToken(
  token: string,
): Promise<{ ok: true; me: SanitizedMe | null } | { ok: false; reason: string }> {
  if (!token) return { ok: false, reason: "missing" };
  try {
    const me = await getMe({ token });
    return { ok: true, me: sanitizeMe(me) };
  } catch (error: any) {
    return { ok: false, reason: error?.message || "invalid" };
  }
}

export async function saveToken(token: string): Promise<string> {
  const clean = cleanToken(token);
  if (!isProbablyJwt(clean)) throw new Error("Invalid token format");
  await writeConfig({ authToken: clean });
  return clean;
}

export async function saveCredential(cred: SavedCredential): Promise<SavedCredential> {
  const clean: SavedCredential = { authToken: cleanToken(cred.authToken) };
  if (!isProbablyJwt(clean.authToken)) throw new Error("Invalid token format");
  if (cred.refreshToken) {
    clean.refreshToken = cleanToken(cred.refreshToken);
    clean.workspaceId = cred.workspaceId || workspaceIdOf(clean.refreshToken) || undefined;
  }
  await writeConfig(clean);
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
    if (status === 401 || status === 403) return { keep: false };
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

  for (const entry of entries) {
    const req = entry?.request;
    const headers = req?.headers;
    if (!Array.isArray(headers)) continue;
    const auth = headers.find((h: any) => String(h?.name || "").toLowerCase() === "authorization")?.value;
    if (!auth) continue;
    if (!String(auth).toLowerCase().startsWith("bearer ")) continue;

    const token = cleanToken(auth);
    if (!isProbablyJwt(token)) continue;
    return token;
  }

  throw new Error("No bearer token found in HAR");
}

export type BrowserCapture = {
  credential: SavedCredential;
  // How the session was found: the web app's saved workspace entry, a fresh one minted from the
  // signed-in browser, or only the 24-hour token (no renewal) / an older long-lived token.
  via: "web-storage" | "minted" | "header-only" | "legacy-token";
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
}: {
  url?: string;
  timeoutMs?: number;
  channel?: string;
  headless?: boolean;
  onStatus?: (s: StatusUpdate) => void;
}): Promise<BrowserCapture> {
  let playwright: any;
  try {
    playwright = await import("playwright-core");
  } catch {
    throw new Error("Missing dependency: playwright-core");
  }

  const { chromium } = playwright;
  const startedAt = Date.now();
  const status = (msg: string) => {
    if (typeof onStatus === "function") onStatus({ msg, elapsedMs: Date.now() - startedAt });
  };

  status(`Launching browser (${channel}${headless ? ", headless" : ""})`);

  let browser: any;
  try {
    browser = await chromium.launch({ headless, channel });
  } catch {
    throw new Error(
      `Failed to launch browser channel "${channel}". Install Chrome/Edge, or use \`plaud auth login --with-token\`.`,
    );
  }

  try {
    const context = await browser.newContext();
    const page = await context.newPage();

    let workspaceToken = "";
    let otherToken = "";

    const maybeCapture = (request: any) => {
      try {
        const reqUrl = new URL(request.url());
        if (!reqUrl.hostname.endsWith("plaud.ai") || !reqUrl.hostname.startsWith("api")) return;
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
    await page.goto(url, { waitUntil: "domcontentloaded" });

    status("Waiting for sign-in");
    const deadline = startedAt + timeoutMs;
    while (!workspaceToken && !otherToken && Date.now() < deadline) {
      await page.waitForTimeout(250);
    }
    if (!workspaceToken && !otherToken) {
      throw new Error(
        "Timed out waiting for sign-in. Complete it in the opened browser window, or use `plaud auth login --with-token`.",
      );
    }

    // An older long-lived token can show up first; give the app a moment to switch to the workspace token.
    if (!workspaceToken) {
      const grace = Date.now() + 5_000;
      while (!workspaceToken && Date.now() < grace) await page.waitForTimeout(250);
    }
    if (!workspaceToken) return { credential: { authToken: otherToken }, via: "legacy-token" };

    status("Reading the session");
    const appPage = () => context.pages().find((p: any) => /^https:\/\/[^/]*plaud\.ai\//.test(p.url())) ?? page;
    const readStorage = async (): Promise<Array<[string, string | null]>> =>
      await appPage()
        .evaluate(() =>
          Object.keys(localStorage)
            .filter((k) => k.endsWith(":workspaceList") || k.endsWith(":currentWorkspaceId"))
            .map((k) => [k, localStorage.getItem(k)] as [string, string | null]),
        )
        .catch(() => [] as Array<[string, string | null]>);

    const storageDeadline = Date.now() + 10_000;
    while (Date.now() < storageDeadline) {
      const session = sessionFromWebStorage(await readStorage());
      if (session) return { credential: session, via: "web-storage" };
      await page.waitForTimeout(500);
    }

    // No saved entry: mint a workspace session from the signed-in browser, as the app itself does.
    const workspaceId = workspaceIdOf(workspaceToken);
    if (workspaceId) {
      const minted = await appPage()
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
        return { credential: { authToken: cleanToken(minted.wt), refreshToken: cleanToken(minted.wrt), workspaceId }, via: "minted" };
      }
    }

    return { credential: { authToken: workspaceToken }, via: "header-only" };
  } finally {
    status("Closing browser");
    await browser.close();
  }
}
