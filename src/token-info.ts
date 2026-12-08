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
