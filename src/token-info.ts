// Reads lifetimes out of Plaud tokens without calling the API.
// The signature is not checked here: this is for display, not trust.
//
// Two kinds of saved credential exist (seen 2026-12-09):
// - Older sign-ins gave one user token (header typ "UT" or "JWT") that lasts about 300 days
//   and can't be renewed. Its `exp` is the end of access.
// - Sign-ins since about December 2026 give a workspace token (typ "WT", 24 hours) plus a
//   workspace refresh token (typ "WRT"). The refresh token renews the 24-hour token, but its
//   own `exp` is fixed when the session starts (about 30 days), so it marks the end of access.

export const DEFAULT_EXPIRY_WARN_DAYS = 14;
// A renewable session only lasts about a month, so a 14-day warning would nag for half of it.
export const DEFAULT_SESSION_WARN_DAYS = 7;

export type TokenExpiry = {
  issuedAt: string | null;
  expiresAt: string | null;
  daysLeft: number | null;
  expired: boolean | null;
  expiresSoon: boolean | null;
};

function cleanToken(token: string): string {
  return String(token || "")
    .trim()
    .replace(/^bearer\s+/i, "");
}

function readPart(token: string, index: 0 | 1): Record<string, unknown> | null {
  const parts = cleanToken(token).split(".");
  if (parts.length !== 3) return null;
  try {
    const parsed = JSON.parse(Buffer.from(parts[index], "base64url").toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function readPayload(token: string): Record<string, unknown> | null {
  return readPart(token, 1);
}

// "WT" (24-hour workspace token), "WRT" (workspace refresh token), "UT"/"JWT" (older user token).
export function tokenKind(token: string): string | null {
  const typ = readPart(token, 0)?.typ;
  return typeof typ === "string" ? typ : null;
}

export function isRefreshToken(token: string): boolean {
  return tokenKind(token) === "WRT";
}

// Workspace tokens and their refresh tokens carry the workspace id as `wid`.
// The `sub` claim: which person the token belongs to.
export function subjectOf(token: string): string | null {
  const sub = readPayload(token)?.sub;
  return typeof sub === "string" && sub ? sub : null;
}

export function workspaceIdOf(token: string): string | null {
  const wid = readPayload(token)?.wid;
  return typeof wid === "string" && wid ? wid : null;
}

export type SavedCredential = { authToken: string; refreshToken?: string; workspaceId?: string };

// When does access end? For a renewable session, when the refresh token does.
export function credentialExpiry(cred: SavedCredential, opts: { now?: number; warnDays?: number } = {}): TokenExpiry {
  const renewable = !!cred.refreshToken;
  const warnDays = opts.warnDays ?? (renewable ? DEFAULT_SESSION_WARN_DAYS : DEFAULT_EXPIRY_WARN_DAYS);
  return tokenExpiry(renewable ? (cred.refreshToken as string) : cred.authToken, { now: opts.now, warnDays });
}

// Pull the signed-in workspace session out of the web app's localStorage
// (`<prefix>:currentWorkspaceId` and `<prefix>:workspaceList`, as of 2026-12).
export function sessionFromWebStorage(entries: Array<[string, string | null]>): SavedCredential | null {
  const find = (suffix: string) => entries.find(([k]) => k.endsWith(suffix))?.[1] ?? null;
  const parse = (v: string | null): unknown => {
    if (v == null) return null;
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  };
  const list = parse(find(":workspaceList"));
  const items = Array.isArray(list) ? list : Array.isArray((list as any)?.value) ? (list as any).value : [];
  const current = parse(find(":currentWorkspaceId"));
  const usable = items.filter(
    (w: any) => w && typeof w.workspaceToken === "string" && typeof w.refreshToken === "string" && isRefreshToken(w.refreshToken),
  );
  const pick = usable.find((w: any) => w.workspaceId === current) ?? (usable.length === 1 ? usable[0] : null);
  if (!pick) return null;
  return {
    authToken: cleanToken(pick.workspaceToken),
    refreshToken: cleanToken(pick.refreshToken),
    workspaceId: typeof pick.workspaceId === "string" ? pick.workspaceId : workspaceIdOf(pick.refreshToken) ?? undefined,
  };
}

const DAY_MS = 86_400_000;

// JWT times are numbers of seconds. Anything else (a string, a boolean, a date past year 275760)
// is treated as unreadable rather than coerced, so a bad claim can't crash or fake an expiry.
function isoFromSeconds(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function tokenExpiry(
  token: string,
  { now = Date.now(), warnDays = DEFAULT_EXPIRY_WARN_DAYS }: { now?: number; warnDays?: number } = {},
): TokenExpiry {
  const payload = readPayload(token);
  const expiresAt = isoFromSeconds(payload?.exp);
  if (!expiresAt) {
    return { issuedAt: isoFromSeconds(payload?.iat), expiresAt: null, daysLeft: null, expired: null, expiresSoon: null };
  }
  const msLeft = Date.parse(expiresAt) - now;
  return {
    issuedAt: isoFromSeconds(payload?.iat),
    expiresAt,
    // Rounded down, so "1 day left" never shows with 23 hours to go.
    daysLeft: Math.floor((msLeft / DAY_MS) * 10) / 10,
    expired: msLeft <= 0,
    // Compared on exact time: warnDays 0 never warns, and 14.04 days left isn't "within 14".
    expiresSoon: msLeft > 0 && msLeft <= warnDays * DAY_MS,
  };
}

export function describeExpiry(expiry: TokenExpiry): string {
  if (!expiry.expiresAt) return "no expiry in token";
  const day = expiry.expiresAt.slice(0, 10);
  if (expiry.expired) return `expired ${day}`;
  const days = Math.floor(expiry.daysLeft ?? 0);
  if (days < 1) return `expires ${day} (less than a day left)`;
  return `expires ${day} (${days} day${days === 1 ? "" : "s"} left)`;
}

// "expires 2027-03-10 (91 days left)" for a fixed token;
// "renews daily until 2027-01-08 (30 days left)" for a renewable session.
export function describeCredential(cred: SavedCredential, expiry: TokenExpiry): string {
  if (!cred.refreshToken || !expiry.expiresAt || expiry.expired) return describeExpiry(expiry);
  return describeExpiry(expiry).replace(/^expires /, "renews daily until ");
}
