// Reads the lifetime out of a Plaud web token without calling the API.
// Plaud web tokens are JWTs that last about 300 days and cannot be refreshed,
// so the only warning a headless consumer gets is the `exp` claim.
// The signature is not checked here: this is for display, not trust.

export const DEFAULT_EXPIRY_WARN_DAYS = 14;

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

function readPayload(token: string): Record<string, unknown> | null {
  const parts = cleanToken(token).split(".");
  if (parts.length !== 3) return null;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function isoFromSeconds(value: unknown): string | null {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n * 1000).toISOString();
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
  const daysLeft = Math.round((msLeft / 86_400_000) * 10) / 10;
  return {
    issuedAt: isoFromSeconds(payload?.iat),
    expiresAt,
    daysLeft,
    expired: msLeft <= 0,
    expiresSoon: msLeft > 0 && daysLeft <= warnDays,
  };
}

export function describeExpiry(expiry: TokenExpiry): string {
  if (!expiry.expiresAt) return "no expiry in token";
  const day = expiry.expiresAt.slice(0, 10);
  if (expiry.expired) return `expired ${day}`;
  const days = Math.floor(expiry.daysLeft ?? 0);
  return `expires ${day} (${days} day${days === 1 ? "" : "s"} left)`;
}
