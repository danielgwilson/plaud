import type { PlaudConfig, SessionCookies } from "./config.js";
import { subjectOf, tokenExpiry, tokenKind, workspaceIdOf } from "./token-info.js";

// The disposable login browser also visits third-party identity providers.
// Persist only secure, first-party authentication cookies applicable to the API.
export function sessionCookiesForApi(cookies: SessionCookies): SessionCookies {
  return cookies.filter(c => c.secure && c.httpOnly &&
    [".plaud.ai", "api.plaud.ai", ".api.plaud.ai"].includes(c.domain) &&
    (c.expires === -1 || c.expires * 1000 > Date.now()) &&
    ["/auth/refresh-user-token", "/user-app/auth/workspace/token/"].some(p => p.startsWith(c.path)));
}

export function recoveryExpiry(config: PlaudConfig): string | null {
  const renew = sessionCookiesForApi(config.sessionCookies ?? [])
    .find(c => c.path === "/auth/refresh-user-token" && c.expires > 0);
  return renew ? new Date(renew.expires * 1000).toISOString() : null;
}

function loginRequired() {
  return Object.assign(new Error("The browser sign-in has expired or cannot renew this workspace"), { status: 401 });
}

// Same exchange as interactive login, with only this CLI's first-party cookies.
// Playwright applies cookie scope/expiry and collects any rotated Set-Cookie values.
export async function exchangeWorkspace(config: PlaudConfig) {
  const cookies = sessionCookiesForApi(config.sessionCookies ?? []);
  const prior = config.authToken ?? "";
  const wid = workspaceIdOf(prior);
  const user = subjectOf(prior);
  if (!cookies.length || !user || !wid || tokenKind(prior) !== "WT" ||
      (config.workspaceId && config.workspaceId !== wid)) throw loginRequired();
  const { request } = await import("playwright-core");
  const context = await request.newContext({
    storageState: { cookies, origins: [] },
    extraHTTPHeaders: { "app-platform": "web", "edit-from": "web", origin: "https://web.plaud.ai" },
  });
  try {
    const post = async (path: string) => {
      // Never include Playwright request diagnostics (which can include headers) in errors.
      const response = await context.post("https://api.plaud.ai" + path, {
        data: {}, maxRedirects: 0, timeout: 15_000,
      }).catch(() => { throw new Error("Browser session renewal request failed"); });
      if (response.status() === 401) return null;
      if (!response.ok()) throw Object.assign(new Error("Browser session renewal failed"), { status: response.status() });
      const body = await response.json().catch(() => null);
      if (body?.status === -401 || body?.status === -419 || body?.status === -420) return null;
      if (body?.status !== 0) throw new Error("Unexpected browser session renewal response");
      return body;
    };
    const path = "/user-app/auth/workspace/token/" + encodeURIComponent(wid);
    let result = await post(path);
    if (!result) {
      if (!await post("/auth/refresh-user-token")) throw loginRequired();
      result = await post(path);
    }
    const authToken = result?.data?.workspace_token ?? result?.data?.access_token;
    const refreshToken = result?.data?.refresh_token;
    if (typeof authToken !== "string" || typeof refreshToken !== "string" ||
        tokenKind(authToken) !== "WT" || tokenKind(refreshToken) !== "WRT" ||
        subjectOf(authToken) !== user || workspaceIdOf(authToken) !== wid ||
        workspaceIdOf(refreshToken) !== wid || (subjectOf(refreshToken) && subjectOf(refreshToken) !== user) ||
        tokenExpiry(authToken).expired !== false || tokenExpiry(refreshToken).expired !== false) throw loginRequired();
    const sessionCookies = sessionCookiesForApi((await context.storageState()).cookies);
    return { authToken, refreshToken, workspaceId: wid, sessionCookies };
  } finally {
    await context.dispose();
  }
}
