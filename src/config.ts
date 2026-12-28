import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { BrowserContext } from "playwright-core";

export type SessionCookies = Awaited<ReturnType<BrowserContext["cookies"]>>;

export type PlaudConfig = {
  // What API calls send: an older ~300-day user token, or a 24-hour workspace token.
  authToken?: string;
  // Present for renewable sessions: renews authToken until the session ends (~30 days after sign-in).
  refreshToken?: string;
  workspaceId?: string;
  // Only the CLI sign-in's first-party session. Never exported by auth token/push.
  sessionCookies?: SessionCookies;
};

function getConfigDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  return xdg && xdg.trim() ? xdg : path.join(os.homedir(), ".config");
}

export function getConfigPath(): string {
  return path.join(getConfigDir(), "plaud", "config.json");
}

export async function readConfig(): Promise<PlaudConfig> {
  const configPath = getConfigPath();
  try {
    const raw = await fs.readFile(configPath, "utf8");
    const parsed = JSON.parse(raw);
    return typeof parsed === "object" && parsed ? (parsed as PlaudConfig) : {};
  } catch {
    return {};
  }
}

const IN_PLACE_FALLBACK_CODES = new Set(["EACCES", "EPERM", "EBUSY", "EXDEV"]);

export async function writeConfig(config: PlaudConfig): Promise<void> {
  const configPath = getConfigPath();
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  const json = JSON.stringify(config, null, 2);
  // Write a private temp file and rename it over the config, so a reader (or a second
  // command renewing the token at the same moment) never sees a half-written file.
  // Where that can't work (a folder we can't create files in, a single-file bind mount that
  // can't be renamed over), write the file in place as before.
  const tmp = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(tmp, json, { mode: 0o600 });
    await fs.chmod(tmp, 0o600);
    await fs.rename(tmp, configPath);
    return;
  } catch (err: any) {
    // Never leave a partial copy of the token behind.
    await fs.unlink(tmp).catch(() => {});
    // Only a folder we can't write to or a file that can't be renamed over gets the in-place
    // write. Anything else (a full disk) would truncate the working config and lose the session.
    if (!IN_PLACE_FALLBACK_CODES.has(err?.code)) throw err;
  }
  await fs.writeFile(configPath, json, { mode: 0o600 });
  try {
    await fs.chmod(configPath, 0o600);
  } catch {
    // ignore
  }
}

export async function clearConfig(): Promise<void> {
  const configPath = getConfigPath();
  try {
    await fs.unlink(configPath);
  } catch {
    // ignore
  }
}

export function redactToken(token: string): string {
  if (!token) return "";
  const clean = String(token).trim().replace(/^bearer\s+/i, "");
  if (clean.length <= 12) return `${clean.slice(0, 4)}…`;
  return `${clean.slice(0, 6)}…${clean.slice(-4)}`;
}

