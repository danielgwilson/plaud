#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { Command } from "commander";
import { clearConfig, readConfig, redactToken, type SessionCookies } from "./config.js";
import { withSessionLock } from "./session-lock.js";
import { recoveryExpiry } from "./workspace-session.js";
import { exportRecordings } from "./export.js";
import { downloadRecording } from "./download.js";
import { getMe, renewSavedSession, resolveAuthToken } from "./plaud-api.js";
import { fail, makeError, ok, printJson } from "./output.js";
import { webUrl } from "./web.js";
import { parseSegmentAssignments, parseSpeakerMap, parseSummaryMap, planSpeakerApply, SpeakerApplyInputError } from "./speakers.js";
import {
  captureSessionFromBrowser,
  credentialFromInput,
  importTokenFromHar,
  sanitizeMe,
  saveCredential,
  saveToken,
  shouldKeepSavedCredential,
  validateToken,
} from "./auth.js";
import { credentialExpiry, describeCredential, describeExpiry, isRefreshToken, tokenExpiry, type SavedCredential } from "./token-info.js";
import { describeSshFailure, parseJsonOutput, PushInputError, remoteCommand, runSsh, type SshResult, validatePushTarget } from "./push.js";
import {
  clearStore,
  findDuplicateGroups,
  getStoreStatus,
  parseStoreWhat,
  putRecordingSnapshot,
  resolveStorePaths,
  searchStore,
  StoreClearSafetyError,
  verifyStore,
} from "./store.js";

function getCliVersion(): string {
  try {
    const require = createRequire(import.meta.url);
    const pkg = require("../package.json") as { version?: unknown };
    return typeof pkg?.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

async function requireToken({ json }: { json?: boolean }): Promise<string> {
  const token = await resolveAuthToken();
  if (token) return token;
  const err = makeError(null, { code: "AUTH_MISSING", message: "No auth token. Run `plaud auth login`." });
  if (json) printJson(fail(err));
  else {
    // eslint-disable-next-line no-console
    console.error("No auth token. Use `plaud auth login`, `plaud auth login --with-token`, or export `PLAUD_AUTH_TOKEN`.");
  }
  process.exitCode = 2;
  return "";
}

function pickUserLabel(me: any): string {
  if (!me || typeof me !== "object") return "";
  const candidates = [
    me?.user?.email,
    me?.user?.nickname,
    me?.user?.id,
    me.email,
    me.username,
    me.name,
    me.id,
  ].filter(Boolean);
  return candidates.length ? String(candidates[0]) : "";
}

function splitCsv(value: unknown): string[] {
  return String(value || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function defaultOutDir(): string {
  const date = new Date().toISOString().split("T")[0];
  return path.join(process.cwd(), `plaud-transcripts-${date}`);
}

function defaultZipPath(): string {
  const date = new Date().toISOString().split("T")[0];
  return path.join(process.cwd(), `plaud-transcripts-${date}.zip`);
}

function defaultDownloadDir(): string {
  const date = new Date().toISOString().split("T")[0];
  return path.join(process.cwd(), `plaud-download-${date}`);
}

function formatElapsed(elapsedMs: number): string {
  const seconds = Math.round(elapsedMs / 100) / 10;
  return `${seconds.toFixed(1)}s`;
}

function createStatusRenderer() {
  const startedAt = Date.now();
  const spinnerFrames = ["|", "/", "-", "\\"] as const;
  let frame = 0;
  let lastLineLen = 0;
  let lastMsg = "";
  let currentMsg = "";
  let interval: NodeJS.Timeout | null = null;

  const render = () => {
    const elapsedMs = Date.now() - startedAt;
    const spin = spinnerFrames[frame % spinnerFrames.length];
    frame++;
    const msg = currentMsg || lastMsg || "Working";
    const line = `[plaud] ${spin} ${msg} (${formatElapsed(elapsedMs)})`;
    if (line === lastMsg) return;
    lastMsg = line;
    const pad = lastLineLen > line.length ? " ".repeat(lastLineLen - line.length) : "";
    lastLineLen = line.length;
    process.stderr.write(`\r${line}${pad}`);
  };

  return {
    update({ msg, elapsedMs }: { msg: string; elapsedMs?: number }) {
      currentMsg = msg || currentMsg;
      if (!interval) {
        if (typeof elapsedMs === "number") {
          const line = `[plaud] ${msg} (${formatElapsed(elapsedMs)})`;
          if (line !== lastMsg) {
            lastMsg = line;
            const pad = lastLineLen > line.length ? " ".repeat(lastLineLen - line.length) : "";
            lastLineLen = line.length;
            process.stderr.write(`\r${line}${pad}`);
          }
          return;
        }
        render();
      }
    },
    start(msg: string) {
      currentMsg = msg || currentMsg;
      if (interval) return;
      render();
      interval = setInterval(render, 120);
    },
    done(finalMsg?: string) {
      if (interval) clearInterval(interval);
      interval = null;
      if (finalMsg) process.stderr.write(`\r[plaud] ${finalMsg}\n`);
      else process.stderr.write("\n");
    },
  };
}

const program = new Command();
program.name("plaud").description("Export Plaud recordings and transcripts").version(getCliVersion());

// ---- auth ----
// Names follow gh: login (browser, or --with-token from stdin, or --har), logout, status, token, refresh.
// The old names (show, set, import-har, clear, push) still work, hidden, and point to the new one.

function cleanCliToken(token: string): string {
  return String(token || "")
    .trim()
    .replace(/^bearer\s+/i, "");
}

async function currentCredential(): Promise<{ cred: SavedCredential | null; source: string | null }> {
  if (process.env.PLAUD_AUTH_TOKEN) return { cred: { authToken: cleanCliToken(process.env.PLAUD_AUTH_TOKEN) }, source: "env:PLAUD_AUTH_TOKEN" };
  const cfg = await readConfig();
  if (!cfg?.authToken) return { cred: null, source: null };
  return { cred: { authToken: cfg.authToken, refreshToken: cfg.refreshToken, workspaceId: cfg.workspaceId }, source: "config" };
}

function deprecated(oldName: string, replacement: string): void {
  process.stderr.write(`plaud: \`plaud auth ${oldName}\` is deprecated; use \`${replacement}\`.\n`);
}

function failAuth(json: boolean | undefined, code: string, message: string, exitCode: number, meta?: Record<string, unknown>, retryable = false): void {
  process.exitCode = exitCode;
  if (json) printJson(fail({ ...makeError(null, { code, message }), retryable }, meta));
  else {
    // eslint-disable-next-line no-console
    console.error(message);
  }
}

const COPY_HINT = "plaud auth token --refresh-token | ssh <host> plaud auth login --with-token";

// `auth status`, and the hidden `auth show` (offline: no call to Plaud, no renewal).
async function runAuthStatus(opts: { json?: boolean; offline?: boolean }): Promise<void> {
  const { cred: before, source } = await currentCredential();
  if (!before) {
    if (opts.json) printJson(fail(makeError(null, { code: "AUTH_MISSING", message: "No token set" }), { hasToken: false, source }));
    else {
      // eslint-disable-next-line no-console
      console.log("Not signed in. Run `plaud auth login`.");
    }
    process.exitCode = 2;
    return;
  }
  const token = opts.offline ? cleanCliToken(before.authToken) : await resolveAuthToken();
  // Re-read: resolving may have renewed the 24-hour token.
  const cred = opts.offline || source !== "config" ? before : (await currentCredential()).cred ?? before;
  const renewable = !!cred.refreshToken;
  const expiry = credentialExpiry(cred);
  let accessExpiresAt = renewable ? tokenExpiry(token).expiresAt : expiry.expiresAt;
  let tokenRedacted = redactToken(token);
  const lifetime = describeCredential(cred, expiry);

  if (opts.offline) {
    if (opts.json) printJson(ok({ hasToken: true, source, tokenRedacted, renewable, expiry, accessExpiresAt }));
    else {
      // eslint-disable-next-line no-console
      console.log(`${source}: ${tokenRedacted}, ${lifetime}.`);
    }
    return;
  }

  const validation = await validateToken(token, { renewOn401: true });
  if (source === "config") {
    // A 401 during the check may have renewed the token; report what is saved now.
    const after = (await currentCredential()).cred;
    if (after && after.authToken !== cred.authToken) {
      tokenRedacted = redactToken(after.authToken);
      accessExpiresAt = after.refreshToken ? tokenExpiry(after.authToken).expiresAt : credentialExpiry(after).expiresAt;
    }
  }
  if (opts.json) {
    const browserRecoveryUntil = source === "config" ? recoveryExpiry(await readConfig()) : null;
    printJson(ok({ hasToken: true, source, tokenRedacted, renewable, expiry, accessExpiresAt, validation, browserRecoveryUntil }));
  } else if (validation.ok) {
    const who = pickUserLabel(validation.me);
    // eslint-disable-next-line no-console
    console.log(`Signed in${who ? ` as ${who}` : ""} (${source}). ${renewable ? "Session" : "Token"} ${lifetime}.`);
  } else {
    // eslint-disable-next-line no-console
    console.log(`${source === "config" ? "Saved token" : "Token from PLAUD_AUTH_TOKEN"} rejected: ${validation.reason}. It ${lifetime}. Run \`plaud auth login\`.`);
  }
  if (!validation.ok) process.exitCode = 1;
}

function describeSaved(cred: SavedCredential, via: string, windowClosedEarly = false): string {
  const expiry = credentialExpiry(cred);
  if (cred.refreshToken) return `Saved a renewable session: it ${describeCredential(cred, expiry)}.`;
  if (via === "header-only" && windowClosedEarly) {
    return `Saved a 24-hour token (it ${describeExpiry(expiry)}): the sign-in window closed before the session could be read, so it won't renew. For a session that renews, run \`plaud auth login --force\` and leave the window open until it closes by itself.`;
  }
  if (via === "header-only") {
    return `Saved a 24-hour token (it ${describeExpiry(expiry)}): Plaud didn't hand over a refresh token this time, so it won't renew.`;
  }
  return `Saved token ${redactToken(cred.authToken)}. It ${describeExpiry(expiry)}.`;
}

const authCmd = program.command("auth").description("Sign in to Plaud and manage the saved token");

authCmd
  .command("login")
  .description("Sign in through a browser and save the session (renews daily for about 30 days)")
  .option("--with-token", "Read a token from stdin instead of opening a browser; a refresh token from `auth token --refresh-token` also works")
  .option("--har <path>", "Take the token from a HAR file (last resort: HARs hold sensitive data)")
  .option("--force", "Open the browser even if already signed in", false)
  .option("--no-verify", "With --with-token: save without checking the token with Plaud first")
  .option("--timeout-ms <n>", "Timeout waiting for sign-in (ms)", (v) => Number(v), 180000)
  .option("--url <url>", "Sign-in page to open", "https://web.plaud.ai/")
  .option("--channel <channel>", "Browser channel (chrome or msedge)", "chrome")
  .option("--headless", "Run headless (not recommended for sign-in)", false)
  .option("--json", "Print JSON")
  .action(
    async (opts: {
      withToken?: boolean;
      har?: string;
      force?: boolean;
      verify: boolean;
      timeoutMs: number;
      url: string;
      channel: string;
      headless?: boolean;
      json?: boolean;
    }) => {
      if (opts.withToken && opts.har) return failAuth(opts.json, "VALIDATION", "Use one of --with-token or --har.", 2);

      let cred: SavedCredential;
      let via: string;
      let windowClosedEarly = false;
      let sessionCookies: SessionCookies | undefined;
      if (opts.withToken) {
        if (process.stdin.isTTY && !opts.json) {
          // eslint-disable-next-line no-console
          console.error("Paste the token, then press Ctrl-D.");
        }
        const input = (await readStdin()).trim();
        try {
          cred = await credentialFromInput(input);
        } catch (err: any) {
          if (err?.code === "VALIDATION") return failAuth(opts.json, "VALIDATION", err.message, 2);
          const e = makeError(err);
          if (e.code === "AUTH_INVALID") return failAuth(opts.json, "AUTH_INVALID", `Plaud wouldn't renew with that refresh token (${e.message}). Nothing was saved.`, 1);
          return failAuth(opts.json, e.code, `Couldn't reach Plaud to use that refresh token (${e.message}). Nothing was saved; try again.`, 1, undefined, true);
        }
        via = cred.refreshToken ? "refresh-token" : "token";
        if (!cred.refreshToken && opts.verify) {
          try {
            await getMe({ token: cred.authToken, renewOn401: false });
          } catch (err: any) {
            const e = makeError(err);
            if (e.code === "AUTH_INVALID") return failAuth(opts.json, "AUTH_INVALID", `Plaud rejects that token (${e.message}). Nothing was saved.`, 1);
            return failAuth(opts.json, e.code, `Couldn't check the token with Plaud (${e.message}). Nothing was saved; try again, or pass --no-verify.`, 1, undefined, true);
          }
        }
      } else if (opts.har) {
        try {
          cred = { authToken: await importTokenFromHar(opts.har) };
        } catch (err: any) {
          return failAuth(opts.json, "VALIDATION", err?.message || String(err), 2);
        }
        if (isRefreshToken(cred.authToken)) {
          // The HAR caught a renewal call: turn its refresh token into a session.
          try {
            cred = await credentialFromInput(cred.authToken);
          } catch (err: any) {
            const e = makeError(err);
            if (e.code === "AUTH_INVALID") return failAuth(opts.json, "AUTH_INVALID", `Plaud wouldn't renew with the refresh token in that HAR (${e.message}). Nothing was saved.`, 1);
            return failAuth(opts.json, e.code, `Couldn't reach Plaud to use the refresh token in that HAR (${e.message}). Nothing was saved; try again.`, 1, undefined, true);
          }
        }
        via = "har";
      } else {
        const existing = opts.force ? "" : await resolveAuthToken();
        if (existing && !opts.force) {
          const existingValidation = await validateToken(existing, { renewOn401: true });
          if (existingValidation.ok) {
            const { cred: saved } = await currentCredential();
            const expiry = saved ? credentialExpiry(saved) : tokenExpiry(existing);
            const msg = `Already signed in (${saved ? describeCredential(saved, expiry) : describeExpiry(expiry)}). Use --force to sign in again.`;
            if (opts.json) printJson(ok({ alreadyLoggedIn: true, message: msg, tokenRedacted: redactToken(existing), expiry }));
            else {
              // eslint-disable-next-line no-console
              console.log(msg);
            }
            return;
          }
        }
        const status = opts.json ? null : createStatusRenderer();
        status?.start("Waiting for sign-in");
        try {
          const capture = await captureSessionFromBrowser({
            url: opts.url,
            timeoutMs: Math.max(10_000, Number(opts.timeoutMs || 180000)),
            channel: opts.channel,
            headless: !!opts.headless,
            onStatus: (s) => status?.update(s),
          });
          status?.done("Signed in");
          cred = capture.credential;
          sessionCookies = capture.sessionCookies;
          via = capture.via;
          windowClosedEarly = !!capture.windowClosedEarly;
        } catch (err: any) {
          status?.done();
          return failAuth(opts.json, "LOGIN_FAILED", err?.message || String(err), 1);
        }
      }

      const keep = await shouldKeepSavedCredential(cred);
      if (keep.keep) {
        return failAuth(
          opts.json,
          "EXISTING_TOKEN_LONGER",
          `Kept the saved token: it ${describeExpiry(keep.currentExpiry)}, longer than this one (${describeExpiry(keep.newExpiry)})${keep.checked ? "" : ". Plaud couldn't confirm the saved one still works, so it was kept to be safe; try again later"}. To replace it anyway, run \`plaud auth logout\` first.`,
          2,
          { currentExpiry: keep.currentExpiry, newExpiry: keep.newExpiry, checked: keep.checked },
          !keep.checked,
        );
      }

      // Check a captured token before saving it. --with-token was already checked (or the user said
      // --no-verify); a refresh token was checked by renewing it.
      let validation: Awaited<ReturnType<typeof validateToken>> | null = null;
      if (via !== "token" && via !== "refresh-token") {
        try {
          validation = { ok: true, me: sanitizeMe(await getMe({ token: cred.authToken, renewOn401: false })) };
        } catch (err: any) {
          const e = makeError(err);
          if (e.code === "AUTH_INVALID") return failAuth(opts.json, "AUTH_INVALID", `Plaud rejects the captured token (${e.message}). Nothing was saved.`, 1);
          // Couldn't check (network): the token came straight from a sign-in, so save it and say so.
          validation = { ok: false, reason: e.message };
        }
      }

      let saved: SavedCredential;
      try {
        saved = await saveCredential(cred, sessionCookies);
      } catch (err: any) {
        return failAuth(opts.json, "UNKNOWN", `Couldn't save the token (${err?.message || err}).`, 1);
      }
      const expiry = credentialExpiry(saved);
      if (opts.json) {
        printJson(ok({ saved: true, via, ...(windowClosedEarly ? { windowClosedEarly } : {}), renewable: !!saved.refreshToken, browserRecovery: !!sessionCookies?.length, tokenRedacted: redactToken(saved.authToken), expiry, validation }));
        return;
      }
      // eslint-disable-next-line no-console
      console.error(`${describeSaved(saved, via, windowClosedEarly)}${validation && !validation.ok ? ` Plaud couldn't be reached to check it (${validation.reason}).` : ""}`);
      if (saved.refreshToken) {
        // eslint-disable-next-line no-console
        console.error(`Another machine can use it too: \`${COPY_HINT}\`.`);
      }
    },
  );

authCmd
  .command("logout")
  .description("Remove the saved token from this machine")
  .option("--json", "Print JSON")
  .action(async (opts: { json?: boolean }) => {
    const hadToken = !!(await readConfig())?.authToken;
    await withSessionLock(clearConfig);
    const envNote = process.env.PLAUD_AUTH_TOKEN ? " PLAUD_AUTH_TOKEN is still set in this shell." : "";
    if (opts.json) printJson(ok({ cleared: true, hadToken, envTokenSet: !!process.env.PLAUD_AUTH_TOKEN }));
    else {
      // eslint-disable-next-line no-console
      console.log(`${hadToken ? "Signed out: removed the saved token." : "No saved token."}${envNote}`);
    }
  });

authCmd
  .command("status")
  .description("Show who is signed in, where the token comes from, and when access ends")
  .option("--json", "Print JSON")
  .action(async (opts: { json?: boolean }) => runAuthStatus({ json: opts.json }));

authCmd
  .command("token")
  .description("Print the current token, for piping into another command (renews it first if needed)")
  .option("--refresh-token", `Print the refresh token instead, to sign in another machine: ${COPY_HINT}`)
  .action(async (opts: { refreshToken?: boolean }) => {
    if (opts.refreshToken) {
      const cfg = await readConfig();
      if (!cfg?.refreshToken) {
        return failAuth(
          false,
          "NO_REFRESH_TOKEN",
          cfg?.authToken
            ? "The saved token doesn't renew, so there's no refresh token. Copy it instead: plaud auth token | ssh <host> plaud auth login --with-token"
            : "Not signed in. Run `plaud auth login`.",
          2,
        );
      }
      const refreshExpiry = tokenExpiry(cfg.refreshToken);
      if (refreshExpiry.expired) {
        return failAuth(false, "AUTH_EXPIRED", `The saved session ended ${String(refreshExpiry.expiresAt).slice(0, 10)}. Run \`plaud auth login\`.`, 2);
      }
      process.stdout.write(`${cfg.refreshToken}\n`);
      return;
    }
    const token = await resolveAuthToken();
    if (!token) return failAuth(false, "AUTH_MISSING", "Not signed in. Run `plaud auth login`.", 2);
    // Never hand a pipe a token that has already run out (a renewal that failed leaves the old one).
    const tokenExp = tokenExpiry(token);
    if (tokenExp.expired) {
      return failAuth(false, "AUTH_EXPIRED", `The current token ran out ${String(tokenExp.expiresAt).slice(0, 16).replace("T", " ")} UTC and couldn't be renewed. Run \`plaud auth status\`.`, 2);
    }
    process.stdout.write(`${token}\n`);
  });

authCmd
  .command("refresh")
  .description("Renew the 24-hour token now (normally automatic)")
  .option("--reexchange", "Use this CLI's saved browser sign-in to request a new workspace session")
  .option("--json", "Print JSON")
  .action(async (opts: { json?: boolean; reexchange?: boolean }) => {
    const cfg = await readConfig();
    if (!cfg?.refreshToken) {
      const msg = cfg?.authToken
        ? `Nothing to renew: the saved token is a fixed one (it ${describeExpiry(tokenExpiry(cfg.authToken))}).`
        : "Not signed in. Run `plaud auth login`.";
      return failAuth(opts.json, cfg?.authToken ? "NO_REFRESH_TOKEN" : "AUTH_MISSING", msg, 2);
    }
    try {
      const next = await renewSavedSession({ expected: cfg.authToken, reexchange: opts.reexchange });
      const cred: SavedCredential = { authToken: next.authToken, refreshToken: next.refreshToken, workspaceId: next.workspaceId };
      const expiry = credentialExpiry(cred);
      const accessExpiresAt = tokenExpiry(next.authToken).expiresAt;
      if (next.saved === "failed") {
        return failAuth(opts.json, "UNKNOWN", `Plaud renewed the session, but the config couldn't be saved (${next.saveError}).`, 1, { saved: next.saved });
      }
      if (next.saved === "superseded") {
        return failAuth(opts.json, "CONFLICT", "The saved sign-in changed while renewing (a login or logout ran at the same time); nothing was written. Run `plaud auth status`.", 2, { saved: next.saved }, true);
      }
      const previous = tokenExpiry(cfg.authToken ?? "").expiresAt;
      const advanced = !!previous && !!accessExpiresAt && Date.parse(accessExpiresAt) > Date.parse(previous);
      if (opts.json) printJson(ok({ renewed: advanced, advanced, exchanged: !!next.exchanged, saved: next.saved, tokenRedacted: redactToken(next.authToken), accessExpiresAt, expiry }));
      else {
        const lasts = `lasts until ${String(accessExpiresAt).slice(0, 16).replace("T", " ")} UTC`;
        // eslint-disable-next-line no-console
        console.error(
          next.saved === "unchanged"
            ? `Nothing to renew yet: the current token still ${lasts} (Plaud hands back the same one until then). The session ${describeCredential(cred, expiry)}.`
            : `Renewed: the current token ${lasts}, and the session ${describeCredential(cred, expiry)}.`,
        );
      }
    } catch (err: any) {
      const e = makeError(err);
      if (e.code === "AUTH_INVALID") {
        return failAuth(opts.json, "AUTH_INVALID", `${e.message}. Run \`plaud auth login --force\`.`, 1);
      }
      return failAuth(opts.json, e.code, `Couldn't renew the session (${e.message}). Try again.`, 1, undefined, true);
    }
  });

// ---- old names, kept working (hidden) ----

authCmd.addCommand(
  new Command("show")
    .description("Deprecated: use `plaud auth status`")
    .option("--json", "Print JSON")
    .action(async (opts: { json?: boolean }) => {
      deprecated("show", "plaud auth status");
      await runAuthStatus({ json: opts.json, offline: true });
    }),
  { hidden: true },
);

authCmd.addCommand(
  new Command("set")
    .description("Deprecated: use `plaud auth login --with-token`")
    .option("--stdin", "Read token from stdin")
    .option("--json", "Print JSON")
    .action(async (opts: { stdin?: boolean; json?: boolean }) => {
      deprecated("set", "plaud auth login --with-token");
      if (!opts.stdin) return failAuth(opts.json, "VALIDATION", "Provide the token via stdin: `plaud auth login --with-token` (then paste the token and press Ctrl-D).", 2);
      if (process.stdin.isTTY && !opts.json) {
        // eslint-disable-next-line no-console
        console.error("Paste the token, then press Ctrl-D.");
      }
      // Unlike `login --with-token`, `set` saves without the longer-token check (as it always has);
      // `auth push --force` relies on that.
      let cred: SavedCredential;
      try {
        cred = await credentialFromInput((await readStdin()).trim());
      } catch (err: any) {
        if (err?.code === "VALIDATION") return failAuth(opts.json, "VALIDATION", err.message, 2);
        const e = makeError(err);
        return failAuth(opts.json, e.code, `Couldn't use that refresh token (${e.message}). Nothing was saved.`, 1, undefined, e.code !== "AUTH_INVALID");
      }
      const saved = await saveCredential(cred);
      const expiry = credentialExpiry(saved);
      if (opts.json) printJson(ok({ saved: true, renewable: !!saved.refreshToken, tokenRedacted: redactToken(saved.authToken), expiry }));
      else {
        // eslint-disable-next-line no-console
        console.error(describeSaved(saved, "token"));
      }
    }),
  { hidden: true },
);

authCmd.addCommand(
  new Command("import-har")
    .description("Deprecated: use `plaud auth login --har <path>`")
    .argument("<path>", "Path to HAR file (may include Authorization headers)")
    .option("--json", "Print JSON")
    .action(async (harPath: string, opts: { json?: boolean }) => {
      deprecated("import-har", "plaud auth login --har <path>");
      try {
        const found = await importTokenFromHar(harPath);
        // A refresh token is renewed into a session rather than saved as the access token.
        const token = isRefreshToken(found) ? (await saveCredential(await credentialFromInput(found))).authToken : await saveToken(found);
        if (opts.json) printJson(ok({ imported: true, tokenRedacted: redactToken(token) }));
        else {
          // eslint-disable-next-line no-console
          console.error(`Imported token: ${redactToken(token)}`);
        }
      } catch (err: any) {
        const msg = err?.message || String(err);
        const likelyUserIssue = msg.includes("No bearer token") || msg.includes("Invalid HAR") || msg.includes("missing log.entries");
        process.exitCode = likelyUserIssue ? 2 : 1;
        if (opts.json) {
          printJson(fail(makeError(err)));
          return;
        }
        throw err;
      }
    }),
  { hidden: true },
);

authCmd.addCommand(
  new Command("clear")
    .description("Deprecated: use `plaud auth logout`")
    .option("--json", "Print JSON")
    .action(async (opts: { json?: boolean }) => {
      deprecated("clear", "plaud auth logout");
      await withSessionLock(clearConfig);
      if (opts.json) printJson(ok({ cleared: true }));
      else {
        // eslint-disable-next-line no-console
        console.log("Cleared stored token.");
      }
    }),
  { hidden: true },
);

authCmd.addCommand(
  new Command("push")
    .description(`Deprecated: use \`${COPY_HINT}\``)
    .argument("<host>", "ssh host alias or user@host")
    .option("--remote-bin <path>", "plaud on the remote; a path puts its folder (and nvm's node) on PATH", "plaud")
    .option("--force", "Replace a remote token that expires later than this one", false)
    .option("--no-verify", "Skip running `plaud doctor` on the remote afterwards")
    .option("--json", "Print JSON")
    .action(async (host: string, opts: { remoteBin: string; force?: boolean; verify: boolean; json?: boolean }) => {
      deprecated("push", COPY_HINT);
      const failWith = (code: string, message: string, exitCode: number, meta?: Record<string, unknown>, retryable = false) =>
        failAuth(opts.json, code, message, exitCode, meta, retryable);
      const sshMeta = (r: SshResult) => ({ sshExitCode: r.code, timedOut: r.timedOut, stderr: r.stderr.split("\n").filter(Boolean).pop() || null });

      try {
        validatePushTarget(host, opts.remoteBin);
      } catch (err: any) {
        if (err instanceof PushInputError) return failWith("VALIDATION", err.message, 2);
        throw err;
      }
      const meta = { host, remoteBin: opts.remoteBin };

      const token = await resolveAuthToken();
      if (!token) return failWith("AUTH_MISSING", "No local token to push. Run `plaud auth login` first.", 2);
      const { cred } = await currentCredential();
      const local: SavedCredential = cred ?? { authToken: token };
      // push predates renewable sessions, and an older remote would save a refresh token as a
      // plain token and lose its working one. It only copies fixed tokens.
      if (local.refreshToken) {
        return failWith("VALIDATION", `push only copies fixed tokens. For this renewable session run: ${COPY_HINT.replace("<host>", host)}`, 2);
      }
      const expiry = credentialExpiry(local);
      if (expiry.expired) {
        return failWith("AUTH_EXPIRED", `Local token ${describeExpiry(expiry)}. Run \`plaud auth login --force\` first.`, 2, { expiry });
      }
      // Don't replace a working remote token with one the API rejects. A network error or 5xx
      // says nothing about the token, so it stops the push without sending anyone to log in.
      try {
        await getMe({ token });
      } catch (err: any) {
        const e = makeError(err);
        if (e.code === "AUTH_INVALID") {
          return failWith("AUTH_INVALID", `Plaud rejects the local token (${e.message}). Run \`plaud auth login --force\` first.`, 1, { expiry });
        }
        return failWith(e.code, `Couldn't check the local token with Plaud (${e.message}). Nothing was pushed; try again.`, 1, { expiry }, true);
      }

      // What does the remote have now? Refuse to swap a longer-lived token for this one.
      const before = await runSsh({ host, command: remoteCommand(opts.remoteBin, "auth show --json") });
      const beforeJson = parseJsonOutput(before.stdout);
      if (!beforeJson) {
        return failWith(before.timedOut ? "REMOTE_TIMEOUT" : "REMOTE_FAILED", `${describeSshFailure(before, opts.remoteBin)}. Nothing was pushed.`, 1, {
          ...meta,
          ...sshMeta(before),
        }, before.timedOut || before.code === 255);
      }
      const remoteBefore = {
        hasToken: !!beforeJson?.data?.hasToken,
        source: (beforeJson?.data?.source as string) ?? null,
        expiresAt: (beforeJson?.data?.expiry?.expiresAt as string) ?? null,
      };
      if (remoteBefore.expiresAt && expiry.expiresAt && Date.parse(remoteBefore.expiresAt) > Date.parse(expiry.expiresAt) && !opts.force) {
        return failWith(
          "REMOTE_NEWER",
          `${host} has a token that lasts longer (until ${remoteBefore.expiresAt.slice(0, 10)}) than this one (${expiry.expiresAt.slice(0, 10)}). Nothing was pushed. Pass --force to replace it anyway.`,
          2,
          { ...meta, expiry, remoteBefore },
        );
      }

      const setResult = await runSsh({ host, command: remoteCommand(opts.remoteBin, "auth set --stdin --json"), input: `${token}\n` });
      const setJson = parseJsonOutput(setResult.stdout);
      if (setResult.code !== 0 || !setJson?.ok) {
        if (setResult.timedOut) {
          return failWith("REMOTE_TIMEOUT", `ssh timed out while saving; whether ${host} has the new token is unknown. Run \`plaud auth push\` again.`, 1, {
            ...meta,
            ...sshMeta(setResult),
          }, true);
        }
        const message = setJson?.error?.message
          ? `${host} refused the token: ${setJson.error.message}`
          : describeSshFailure(setResult, opts.remoteBin);
        return failWith("REMOTE_FAILED", message, 1, { ...meta, ...sshMeta(setResult) });
      }
      let remoteDoctor: { ok: boolean; checks: unknown[]; expiresAt: string | null; sameToken: boolean | null } | null = null;
      if (opts.verify) {
        const doctorResult = await runSsh({ host, command: remoteCommand(opts.remoteBin, "doctor --json") });
        const doctorJson = parseJsonOutput(doctorResult.stdout);
        const checks = doctorJson?.data?.checks ?? doctorJson?.meta?.checks ?? [];
        // Older remote versions don't report expiry; then we can't tell which token doctor used.
        const remoteExpiresAt = (doctorJson?.data?.expiry?.expiresAt ?? doctorJson?.meta?.expiry?.expiresAt ?? null) as string | null;
        remoteDoctor = {
          ok: !!doctorJson?.ok,
          checks: Array.isArray(checks) ? checks : [],
          expiresAt: remoteExpiresAt,
          sameToken: remoteExpiresAt && expiry.expiresAt ? remoteExpiresAt === expiry.expiresAt : null,
        };
        if (!doctorJson) {
          return failWith("REMOTE_CHECK_FAILED", `Token saved on ${host}, but running \`plaud doctor\` there failed: ${describeSshFailure(doctorResult, opts.remoteBin)}.`, 1, {
            ...meta,
            ...sshMeta(doctorResult),
          }, doctorResult.timedOut || doctorResult.code === 255);
        }
        if (remoteDoctor.sameToken === false) {
          return failWith(
            "REMOTE_CHECK_FAILED",
            `Token saved on ${host}, but plaud there still uses another token (expires ${String(remoteExpiresAt).slice(0, 10)}). Is PLAUD_AUTH_TOKEN set there?`,
            1,
            { ...meta, remoteDoctor },
          );
        }
        if (!remoteDoctor.ok) {
          return failWith("REMOTE_CHECK_FAILED", `Token saved on ${host}, but \`plaud doctor\` there failed.`, 1, { ...meta, remoteDoctor });
        }
      }

      const data = { ...meta, pushed: true, tokenRedacted: redactToken(token), expiry, remoteBefore, remoteDoctor };
      if (opts.json) printJson(ok(data));
      else {
        const confirm = !remoteDoctor
          ? ""
          : remoteDoctor.sameToken
            ? ", and plaud doctor there passes with it"
            : ", and plaud doctor there passes (its version can't confirm which token it used)";
        // eslint-disable-next-line no-console
        console.error(`Pushed token ${redactToken(token)} to ${host}${confirm}. It ${describeExpiry(expiry)}.`);
      }
    }),
  { hidden: true },
);

const filesCmd = program.command("files").alias("recordings").description("Manage Plaud files");

function normalizeMatchMode(value: unknown): "original" | "speaker" | "both" {
  const v = String(value || "").toLowerCase();
  if (v === "original" || v === "original_speaker") return "original";
  if (v === "speaker" || v === "display") return "speaker";
  return "both";
}

function parseStoreDate(value: string | undefined): Date | null {
  if (!value) return null;
  const v = String(value).trim();
  if (!v) return null;
  const d = new Date(v.length === 10 ? `${v}T00:00:00` : v);
  return Number.isNaN(d.getTime()) ? null : d;
}

function printValidation(message: string): void {
  process.exitCode = 2;
  printJson(fail(makeError(null, { code: "VALIDATION", message })));
}

function validateStoreDateFlag(value: string | undefined, flag: string): boolean {
  if (!value) return true;
  if (parseStoreDate(value)) return true;
  printValidation(`Invalid ${flag} date. Use YYYY-MM-DD or ISO-8601.`);
  return false;
}

const DUPE_MODES = new Set(["snapshot", "metadata", "details", "transcript", "text", "transcript-text", "summary", "content"]);

function fileTimeMs(file: any): number | null {
  const created = Number(file?.start_time);
  if (Number.isFinite(created)) return created;
  const edited = Number(file?.edit_time);
  if (Number.isFinite(edited)) return edited;
  return null;
}

function fileMatchesStoreWindow(file: any, since: Date | null, until: Date | null): boolean {
  const ms = fileTimeMs(file);
  if (!ms) return true;
  if (since && ms < since.getTime()) return false;
  if (until && ms > until.getTime()) return false;
  return true;
}

filesCmd
  .command("sync")
  .description("Sync file details into the local content-addressed store")
  .option("--store <dir>", "Local store directory (default: OS data dir or PLAUD_STORE_DIR)")
  .option("--include-trash", "Include trashed files", false)
  .option("--max <n>", "Max files to scan (default: all)", (v) => Number(v))
  .option("--since <iso>", "Only sync files on/after this date (ISO string or YYYY-MM-DD)")
  .option("--until <iso>", "Only sync files on/before this date (ISO string or YYYY-MM-DD)")
  .option("--what <list>", "Comma-separated: json,transcript,summary", "json,transcript,summary")
  .option("--batch-size <n>", "IDs per details request (auto-fallback to 1 on failure)", (v) => Number(v), 10)
  .option("--delay-ms <n>", "Delay between batches (ms)", (v) => Number(v), 250)
  .option("--json", "Print JSON")
  .action(async (opts: any) => {
    const token = await resolveAuthToken();
    if (!token) {
      printJson(fail(makeError(null, { code: "AUTH_MISSING", message: "No auth token. Run `plaud auth login`." })));
      process.exitCode = 2;
      return;
    }

    const sinceDate = parseStoreDate(opts.since);
    const untilDate = parseStoreDate(opts.until);
    if ((opts.since && !sinceDate) || (opts.until && !untilDate)) {
      printValidation("Invalid date. Use YYYY-MM-DD or ISO-8601 for --since/--until.");
      return;
    }

    try {
      const { getRecordingDetailsBatch, listRecordings } = await import("./plaud-api.js");
      const storePaths = resolveStorePaths(opts.store || null);
      const what = parseStoreWhat(opts.what);
      const max = Number.isFinite(opts.max) ? Number(opts.max) : Infinity;
      const batchSize = Math.max(1, Number(opts.batchSize || 10));
      const delayMs = Math.max(0, Number(opts.delayMs || 0));
      const recordings = await listRecordings({ token, includeTrash: !!opts.includeTrash, max });
      const filtered = recordings.filter((file) => fileMatchesStoreWindow(file, sinceDate, untilDate));
      const failed: Array<{ id: string; error: string }> = [];
      let changed = 0;
      let unchanged = 0;
      let currentChanged = 0;
      let blobWrites = 0;

      const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

      for (let i = 0; i < filtered.length; i += batchSize) {
        const batch = filtered.slice(i, i + batchSize);
        const ids = batch.map((file) => String(file?.id || "")).filter(Boolean);
        let detailsList: any[] = [];
        try {
          detailsList = await getRecordingDetailsBatch({ token, ids });
        } catch {
          detailsList = [];
          for (const id of ids) {
            try {
              const single = await getRecordingDetailsBatch({ token, ids: [id] });
              detailsList.push(...single);
            } catch (err: any) {
              failed.push({ id, error: err?.message || "details request failed" });
            }
          }
        }

        const detailsById = new Map(detailsList.map((details) => [String(details?.id || ""), details]));
        for (const file of batch) {
          const id = String(file?.id || "");
          if (!id) continue;
          const details = detailsById.get(id);
          if (!details) {
            failed.push({ id, error: "details unavailable" });
            continue;
          }
          const result = await putRecordingSnapshot({ paths: storePaths, file, details, what });
          if (result.changed) changed += 1;
          else unchanged += 1;
          if (result.currentChanged) currentChanged += 1;
          blobWrites += result.blobWrites;
        }

        // eslint-disable-next-line no-console
        console.error(`[plaud] synced ${Math.min(i + batch.length, filtered.length)}/${filtered.length}`);
        if (delayMs > 0 && i + batchSize < filtered.length) await sleep(delayMs);
      }

      const status = await getStoreStatus(storePaths);
      printJson(
        ok(
          {
            storeDir: storePaths.root,
            scanned: recordings.length,
            selected: filtered.length,
            changed,
            unchanged,
            currentChanged,
            blobWrites,
            failed,
            status,
          },
          { includeTrash: !!opts.includeTrash, what },
        ),
      );
    } catch (err: any) {
      process.exitCode = 1;
      printJson(fail(makeError(err)));
    }
  });

filesCmd
  .command("search")
  .description("Search the local store without calling Plaud (candidate retrieval, not exhaustive proof)")
  .argument("[query]", "Search query")
  .option("--store <dir>", "Local store directory (default: OS data dir or PLAUD_STORE_DIR)")
  .option("--limit <n>", "Max results", (v) => Number(v), 20)
  .option("--from <iso>", "Only include files on/after this date (YYYY-MM-DD or ISO-8601)")
  .option("--to <iso>", "Only include files on/before this date (YYYY-MM-DD or ISO-8601)")
  .option("--all", "List newest local records when no query is provided", false)
  .option("--all-snapshots", "Search historical snapshots, not only current snapshots", false)
  .option("--snippets", "Include snippets from local transcript/summary content", false)
  .option("--ids-only", "Return a compact id/name list without scores, snippets, or hashes", false)
  .option("--json", "Print JSON")
  .addHelpText(
    "after",
    `
Coverage:
  Search results are candidates, not proof that every relevant recording was found.
  Speaker/name matches depend on detected labels and searchable text; unlabeled
  Speaker 1/Speaker 2 segments can hide relevant recordings. Exact project
  names can miss allusions, nicknames, and older names. If riskFactors.truncated
  is true, increase --limit. Read data.coverage and meta.coverageWarnings before
  claiming completeness. Generic speaker terms, short aliases, and broad
  multi-term fuzzy searches are high-risk and will be flagged in coverage warnings.
`,
  )
  .action(async (query: string | undefined, opts: any) => {
    if (!opts.all && !String(query || "").trim()) {
      printValidation("Provide a query or pass --all to list local records.");
      return;
    }
    if (!validateStoreDateFlag(opts.from, "--from") || !validateStoreDateFlag(opts.to, "--to")) return;

    try {
      const storePaths = resolveStorePaths(opts.store || null);
      const result = await searchStore({
        paths: storePaths,
        query,
        limit: Math.max(0, Number(opts.limit || 20)),
        from: opts.from,
        to: opts.to,
        includeAllSnapshots: !!opts.allSnapshots,
        listAll: !!opts.all,
        includeSnippets: !!opts.snippets,
      });
      const data = opts.idsOnly
        ? {
            ...result,
            items: result.items.map((item) => ({
              id: item.id,
              snapshotHash: item.snapshotHash,
              name: item.name,
              createdAt: item.createdAt,
              modifiedAt: item.modifiedAt,
              url: webUrl(item.id),
            })),
          }
        : { ...result, items: result.items.map((item) => ({ ...item, url: webUrl(item.id) })) };
      printJson(
        ok(data, {
          localOnly: true,
          snippets: !!opts.snippets,
          coverageWarnings: result.coverage.warnings,
        }),
      );
    } catch (err: any) {
      process.exitCode = 1;
      printJson(fail(makeError(err)));
    }
  });

filesCmd
  .command("dupes")
  .description("Find duplicate groups in the local store")
  .option("--store <dir>", "Local store directory (default: OS data dir or PLAUD_STORE_DIR)")
  .option("--by <field>", "snapshot|metadata|details|transcript|text|summary|content", "content")
  .option("--all-snapshots", "Include historical snapshots, not only current snapshots", false)
  .option("--json", "Print JSON")
  .action(async (opts: any) => {
    const by = String(opts.by || "content");
    if (!DUPE_MODES.has(by)) {
      printValidation(`Invalid --by value "${by}". Use snapshot, metadata, details, transcript, text, summary, or content.`);
      return;
    }
    try {
      const storePaths = resolveStorePaths(opts.store || null);
      const result = await findDuplicateGroups({
        paths: storePaths,
        by,
        includeAllSnapshots: !!opts.allSnapshots,
      });
      printJson(ok(result, { localOnly: true }));
    } catch (err: any) {
      process.exitCode = 1;
      printJson(fail(makeError(err)));
    }
  });

filesCmd
  .command("list")
  .description("List files (most recent first by default)")
  .option("--include-trash", "Include trashed recordings", false)
  .option("--limit <n>", "Max items to return (default: 25)", (v) => Number(v), 25)
  .option("--max <n>", "Deprecated alias for --limit", (v) => Number(v))
  .option("--skip <n>", "Skip N items (API-ordered, not filter-ordered)", (v) => Number(v), 0)
  .option("--all", "Fetch all items (ignores --limit)", false)
  .option("--sort <field>", "Sort field: created|modified (default: created)", "created")
  .option("--order <dir>", "Sort order: desc|asc (default: desc)", "desc")
  .option("--from <iso>", "Only include files on/after this date (YYYY-MM-DD or ISO-8601)")
  .option("--to <iso>", "Only include files on/before this date (YYYY-MM-DD or ISO-8601)")
  .option("--last <duration>", "Shorthand for a recent window like 7d, 30d, 24h (sets --from)")
  .option("--raw", "Include raw API items in JSON output", false)
  .option("--json", "Print JSON")
  .action(
    async (opts: {
      includeTrash?: boolean;
      limit: number;
      max?: number;
      skip: number;
      all?: boolean;
      sort: string;
      order: string;
      from?: string;
      to?: string;
      last?: string;
      raw?: boolean;
      json?: boolean;
    }) => {
    const { listRecordingsPage } = await import("./plaud-api.js");
    const token = await resolveAuthToken();
    if (!token) {
      if (opts.json) {
        printJson(fail(makeError(null, { code: "AUTH_MISSING", message: "No auth token. Run `plaud auth login`." })));
      } else {
        // eslint-disable-next-line no-console
        console.error("No auth token. Use `plaud auth login`, `plaud auth login --with-token`, or export `PLAUD_AUTH_TOKEN`.");
      }
      process.exitCode = 2;
      return;
    }

    try {
      const sortBy = String(opts.sort || "created").toLowerCase() === "modified" ? "edit_time" : "start_time";
      const isDesc = String(opts.order || "desc").toLowerCase() !== "asc";

      function parseDate(value: string | undefined): Date | null {
        if (!value) return null;
        const v = String(value).trim();
        if (!v) return null;
        // Allow YYYY-MM-DD as a shorthand.
        const d = new Date(v.length === 10 ? `${v}T00:00:00` : v);
        if (Number.isNaN(d.getTime())) return null;
        return d;
      }

      function parseDuration(value: string | undefined): number | null {
        if (!value) return null;
        const v = String(value).trim().toLowerCase();
        const m = v.match(/^(\d+)\s*([smhdw])$/);
        if (!m) return null;
        const n = Number(m[1]);
        const unit = m[2];
        const mult =
          unit === "s"
            ? 1000
            : unit === "m"
              ? 60_000
              : unit === "h"
                ? 3_600_000
                : unit === "d"
                  ? 86_400_000
                  : 7 * 86_400_000;
        return n * mult;
      }

      const lastMs = parseDuration(opts.last);
      const now = Date.now();
      const fromDate = parseDate(opts.from) || (lastMs ? new Date(now - lastMs) : null);
      const toDate = parseDate(opts.to);
      if ((opts.from && !fromDate) || (opts.to && !toDate) || (opts.last && !lastMs)) {
        process.exitCode = 2;
        printJson(
          fail(
            makeError(null, {
              code: "VALIDATION",
              message:
                "Invalid date/duration. Use YYYY-MM-DD or ISO-8601 for --from/--to, and e.g. 7d/24h for --last.",
            }),
          ),
        );
        return;
      }

      const limit = opts.all ? Infinity : Math.max(0, Number.isFinite(opts.max as any) ? Number(opts.max) : Number(opts.limit));
      const skip = Math.max(0, Number(opts.skip || 0));

      const pageFetch = Math.max(50, Math.min(200, Number.isFinite(limit) ? Math.max(50, Math.ceil(limit * 3)) : 200));

      const rawItems: any[] = [];
      const items: Array<{
        id: string;
        name: string;
        durationMs: number | null;
        createdAtMs: number | null;
        createdAt: string | null;
        modifiedAtMs: number | null;
        modifiedAt: string | null;
        url: string;
      }> = [];

      function getNum(v: any): number | null {
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
      }

      function getDurationMs(file: any): number | null {
        return (
          getNum(file?.duration) ??
          getNum(file?.duration_ms) ??
          getNum(file?.audio_duration) ??
          getNum(file?.audio_duration_ms) ??
          null
        );
      }

      function getCreatedMs(file: any): number | null {
        return getNum(file?.start_time) ?? null;
      }

      function getModifiedMs(file: any): number | null {
        return getNum(file?.edit_time) ?? null;
      }

      function matchesWindow(file: any): boolean {
        const createdMs = getCreatedMs(file);
        const modifiedMs = getModifiedMs(file);
        const sortMs = sortBy === "edit_time" ? modifiedMs : createdMs;
        const ms = sortMs ?? createdMs ?? modifiedMs;
        if (!ms) return true;
        if (fromDate && ms < fromDate.getTime()) return false;
        if (toDate && ms > toDate.getTime()) return false;
        return true;
      }

      function msToIso(ms: number | null): string | null {
        if (!ms) return null;
        const d = new Date(ms);
        if (Number.isNaN(d.getTime())) return null;
        return d.toISOString();
      }

      let rawSkip = skip;
      let scanned = 0;
      let returned = 0;
      let hasMore = false;

      // If filters are provided, we may need to scan multiple API pages to fill a single logical page.
      // Note: pagination is still based on API ordering (skip/limit), and `nextSkip` is safe to use for continuation.
      while (returned < (Number.isFinite(limit) ? limit + 1 : Infinity)) {
        const batch = await listRecordingsPage({
          token,
          includeTrash: !!opts.includeTrash,
          sortBy,
          isDesc,
          skip: rawSkip,
          limit: pageFetch,
        });
        if (!batch.length) break;

        for (const file of batch) {
          rawSkip += 1;
          scanned += 1;

          if (!matchesWindow(file)) continue;
          if (opts.raw) rawItems.push(file);

          const createdAtMs = getCreatedMs(file);
          const modifiedAtMs = getModifiedMs(file);
          const id = String(file?.id || "");
          const name = String(file?.filename || file?.name || "");
          if (!id) continue;

          items.push({
            id,
            name,
            durationMs: getDurationMs(file),
            createdAtMs,
            createdAt: msToIso(createdAtMs),
            modifiedAtMs,
            modifiedAt: msToIso(modifiedAtMs),
            url: webUrl(id),
          });
          returned += 1;

          if (Number.isFinite(limit) && returned >= limit + 1) break;
        }

        if (Number.isFinite(limit) && returned >= limit + 1) break;
        if (batch.length < pageFetch) break;

        // Best-effort early-exit: if we're sorted desc by the same field used for the window, and the last item is older than fromDate,
        // there will be no more matches.
        if (fromDate && isDesc && batch.length) {
          const last = batch[batch.length - 1];
          const lastMs = sortBy === "edit_time" ? getModifiedMs(last) : getCreatedMs(last);
          if (lastMs && lastMs < fromDate.getTime()) break;
        }
      }

      if (Number.isFinite(limit) && items.length > limit) {
        hasMore = true;
        items.length = limit;
      }

      if (opts.json) {
        const data: any = {
          count: items.length,
          items,
          page: {
            limit: Number.isFinite(limit) ? limit : null,
            skip,
            nextSkip: rawSkip,
            hasMore,
            scanned,
          },
          sort: { field: sortBy === "edit_time" ? "modified" : "created", order: isDesc ? "desc" : "asc" },
          filter: { from: fromDate ? fromDate.toISOString() : null, to: toDate ? toDate.toISOString() : null },
        };
        if (opts.raw) data.recordings = rawItems;
        printJson(ok(data, { includeTrash: !!opts.includeTrash }));
        return;
      }

      function formatDuration(ms: number | null): string {
        if (!ms || ms < 0) return "-";
        const totalSeconds = Math.floor(ms / 1000);
        const hours = Math.floor(totalSeconds / 3600);
        const minutes = Math.floor((totalSeconds % 3600) / 60);
        const seconds = totalSeconds % 60;
        if (hours > 0) return `${hours}h ${minutes}m`;
        if (minutes > 0) return `${minutes}m ${seconds}s`;
        return `${seconds}s`;
      }

      function formatDateTime(ms: number | null): string {
        if (!ms) return "-";
        const d = new Date(ms);
        if (Number.isNaN(d.getTime())) return "-";
        const yyyy = d.getFullYear();
        const mm = String(d.getMonth() + 1).padStart(2, "0");
        const dd = String(d.getDate()).padStart(2, "0");
        const hh = String(d.getHours()).padStart(2, "0");
        const min = String(d.getMinutes()).padStart(2, "0");
        return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
      }

      const createdWidth = 16;
      const durWidth = 10;
      const idWidth = 8;

      // eslint-disable-next-line no-console
      console.log(`${"Created".padEnd(createdWidth)} ${"Duration".padEnd(durWidth)} ${"ID".padEnd(idWidth)} Name`);
      // eslint-disable-next-line no-console
      console.log(`${"-".repeat(createdWidth)} ${"-".repeat(durWidth)} ${"-".repeat(idWidth)} ${"-".repeat(20)}`);
      for (const it of items) {
        const idShort = it.id.slice(0, idWidth);
        // eslint-disable-next-line no-console
        console.log(`${formatDateTime(it.createdAtMs).padEnd(createdWidth)} ${formatDuration(it.durationMs).padEnd(durWidth)} ${idShort.padEnd(idWidth)} ${it.name}`);
      }
      if (hasMore) {
        // eslint-disable-next-line no-console
        console.log(`\nMore available. Next page: plaud files list --skip ${rawSkip} --limit ${Number.isFinite(limit) ? limit : 25}`);
      }
    } catch (err: any) {
      process.exitCode = 1;
      if (opts.json) {
        printJson(fail(makeError(err)));
        return;
      }
      throw err;
    }
  },
  );

const recordingSpeakersCmd = filesCmd.command("speakers").description("Manage speakers within a single file");

function extractTransResult(details: any): any[] {
  const t = details?.trans_result;
  return Array.isArray(t) ? t : [];
}

function summarizeSpeakerMappings(transResult: any[]): Array<{ originalSpeaker: string; speaker: string; count: number }> {
  const counts = new Map<string, number>();
  for (const seg of transResult) {
    if (!seg || typeof seg !== "object") continue;
    const speaker = typeof (seg as any).speaker === "string" ? String((seg as any).speaker) : "";
    const original =
      typeof (seg as any).original_speaker === "string"
        ? String((seg as any).original_speaker)
        : speaker;
    const key = `${original}\u0000${speaker}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const out = [...counts.entries()].map(([k, count]) => {
    const [originalSpeaker, speaker] = k.split("\u0000");
    return { originalSpeaker, speaker, count };
  });
  out.sort((a, b) => a.originalSpeaker.localeCompare(b.originalSpeaker) || a.speaker.localeCompare(b.speaker));
  return out;
}

recordingSpeakersCmd
  .command("list")
  .description("List speaker labels used in a recording transcript")
  .argument("<id>", "Recording id")
  .option("--json", "Print JSON")
  .action(async (id: string, opts: { json?: boolean }) => {
    const token = await requireToken({ json: !!opts.json });
    if (!token) return;
    const { getRecordingDetailsBatch } = await import("./plaud-api.js");
    try {
      const list = await getRecordingDetailsBatch({ token, ids: [id] });
      const details = Array.isArray(list) ? list.find((d: any) => String(d?.id || "") === String(id)) : null;
      if (!details) {
        process.exitCode = 1;
        if (opts.json) {
          printJson(fail(makeError(null, { code: "NOT_FOUND", message: "Recording not found (or details unavailable)." })));
          return;
        }
        // eslint-disable-next-line no-console
        console.error("Recording not found (or details unavailable).");
        return;
      }

      const transResult = extractTransResult(details);
      const mappings = summarizeSpeakerMappings(transResult);
      if (opts.json) {
        printJson(ok({ id, totalSegments: transResult.length, mappings }));
        return;
      }
      // eslint-disable-next-line no-console
      for (const m of mappings) console.log(`${m.originalSpeaker}\t${m.speaker}\t${m.count}`);
    } catch (err: any) {
      process.exitCode = 1;
      if (opts.json) {
        printJson(fail(makeError(err)));
        return;
      }
      throw err;
    }
  });

recordingSpeakersCmd
  .command("rename")
  .description("Rename a speaker label within a single recording transcript (edits trans_result)")
  .argument("<id>", "Recording id")
  .requiredOption("--from <label>", "Match label (e.g. \"Speaker 2\")")
  .requiredOption("--to <label>", "New display label (e.g. \"Person A\")")
  .option("--match <mode>", "original | speaker | both (default: original)", "original")
  .option("--dry-run", "Show how many segments would change without saving", false)
  .option("--json", "Print JSON")
  .action(async (id: string, opts: any) => {
    const token = await requireToken({ json: true });
    if (!token) return;
    const { getRecordingDetailsBatch, patchFile } = await import("./plaud-api.js");
    try {
      const list = await getRecordingDetailsBatch({ token, ids: [id] });
      const details = Array.isArray(list) ? list.find((d: any) => String(d?.id || "") === String(id)) : null;
      if (!details) {
        process.exitCode = 1;
        printJson(fail(makeError(null, { code: "NOT_FOUND", message: "Recording not found (or details unavailable)." })));
        return;
      }

      const from = String(opts.from);
      const to = String(opts.to);
      const match = normalizeMatchMode(opts.match);

      const transResult = extractTransResult(details);
      if (transResult.length === 0) {
        process.exitCode = 2;
        printJson(fail(makeError(null, { code: "VALIDATION", message: "Recording has no trans_result to edit." })));
        return;
      }

      let changed = 0;
      const updated = transResult.map((seg: any) => {
        if (!seg || typeof seg !== "object") return seg;
        const speaker = typeof seg.speaker === "string" ? seg.speaker : "";
        const original = typeof seg.original_speaker === "string" ? seg.original_speaker : "";
        const matches =
          (match === "original" && original === from) ||
          (match === "speaker" && speaker === from) ||
          (match === "both" && (original === from || speaker === from));
        if (!matches) return seg;
        if (speaker === to) return seg;
        changed++;
        return { ...seg, speaker: to };
      });

      if (changed === 0) {
        process.exitCode = 2;
        printJson(
          fail(
            makeError(null, {
              code: "VALIDATION",
              message: "No transcript segments matched. Try `plaud files speakers list <id>` to inspect labels.",
            }),
          ),
        );
        return;
      }

      if (opts.dryRun) {
        printJson(ok({ id, action: "files.speakers.rename", dryRun: true, from, to, match, changed, totalSegments: transResult.length }));
        return;
      }

      const res = await patchFile({ token, fileId: id, source: details, body: { trans_result: updated, support_mul_summ: true } });
      printJson(ok({ id, action: "files.speakers.rename", dryRun: false, from, to, match, changed, response: res }));
    } catch (err: any) {
      process.exitCode = 1;
      printJson(fail(makeError(err)));
    }
  });

// `--map` / `--segments` take inline JSON, or `@path` to read a JSON file.
async function readJsonArg(value: string, flag: string): Promise<unknown> {
  let raw = value;
  if (value.startsWith("@")) {
    try {
      raw = await fs.readFile(value.slice(1), "utf8");
    } catch {
      throw new SpeakerApplyInputError(`${flag}: cannot read file ${value.slice(1)}.`);
    }
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new SpeakerApplyInputError(`${flag} must be valid JSON (or @path to a JSON file).`);
  }
}

recordingSpeakersCmd
  .command("apply")
  .description("Apply a whole speaker-name assignment to one recording in a single write")
  .argument("<id>", "Recording id")
  .option("--map <json|@file>", 'JSON object of original label -> new name (e.g. {"Speaker 1":"Person A"})')
  .option("--segments <json|@file>", "JSON array of per-segment names: [{start_time,end_time,speaker}] or [{segment_uid,speaker}]")
  .option("--summary-map <json|@file>", 'JSON object of summary text -> replacement, applied as whole words (e.g. {"Pat Lee":"Speaker 2"})')
  .option("--overwrite", "Also replace names that already differ from the diarizer label", false)
  .option("--expect-version <n>", "Fail with CONFLICT (exit 2) without writing if the recording version differs")
  .option("--no-summary", "Do not rewrite speaker labels in the AI summary")
  .option("--dry-run", "Show what would change without saving", false)
  .option("--json", "Print JSON")
  .action(async (id: string, opts: any) => {
    let map: Record<string, string> | undefined;
    let segments: ReturnType<typeof parseSegmentAssignments> | undefined;
    let summaryMap: Record<string, string> | undefined;
    let expectVersion: number | undefined;
    try {
      if (opts.map === undefined && opts.segments === undefined && opts.summaryMap === undefined) {
        throw new SpeakerApplyInputError("Provide --map, --segments, and/or --summary-map.");
      }
      if (opts.map !== undefined) map = parseSpeakerMap(await readJsonArg(String(opts.map), "--map"));
      if (opts.segments !== undefined) segments = parseSegmentAssignments(await readJsonArg(String(opts.segments), "--segments"));
      if (opts.summaryMap !== undefined) summaryMap = parseSummaryMap(await readJsonArg(String(opts.summaryMap), "--summary-map"));
      // Fail on bad assignments before any request.
      planSpeakerApply({ transResult: [], map, segments, summaryMap, summary: opts.summary !== false });
      if (opts.expectVersion !== undefined) {
        if (!/^\d+$/.test(String(opts.expectVersion))) throw new SpeakerApplyInputError("--expect-version must be a non-negative integer.");
        expectVersion = Number(opts.expectVersion);
      }
    } catch (err: any) {
      if (!(err instanceof SpeakerApplyInputError)) throw err;
      process.exitCode = 2;
      printJson(fail(makeError(null, { code: "VALIDATION", message: err.message })));
      return;
    }

    const token = await requireToken({ json: true });
    if (!token) return;
    const { getRecordingDetailsBatch, patchFile } = await import("./plaud-api.js");
    try {
      const list = await getRecordingDetailsBatch({ token, ids: [id] });
      const details = Array.isArray(list) ? list.find((d: any) => String(d?.id || "") === String(id)) : null;
      if (!details) {
        process.exitCode = 1;
        printJson(fail(makeError(null, { code: "NOT_FOUND", message: "Recording not found (or details unavailable)." })));
        return;
      }

      const versionRead = typeof details.version === "number" ? details.version : null;
      if (expectVersion !== undefined && versionRead !== expectVersion) {
        process.exitCode = 2;
        printJson(
          fail(
            makeError(null, {
              code: "CONFLICT",
              message: `Recording version is ${versionRead ?? "unknown"}, expected ${expectVersion}. Re-read the recording (\`plaud files get ${id} --json\`) and retry.`,
            }),
            { versionRead, expectedVersion: expectVersion },
          ),
        );
        return;
      }

      const plan = planSpeakerApply({
        transResult: extractTransResult(details),
        aiContent: details.ai_content,
        map,
        segments,
        summaryMap,
        overwrite: !!opts.overwrite,
        summary: opts.summary !== false,
      });

      const summaryChanged = plan.summaryReplacements > 0;
      const dryRun = !!opts.dryRun;
      const data = {
        id,
        action: "files.speakers.apply",
        dryRun,
        versionRead,
        changed: plan.changed,
        alreadyApplied: plan.alreadyApplied,
        skippedRenamed: plan.skippedRenamed,
        unmatchedLabels: plan.unmatchedLabels,
        unmatchedSegments: plan.unmatchedSegments,
        summaryReplacements: plan.summaryReplacements,
        totalSegments: plan.totalSegments,
      };

      // Nothing to write is a clean no-op, so re-running the same assignment is safe.
      if (dryRun || (plan.changed === 0 && !summaryChanged)) {
        printJson(ok({ ...data, written: false }));
        return;
      }

      const body: Record<string, unknown> = { support_mul_summ: true };
      if (plan.changed > 0) body.trans_result = plan.transResult;
      if (summaryChanged) body.ai_content = plan.aiContent;
      const res = await patchFile({ token, fileId: id, source: details, body });
      printJson(ok({ ...data, written: true, response: { status: res?.status ?? null } }));
    } catch (err: any) {
      if (err instanceof SpeakerApplyInputError) {
        process.exitCode = 2;
        printJson(fail(makeError(null, { code: "VALIDATION", message: err.message })));
        return;
      }
      process.exitCode = 1;
      printJson(fail(makeError(err)));
    }
  });

filesCmd
  .command("trash")
  .description("Move recording(s) to trash")
  .argument("<id...>", "Recording id(s)")
  .option("--json", "Print JSON")
  .action(async (ids: string[]) => {
    const token = await requireToken({ json: true });
    if (!token) return;
    const { trashFiles } = await import("./plaud-api.js");
    try {
      const res = await trashFiles({ token, ids: ids.map(String) });
      printJson(ok({ ids, action: "trash", response: res }));
    } catch (err: any) {
      process.exitCode = 1;
      printJson(fail(makeError(err)));
    }
  });

filesCmd
  .command("delete")
  .description("Permanently delete recording(s) that are already in the trash. Cannot be undone")
  .argument("<id...>", "Recording id(s), all of which must already be in the trash")
  .option("--yes", "Confirm the permanent deletion", false)
  .option("--json", "Print JSON")
  .action(async (ids: string[], opts: { yes?: boolean }) => {
    const token = await requireToken({ json: true });
    if (!token) return;
    const { planPermanentDelete, describePlanRefusal, cleanIds, DeleteInputError } = await import("./delete.js");
    const { getRecordingDetailsStrict, deleteFilesPermanently } = await import("./plaud-api.js");
    try {
      const wanted = cleanIds(ids.map(String));
      const plan = planPermanentDelete(wanted, await getRecordingDetailsStrict({ token, ids: wanted }));
      const refusal = describePlanRefusal(plan);
      if (refusal) throw new DeleteInputError(refusal);
      if (!opts.yes) {
        throw new DeleteInputError(
          `This permanently deletes ${plan.deletable.length} recording(s) from the trash and cannot be undone: ${plan.deletable.map((f) => `${f.id} ("${f.name}")`).join(", ")}. Re-run with --yes to confirm.`,
        );
      }
      const targets = plan.deletable.map((f) => f.id);
      let response: unknown = null;
      let sendError: any = null;
      try {
        response = await deleteFilesPermanently({ token, ids: targets });
      } catch (err: any) {
        sendError = err;
      }
      // Settle the outcome by reading the files back, whatever the reply said.
      let stillPresent: string[];
      try {
        const after = planPermanentDelete(targets, await getRecordingDetailsStrict({ token, ids: targets }));
        stillPresent = after.deletable.concat(after.notInTrash).map((f) => f.id);
      } catch {
        process.exitCode = 1;
        printJson(fail(makeError(null, { code: "CONFIRM_UNCERTAIN", message: `Could not confirm the deletion${sendError ? ` (${sendError.message})` : ""}. Check with \`plaud files get <id>\` before retrying.` }), { requestedIds: targets }));
        return;
      }
      const deletedIds = targets.filter((id) => !stillPresent.includes(id));
      const data = { action: "delete", requested: plan.deletable, deletedIds, stillPresentIds: stillPresent, response: { status: (response as any)?.status ?? null } };
      if (stillPresent.length > 0) {
        process.exitCode = 1;
        printJson(fail(makeError(sendError, { code: "DELETE_INCOMPLETE", message: `${stillPresent.length} recording(s) are still present after the delete: ${stillPresent.join(", ")}.${sendError ? ` (${sendError.message})` : ""}` }), data));
        return;
      }
      printJson(ok(data));
    } catch (err: any) {
      if (err instanceof DeleteInputError) {
        process.exitCode = 2;
        printJson(fail(makeError(null, { code: "VALIDATION", message: err.message })));
        return;
      }
      process.exitCode = 1;
      printJson(fail(makeError(err)));
    }
  });

filesCmd
  .command("restore")
  .description("Restore recording(s) from trash")
  .argument("<id...>", "Recording id(s)")
  .option("--json", "Print JSON")
  .action(async (ids: string[]) => {
    const token = await requireToken({ json: true });
    if (!token) return;
    const { untrashFiles } = await import("./plaud-api.js");
    try {
      const res = await untrashFiles({ token, ids: ids.map(String) });
      printJson(ok({ ids, action: "restore", response: res }));
    } catch (err: any) {
      process.exitCode = 1;
      printJson(fail(makeError(err)));
    }
  });

// ---- Edit a recording: title, transcript text, summary and notes ----

async function runEdit(fn: () => Promise<unknown>): Promise<void> {
  const { EditInputError } = await import("./edit.js");
  try {
    printJson(ok(await fn()));
  } catch (err: any) {
    if (err instanceof EditInputError) {
      process.exitCode = 2;
      printJson(fail(makeError(null, { code: "VALIDATION", message: err.message })));
      return;
    }
    process.exitCode = 1;
    printJson(fail(makeError(err)));
  }
}

async function readRecording(token: string, id: string): Promise<any> {
  const { getRecordingDetailsBatch } = await import("./plaud-api.js");
  const list = await getRecordingDetailsBatch({ token, ids: [id] });
  const details = Array.isArray(list) ? list.find((d: any) => String(d?.id || "") === String(id)) : null;
  if (!details) {
    const err: any = new Error("Recording not found (or details unavailable).");
    err.status = 404;
    throw err;
  }
  return details;
}

filesCmd
  .command("rename")
  .description("Change a recording's title")
  .argument("<id>", "Recording id")
  .argument("<title>", "New title")
  .option("--expect-generated-title <title>", "Only change this exact unedited, auto-generated title (v4)")
  .option("--json", "Print JSON")
  .action(async (id: string, title: string, opts: { expectGeneratedTitle?: string }) => {
    const token = await requireToken({ json: true });
    if (!token) return;
    await runEdit(async () => {
      const { buildRenameBody } = await import("./edit.js");
      const { renameFile } = await import("./plaud-api.js");
      const body = buildRenameBody(title);
      const res = await renameFile({ token, fileId: id, body, generatedTitle: opts.expectGeneratedTitle });
      return { id, action: "files.rename", title: body.filename, url: webUrl(id), response: { status: res?.status ?? null } };
    });
  });

const transcriptCmd = filesCmd.command("transcript").description("Edit transcript text");

transcriptCmd
  .command("edit")
  .description("Replace the text of one transcript segment (speaker and timing are kept)")
  .argument("<id>", "Recording id")
  .requiredOption("--segment <n>", "Zero-based segment index (see `files get --json`, trans_result)")
  .requiredOption("--text <text>", "New text for the segment")
  .option("--expect-text <text>", "Refuse unless the segment currently has exactly this text (guards against a shifted index)")
  .option("--expect-version <n>", "Refuse unless the recording is at this version (see `versionRead`)")
  .option("--dry-run", "Show the change without writing it", false)
  .option("--json", "Print JSON")
  .action(async (id: string, opts: { segment: string; text: string; expectText?: string; expectVersion?: string; dryRun?: boolean }) => {
    const token = await requireToken({ json: true });
    if (!token) return;
    await runEdit(async () => {
      const { planSegmentEdit, parseSegmentIndex, parseExpectVersion, checkExpectVersion, EditInputError } = await import("./edit.js");
      const { patchFile } = await import("./plaud-api.js");
      const segment = parseSegmentIndex(opts.segment);
      const expectVersion = parseExpectVersion(opts.expectVersion);
      const details = await readRecording(token, id);
      const versionRead = checkExpectVersion(details, expectVersion, id);
      if (opts.expectText !== undefined) {
        const current = String(details.trans_result?.[segment]?.content ?? "");
        if (current !== opts.expectText) throw new EditInputError(`Segment ${segment} no longer has the expected text (it now reads "${current.slice(0, 80)}"). Re-read with \`plaud files get ${id} --json\`.`);
      }
      const plan = planSegmentEdit(details.trans_result, segment, opts.text);
      if (!opts.dryRun && plan.changed > 0) await patchFile({ token, fileId: id, body: { trans_result: plan.segments, support_mul_summ: true } });
      return { id, action: "files.transcript.edit", versionRead, dryRun: !!opts.dryRun, written: !opts.dryRun && plan.changed > 0, changed: plan.changed, changes: plan.changes };
    });
  });

transcriptCmd
  .command("replace")
  .description("Find and replace literal text across the transcript")
  .argument("<id>", "Recording id")
  .requiredOption("--find <text>", "Text to find (exact, case-sensitive)")
  .requiredOption("--with <text>", "Replacement text")
  .option("--expect-version <n>", "Refuse unless the recording is at this version (see `versionRead`)")
  .option("--dry-run", "Show the changes without writing them", false)
  .option("--json", "Print JSON")
  .action(async (id: string, opts: { find: string; with: string; expectVersion?: string; dryRun?: boolean }) => {
    const token = await requireToken({ json: true });
    if (!token) return;
    await runEdit(async () => {
      const { planTranscriptReplace, parseExpectVersion, checkExpectVersion } = await import("./edit.js");
      const { patchFile } = await import("./plaud-api.js");
      const expectVersion = parseExpectVersion(opts.expectVersion);
      const details = await readRecording(token, id);
      const versionRead = checkExpectVersion(details, expectVersion, id);
      const plan = planTranscriptReplace(details.trans_result, opts.find, opts.with);
      if (!opts.dryRun && plan.changed > 0) await patchFile({ token, fileId: id, body: { trans_result: plan.segments, support_mul_summ: true } });
      return { id, action: "files.transcript.replace", versionRead, dryRun: !!opts.dryRun, written: !opts.dryRun && plan.changed > 0, changed: plan.changed, changes: plan.changes };
    });
  });

const notesCmd = filesCmd.command("notes").description("Read and edit a recording's summary and notes");

notesCmd
  .command("list")
  .description("List a recording's summary and notes (ids, titles, content)")
  .argument("<id>", "Recording id")
  .option("--json", "Print JSON")
  .action(async (id: string) => {
    const token = await requireToken({ json: true });
    if (!token) return;
    await runEdit(async () => {
      const { listNotes } = await import("./plaud-api.js");
      const notes = await listNotes({ token, fileId: id });
      return { id, count: notes.length, notes };
    });
  });

notesCmd
  .command("set")
  .description("Edit a note's title or text (the summary is a note too)")
  .argument("<id>", "Recording id")
  .argument("<noteId>", "Note id from `files notes list`")
  .option("--title <title>", "New note title")
  .option("--content <text>", "New note text (markdown)")
  .option("--file <path>", "Read the new note text from a file")
  .option("--dry-run", "Show before and after without writing", false)
  .option("--json", "Print JSON")
  .action(async (id: string, noteId: string, opts: { title?: string; content?: string; file?: string; dryRun?: boolean }) => {
    const token = await requireToken({ json: true });
    if (!token) return;
    await runEdit(async () => {
      const { buildNoteUpdateBody, findNote, EditInputError } = await import("./edit.js");
      const { listNotes, updateNote } = await import("./plaud-api.js");
      if (opts.content !== undefined && opts.file !== undefined) throw new EditInputError("Pass --content or --file, not both.");
      let content = opts.content;
      if (opts.file !== undefined) {
        try {
          content = await fs.readFile(path.resolve(opts.file), "utf8");
        } catch {
          throw new EditInputError(`Cannot read --file ${opts.file}.`);
        }
      }
      const note = findNote(await listNotes({ token, fileId: id }), noteId);
      const body = buildNoteUpdateBody(id, note, { title: opts.title, content });
      if (opts.dryRun) return { id, noteId, action: "files.notes.set", dryRun: true, written: false, before: { title: note.data_title ?? "", content: note.data_content ?? "" }, after: { title: body.note_title, content: body.note_content } };
      const res = await updateNote({ token, body });
      return { id, noteId, action: "files.notes.set", dryRun: false, written: true, before: { title: note.data_title ?? "", content: note.data_content ?? "" }, response: { status: res?.status ?? null } };
    });
  });

notesCmd
  .command("delete")
  .description("Delete a note or summary from a recording")
  .argument("<id>", "Recording id")
  .argument("<noteId>", "Note id from `files notes list`")
  .option("--json", "Print JSON")
  .action(async (id: string, noteId: string) => {
    const token = await requireToken({ json: true });
    if (!token) return;
    await runEdit(async () => {
      const { buildNoteDeleteBody, findNote } = await import("./edit.js");
      const { listNotes, deleteNote } = await import("./plaud-api.js");
      const note = findNote(await listNotes({ token, fileId: id }), noteId);
      const res = await deleteNote({ token, body: buildNoteDeleteBody(note) });
      return { id, noteId, action: "files.notes.delete", deleted: { type: note.data_type, title: note.data_title ?? "", content: note.data_content ?? "" }, response: { status: res?.status ?? null } };
    });
  });

// ---- Sharing ----

async function runShare(fn: () => Promise<unknown>): Promise<void> {
  const { ShareInputError } = await import("./share.js");
  try {
    printJson(ok(await fn()));
  } catch (err: any) {
    if (err instanceof ShareInputError) {
      process.exitCode = 2;
      printJson(fail(makeError(null, { code: "VALIDATION", message: err.message })));
      return;
    }
    process.exitCode = 1;
    printJson(fail(makeError(err)));
  }
}

const shareCmd = filesCmd.command("share").description("Share a recording: --to <email> (private, Plaud emails a link) or --public. Nothing is shared by default");

async function runShareSafe(fn: () => Promise<unknown>): Promise<void> {
  const { ShareInputError, ShareUncertainError } = await import("./share.js");
  try {
    printJson(ok(await fn()));
  } catch (err: any) {
    if (err instanceof ShareInputError) {
      process.exitCode = 2;
      printJson(fail(makeError(null, { code: "VALIDATION", message: err.message })));
      return;
    }
    process.exitCode = 1;
    if (err instanceof ShareUncertainError) {
      printJson(fail(makeError(null, { code: "CONFIRM_UNCERTAIN", message: err.message }), { stillShared: err.stillShared }));
      return;
    }
    printJson(fail(makeError(err)));
  }
}

shareCmd
  .command("get")
  .description("Show a recording's public link and private recipients (read-only). The public URL is a secret: anyone with it can open the shared content")
  .argument("<id>", "Recording id")
  .option("--json", "Print JSON")
  .action(async (id: string) => {
    const token = await requireToken({ json: true });
    if (!token) return;
    await runShareSafe(async () => {
      const { getPublicShare, getPrivateShare } = await import("./plaud-api.js");
      const { summarizePublic, summarizePrivate } = await import("./share.js");
      await readRecording(token, id);
      const [pub, priv] = await Promise.all([getPublicShare({ token, fileId: id }), getPrivateShare({ token, fileId: id })]);
      return { id, public: summarizePublic(pub), private: summarizePrivate(priv) };
    });
  });

shareCmd
  .command("create")
  .description("Share a recording: --to <email> (private; Plaud emails a link) or --public (anyone with the link)")
  .argument("<id>", "Recording id")
  .option("--to <email>", "Private share: recipient email(s), repeat or comma-separate. Plaud sends each an email", (v: string, prev: string[] = []) => prev.concat(v), [] as string[])
  .option("--public", "Public share: anyone with the link can open it", false)
  .option("--content <list>", "What to share, comma-separated: audio, transcript, summary, overview (required unless --note)", (v: string, prev: string[] = []) => prev.concat(v), [] as string[])
  .option("--note <noteId>", "Also share this note (id from `files notes list`); repeatable", (v: string, prev: string[] = []) => prev.concat(v), [] as string[])
  .option("--expire <when>", "Public share only: expiry, like 2026-12-31 (end of day UTC) or 2026-12-31T17:00:00Z")
  .option("--yes", "Confirm that this publishes the content or sends the emails", false)
  .option("--json", "Print JSON")
  .action(async (id: string, opts: { to: string[]; public?: boolean; content: string[]; note: string[]; expire?: string; yes?: boolean }) => {
    const token = await requireToken({ json: true });
    if (!token) return;
    await runShareSafe(async () => {
      const share = await import("./share.js");
      const api = await import("./plaud-api.js");
      const mode = share.chooseMode({ to: opts.to, isPublic: !!opts.public });
      if (opts.expire !== undefined && mode.mode !== "public") throw new share.ShareInputError("--expire only applies to --public shares.");
      const expireAt = opts.expire !== undefined ? share.parseExpiry(opts.expire) : null;
      const details = await readRecording(token, id);
      if (details.is_trash === true) throw new share.ShareInputError("This recording is in the trash. Restore it first.");
      const notes = await api.listNotes({ token, fileId: id });
      const config = share.buildContentConfig({ content: opts.content, noteIds: opts.note, notes });
      if (!opts.yes) throw new share.ShareInputError(`${share.describeConsequence(mode, config, expireAt)} Re-run with --yes to confirm.`);

      const shareApi: import("./share.js").ShareApi = {
        getPublic: () => api.getPublicShare({ token, fileId: id }),
        createPublic: (body) => api.createPublicShare({ token, body }),
        setExpiry: (at) => api.setPublicShareExpiry({ token, fileId: id, expireAt: at }),
        deletePublic: () => api.deletePublicShare({ token, fileId: id }),
        createPrivate: (body) => api.createPrivateShare({ token, body }),
      };
      return mode.mode === "private"
        ? await share.createPrivateShareFlow(shareApi, id, config, mode.recipients)
        : await share.createPublicShareFlow(shareApi, id, config, expireAt);
    });
  });

shareCmd
  .command("revoke")
  .description("Remove a recording's public link")
  .argument("<id>", "Recording id")
  .option("--json", "Print JSON")
  .action(async (id: string) => {
    const token = await requireToken({ json: true });
    if (!token) return;
    const { ShareUncertainError } = await import("./share.js");
    await runShareSafe(async () => {
      const { deletePublicShare, getPublicShare } = await import("./plaud-api.js");
      let sendError: any = null;
      try {
        await deletePublicShare({ token, fileId: id });
      } catch (err: any) {
        sendError = err;
      }
      let stillShared: boolean;
      try {
        stillShared = (await getPublicShare({ token, fileId: id })) !== null;
      } catch {
        throw new ShareUncertainError(`Could not confirm the public link is gone${sendError ? ` (${sendError.message})` : ""}. Run \`plaud files share get ${id}\`.`);
      }
      if (stillShared) throw new ShareUncertainError(`The public link is still open${sendError ? ` (${sendError.message})` : ""}. Try \`plaud files share revoke ${id}\` again.`, true);
      return { id, action: "files.share.revoke", revoked: true, stillShared: false };
    });
  });

shareCmd
  .command("remove")
  .description("Stop sharing privately with one recipient (ids from `files share get`)")
  .argument("<id>", "Recording id")
  .argument("<recipientId>", "Recipient id")
  .option("--json", "Print JSON")
  .action(async (id: string, recipientId: string) => {
    const token = await requireToken({ json: true });
    if (!token) return;
    const { ShareUncertainError, summarizePrivate } = await import("./share.js");
    await runShareSafe(async () => {
      const { removePrivateRecipient, getPrivateShare } = await import("./plaud-api.js");
      let sendError: any = null;
      try {
        await removePrivateRecipient({ token, fileId: id, recipientId });
      } catch (err: any) {
        sendError = err;
      }
      let still: boolean | null;
      try {
        const summary = summarizePrivate(await getPrivateShare({ token, fileId: id }));
        still = summary && "recipients" in summary ? summary.recipients.some((r) => r.recipientId === recipientId) : null;
      } catch {
        still = null;
      }
      if (still === true) throw new ShareUncertainError(`Recipient ${recipientId} still has access${sendError ? ` (${sendError.message})` : ""}.`, true);
      if (still === null && sendError) throw new ShareUncertainError(`Could not confirm the removal (${sendError.message}). Run \`plaud files share get ${id}\`.`);
      return { id, recipientId, action: "files.share.remove", removed: still === false ? true : null };
    });
  });

const recordingTagsCmd = filesCmd.command("tags").description("Manage tags on files");

recordingTagsCmd
  .command("list")
  .description("List available tags")
  .option("--json", "Print JSON")
  .action(async (opts: { json?: boolean }) => {
    const token = await requireToken({ json: !!opts.json });
    if (!token) return;
    const { listTags } = await import("./plaud-api.js");
    try {
      const tags = await listTags({ token });
      if (opts.json) {
        printJson(ok({ count: tags.length, tags }));
        return;
      }
      // eslint-disable-next-line no-console
      for (const t of tags) console.log(`${t.id}\t${t.name}`);
    } catch (err: any) {
      process.exitCode = 1;
      if (opts.json) printJson(fail(makeError(err)));
      else throw err;
    }
  });

async function runFolder(fn: () => Promise<unknown>): Promise<void> {
  const { FolderInputError } = await import("./folders.js");
  const { FolderDuplicateError, FolderDeleteUncertainError } = await import("./plaud-api.js");
  try {
    printJson(ok(await fn()));
  } catch (err: any) {
    if (err instanceof FolderInputError) {
      process.exitCode = 2;
      printJson(fail(makeError(null, { code: "VALIDATION", message: err.message })));
      return;
    }
    process.exitCode = 1;
    printJson(fail(makeError(err, err instanceof FolderDuplicateError ? { code: "DUPLICATE" } : err instanceof FolderDeleteUncertainError ? { code: "CONFIRM_UNCERTAIN" } : {})));
  }
}

recordingTagsCmd
  .command("create")
  .description("Create a folder")
  .argument("<name>", "Folder name")
  .option("--icon <code>", "Icon code (default from the web app, e.g. e674)")
  .option("--color <hex>", "Color like #c149eb")
  .option("--json", "Print JSON")
  .action(async (name: string, opts: { icon?: string; color?: string }) => {
    const token = await requireToken({ json: true });
    if (!token) return;
    await runFolder(async () => {
      const { buildCreateBody } = await import("./folders.js");
      const { createFolder } = await import("./plaud-api.js");
      const folder = await createFolder({ token, body: buildCreateBody(name, opts.icon, opts.color) });
      return { action: "tags.create", tag: folder };
    });
  });

recordingTagsCmd
  .command("rename")
  .description("Rename a folder, or change its icon or color")
  .argument("<tag>", "Folder id, or its name (case-insensitive; a name shared by two folders is refused)")
  .option("--name <name>", "New name")
  .option("--icon <code>", "New icon code")
  .option("--color <hex>", "New color like #c149eb")
  .option("--json", "Print JSON")
  .action(async (tag: string, opts: { name?: string; icon?: string; color?: string }) => {
    const token = await requireToken({ json: true });
    if (!token) return;
    await runFolder(async () => {
      const { buildUpdateBody, findFolder } = await import("./folders.js");
      const { listTags, updateFolder } = await import("./plaud-api.js");
      const current = findFolder(await listTags({ token }), tag);
      const body = buildUpdateBody(current, opts);
      await updateFolder({ token, id: current.id, body });
      return { action: "tags.rename", tag: { id: current.id, ...body }, before: { name: current.name, icon: current.icon, color: current.color } };
    });
  });

recordingTagsCmd
  .command("delete")
  .description("Delete a folder. Plaud also moves every file in it to the trash (undo with `files restore`)")
  .argument("<tag>", "Folder id, or its name (case-insensitive; a name shared by two folders is refused)")
  .option("--yes", "Confirm the deletion", false)
  .option("--json", "Print JSON")
  .action(async (tag: string, opts: { yes?: boolean }) => {
    const token = await requireToken({ json: true });
    if (!token) return;
    await runFolder(async () => {
      const { findFolder, FolderInputError } = await import("./folders.js");
      const { listTags, deleteFolder, listFilesInFolder } = await import("./plaud-api.js");
      const current = findFolder(await listTags({ token }), tag);
      const files = await listFilesInFolder({ token, id: current.id });
      if (!opts.yes) {
        const shown = files.slice(0, 10).map((f) => `"${f.name}"`).join(", ");
        const more = files.length > 10 ? `, and ${files.length - 10} more` : "";
        throw new FolderInputError(
          `This deletes the folder "${current.name}" (${current.id}) and Plaud moves its ${files.length} file(s) to the trash${files.length ? `: ${shown}${more}` : ""}. Re-run with --yes to confirm. Take files you want to keep out first with \`plaud files tags clear <id>\`.`,
        );
      }
      await deleteFolder({ token, id: current.id });
      return {
        action: "tags.delete",
        deleted: current,
        trashedFileIds: files.map((f) => f.id),
        note: files.length ? "Plaud sends these files to the trash within a few seconds; bring them back with `plaud files restore <id>...`." : "The folder had no files.",
      };
    });
  });

recordingTagsCmd
  .command("add")
  .description("Move recording(s) into a folder (a file sits in one folder)")
  .argument("<tagId>", "Tag id")
  .argument("<id...>", "Recording id(s)")
  .option("--json", "Print JSON")
  .action(async (tagId: string, ids: string[]) => {
    const token = await requireToken({ json: true });
    if (!token) return;
    const { updateTags } = await import("./plaud-api.js");
    try {
      const res = await updateTags({ token, fileIds: ids.map(String), filetagId: String(tagId) });
      printJson(ok({ ids, action: "tags.add", tagId, response: res }));
    } catch (err: any) {
      process.exitCode = 1;
      printJson(fail(makeError(err)));
    }
  });

recordingTagsCmd
  .command("clear")
  .description("Take recording(s) out of their folder")
  .argument("<id...>", "Recording id(s)")
  .option("--json", "Print JSON")
  .action(async (ids: string[]) => {
    const token = await requireToken({ json: true });
    if (!token) return;
    const { updateTags } = await import("./plaud-api.js");
    try {
      const res = await updateTags({ token, fileIds: ids.map(String), filetagId: "" });
      printJson(ok({ ids, action: "tags.clear", response: res }));
    } catch (err: any) {
      process.exitCode = 1;
      printJson(fail(makeError(err)));
    }
  });

function inferTransSummPayload(details: any, overrides: { summType?: string; summTypeType?: string }): Record<string, unknown> {
  const tz = typeof details?.timezone === "number" ? details.timezone : 0;
  const tranConfig = details?.extra_data?.tranConfig || {};
  const usedTemplate =
    details?.extra_data?.used_template ||
    details?.extra_data?.aiContentHeader?.used_template ||
    details?.extra_data?.aiContentHeader?.usedTemplate ||
    {};

  const language =
    tranConfig?.language ||
    details?.extra_data?.aiContentHeader?.language_code ||
    details?.extra_data?.aiContentHeader?.languageCode ||
    "en";

  const diarization = typeof tranConfig?.diarization === "number" ? tranConfig.diarization : 1;
  const llm = tranConfig?.llm || "";
  const info: Record<string, unknown> = { language, timezone: tz, diarization };
  if (llm) info.llm = llm;

  const summType =
    overrides.summType ||
    usedTemplate?.template_id ||
    usedTemplate?.templateId ||
    tranConfig?.type ||
    "";
  const summTypeType =
    overrides.summTypeType ||
    usedTemplate?.template_type ||
    usedTemplate?.templateType ||
    tranConfig?.type_type ||
    "custom";

  return {
    is_reload: 1,
    summ_type: String(summType),
    summ_type_type: String(summTypeType),
    info: JSON.stringify(info),
    support_mul_summ: true,
    mark_title: "",
  };
}

filesCmd
  .command("rerun")
  .description("Re-run transcript/summary generation for a recording")
  .argument("<id>", "Recording id")
  .option("--summ-type <id>", "Template id (defaults to inferred from file details)")
  .option("--summ-type-type <type>", "Template type (defaults to inferred)", "custom")
  .option("--wait", "Poll until Plaud no longer reports running tasks for this file", false)
  .option("--timeout-ms <n>", "Wait timeout in ms", (v) => Number(v), 300000)
  .option("--poll-ms <n>", "Poll interval in ms", (v) => Number(v), 2000)
  .option("--json", "Print JSON")
  .action(async (id: string, opts: any) => {
    const token = await requireToken({ json: true });
    if (!token) return;
    const { getRecordingDetailsBatch, triggerTransSumm, listRunningTasks } = await import("./plaud-api.js");
    try {
      const detailsList = await getRecordingDetailsBatch({ token, ids: [id] });
      const details = Array.isArray(detailsList) ? detailsList.find((d: any) => String(d?.id || "") === String(id)) : null;
      if (!details) {
        process.exitCode = 1;
        printJson(fail(makeError(null, { code: "NOT_FOUND", message: "Recording not found (or details unavailable)." })));
        return;
      }

      const payload = inferTransSummPayload(details, {
        summType: opts.summType ? String(opts.summType) : undefined,
        summTypeType: opts.summTypeType ? String(opts.summTypeType) : undefined,
      });

      if (!payload.summ_type) {
        process.exitCode = 2;
        printJson(
          fail(
            makeError(null, {
              code: "VALIDATION",
              message: "Could not infer template id. Re-run with `--summ-type <id>` (capture another HAR if needed).",
            }),
          ),
        );
        return;
      }

      const res = await triggerTransSumm({ token, fileId: id, payload });

      let waited = false;
      if (opts.wait) {
        waited = true;
        const startedAt = Date.now();
        const timeoutMs = Math.max(10_000, Number(opts.timeoutMs || 300000));
        const pollMs = Math.max(500, Number(opts.pollMs || 2000));
        while (Date.now() - startedAt < timeoutMs) {
          const tasks = await listRunningTasks({ token });
          const stillRunning = tasks.filter((t: any) => String(t?.file_id || "") === String(id));
          if (stillRunning.length === 0) break;
          await new Promise((r) => setTimeout(r, pollMs));
        }
      }

      printJson(ok({ id, action: "rerun", waited, payload, response: res }));
    } catch (err: any) {
      process.exitCode = 1;
      printJson(fail(makeError(err)));
    }
  });

filesCmd
  .command("tasks")
  .description("List running transcription/summary tasks")
  .option("--file-id <id>", "Filter to a specific recording id")
  .option("--json", "Print JSON")
  .action(async (opts: { fileId?: string; json?: boolean }) => {
    const token = await requireToken({ json: !!opts.json });
    if (!token) return;
    const { listRunningTasks } = await import("./plaud-api.js");
    try {
      const tasks = await listRunningTasks({ token });
      const filtered = opts.fileId ? tasks.filter((t: any) => String(t?.file_id || "") === String(opts.fileId)) : tasks;
      if (opts.json) {
        printJson(ok({ count: filtered.length, tasks: filtered }, { filtered: !!opts.fileId }));
        return;
      }
      // eslint-disable-next-line no-console
      console.log(`${filtered.length} running tasks`);
    } catch (err: any) {
      process.exitCode = 1;
      if (opts.json) printJson(fail(makeError(err)));
      else throw err;
    }
  });

filesCmd
  .command("get")
  .description("Get recording details")
  .argument("<id>", "Recording id")
  .option("--json", "Print JSON")
  .action(async (id: string, opts: { json?: boolean }) => {
    const { getRecordingDetailsBatch } = await import("./plaud-api.js");
    const token = await resolveAuthToken();
    if (!token) {
      if (opts.json) {
        printJson(fail(makeError(null, { code: "AUTH_MISSING", message: "No auth token. Run `plaud auth login`." })));
      } else {
        // eslint-disable-next-line no-console
        console.error("No auth token. Use `plaud auth login`, `plaud auth login --with-token`, or export `PLAUD_AUTH_TOKEN`.");
      }
      process.exitCode = 2;
      return;
    }

    try {
      const list = await getRecordingDetailsBatch({ token, ids: [id] });
      const details = Array.isArray(list) ? list.find((d: any) => String(d?.id || "") === String(id)) : null;
      if (!details) {
        process.exitCode = 1;
        if (opts.json) {
          printJson(fail(makeError(null, { code: "NOT_FOUND", message: "Recording not found" })));
          return;
        }
        // eslint-disable-next-line no-console
        console.error("Recording not found (or details unavailable).");
        return;
      }

      if (opts.json) {
        printJson(ok({ recording: details, url: webUrl(String(details.id)) }));
        return;
      }

      // eslint-disable-next-line no-console
      console.log(`${details.id}  ${details.filename || ""}`.trim());
      // eslint-disable-next-line no-console
      console.log(webUrl(String(details.id)));
    } catch (err: any) {
      process.exitCode = 1;
      if (opts.json) {
        printJson(fail(makeError(err)));
        return;
      }
      throw err;
    }
  });

filesCmd
  .command("link")
  .description("Print the Plaud web app link for a recording (no auth or network needed)")
  .argument("<id>", "Recording id")
  .option("--json", "Print JSON")
  .action((id: string, opts: { json?: boolean }) => {
    if (opts.json) {
      printJson(ok({ id, url: webUrl(id) }));
      return;
    }
    // eslint-disable-next-line no-console
    console.log(webUrl(id));
  });

filesCmd
  .command("upload")
  .description("Upload a local audio file to Plaud (like the web app's Import audio); it is transcribed like any recording")
  .argument("<audio-file>", "Path to an audio or video file (MP3 uploads as-is; other formats need ffmpeg)")
  .option("--title <title>", "Title for the new file (default: the file name without extension)")
  .option("--tag <tagId>", "Put the new file in this tag (see `plaud files tags list`)")
  .option("--allow-duplicate", "Upload even if a file with the same title already exists", false)
  .option("--json", "Print JSON")
  .action(async (audioFile: string, opts: { title?: string; tag?: string; allowDuplicate?: boolean; json?: boolean }) => {
    const token = await requireToken({ json: !!opts.json });
    if (!token) return;
    const { uploadAudioFile } = await import("./upload.js");
    const { createUploadDeps } = await import("./upload-api.js");
    try {
      const result = await uploadAudioFile(
        audioFile,
        { title: opts.title, tagId: opts.tag, allowDuplicate: !!opts.allowDuplicate },
        // eslint-disable-next-line no-console
        createUploadDeps(token, (msg) => console.error(msg)),
      );
      const url = webUrl(result.id);
      if (opts.json) {
        printJson(
          ok({
            id: result.id,
            url,
            tagged: result.tagged,
            title: result.title,
            fileType: result.fileType,
            transcoded: result.transcoded,
            sizeBytes: result.sizeBytes,
            parts: result.parts,
            durationSec: result.durationSec,
          }),
        );
        return;
      }
      // eslint-disable-next-line no-console
      console.log(`${result.id}  ${result.title}`);
      // eslint-disable-next-line no-console
      console.log(url);
    } catch (err: any) {
      process.exitCode = 1;
      const code = typeof err?.code === "string" && err?.name === "UploadError" ? err.code : undefined;
      const error = makeError(err, code ? { code } : {});
      if (code === "UPLOAD_NETWORK_ERROR") error.retryable = true;
      if (opts.json) {
        printJson(fail(error));
        return;
      }
      // eslint-disable-next-line no-console
      console.error(`${error.code}: ${error.message}`);
    }
  });

filesCmd
  .command("download")
  .description("Download a single recording's transcript/summary/json/audio")
  .argument("<id>", "Recording id")
  .option("--out <dir>", "Output directory", defaultDownloadDir())
  .option("--what <list>", "Comma-separated: transcript,summary,json,audio", "transcript,summary,json")
  .option("--audio-format <fmt>", "opus or original", "opus")
  .option("--json", "Print JSON")
  .action(async (id: string, opts: { out: string; what: string; audioFormat: string }) => {
    const token = await resolveAuthToken();
    if (!token) {
      printJson(fail(makeError(null, { code: "AUTH_MISSING", message: "No auth token. Run `plaud auth login`." })));
      process.exitCode = 2;
      return;
    }

    try {
      const outDir = path.resolve(String(opts.out || defaultDownloadDir()));
      const result = await downloadRecording({
        token,
        id,
        outDir,
        what: opts.what,
        audioFormat: String(opts.audioFormat || "opus").toLowerCase(),
      });
      printJson(ok(result));
    } catch (err: any) {
      process.exitCode = 1;
      printJson(fail(makeError(err)));
    }
  });

filesCmd
  .command("export")
  .description("Export many recordings to a directory or zip (bulk)")
  .option("--include-trash", "Include trashed recordings", false)
  .option("--out <dir>", "Output directory (when not zipping)")
  .option("--zip [path]", "Write a single zip (defaults to ./plaud-transcripts-YYYY-MM-DD.zip)")
  .option("--formats <list>", "Comma-separated: txt,json,md", "txt,json,md")
  .option("--batch-size <n>", "IDs per details request (auto-fallback to 1 on failure)", (v) => Number(v), 10)
  .option("--delay-ms <n>", "Delay between batches (ms)", (v) => Number(v), 300)
  .option("--max <n>", "Max recordings to export", (v) => Number(v), Infinity)
  .option("--since <iso>", "Only export recordings on/after this date (ISO string or YYYY-MM-DD)")
  .option("--until <iso>", "Only export recordings on/before this date (ISO string or YYYY-MM-DD)")
  .option("--resume", "Skip writing files that already exist (dir mode)", false)
  .option("--json", "Print JSON")
  .action(async (opts: any) => {
    const token = await resolveAuthToken();
    if (!token) {
      printJson(fail(makeError(null, { code: "AUTH_MISSING", message: "No auth token. Run `plaud auth login`." })));
      process.exitCode = 2;
      return;
    }

    try {
      const formatsList = new Set(splitCsv(opts.formats).map((f) => f.toLowerCase()));
      const formats = {
        txt: formatsList.has("txt"),
        json: formatsList.has("json"),
        md: formatsList.has("md") || formatsList.has("markdown"),
      };

      const zipPath =
        typeof opts.zip === "string" ? path.resolve(opts.zip) : opts.zip ? defaultZipPath() : null;
      const outDir = path.resolve(opts.out || defaultOutDir());

      if (!zipPath) {
        await fs.mkdir(outDir, { recursive: true });
      }

      let lastRendered = 0;
      const summary = await exportRecordings({
        token,
        outDir,
        zipPath,
        includeTrash: !!opts.includeTrash,
        formats,
        batchSize: Math.max(1, Number(opts.batchSize || 10)),
        delayMs: Math.max(0, Number(opts.delayMs || 300)),
        max: Number.isFinite(opts.max) ? opts.max : Infinity,
        since: opts.since || null,
        until: opts.until || null,
        resume: !!opts.resume,
        onProgress: (p) => {
          const now = Date.now();
          if (now - lastRendered < 200) return;
          lastRendered = now;
          // eslint-disable-next-line no-console
          process.stderr.write(`\rExporting ${p.current}/${p.total}...`);
        },
      });

      // eslint-disable-next-line no-console
      process.stderr.write("\n");
      printJson(ok(summary));
    } catch (err: any) {
      process.exitCode = 1;
      printJson(fail(makeError(err)));
    }
  });

const storeCmd = program.command("store").description("Inspect and maintain the local Plaud store");

storeCmd
  .command("path")
  .description("Print the local store path")
  .option("--store <dir>", "Local store directory (default: OS data dir or PLAUD_STORE_DIR)")
  .option("--json", "Print JSON")
  .action(async (opts: { store?: string; json?: boolean }) => {
    const storePaths = resolveStorePaths(opts.store || null);
    if (opts.json) {
      printJson(ok({ storeDir: storePaths.root }));
      return;
    }
    // eslint-disable-next-line no-console
    console.log(storePaths.root);
  });

storeCmd
  .command("status")
  .description("Summarize the local store")
  .option("--store <dir>", "Local store directory (default: OS data dir or PLAUD_STORE_DIR)")
  .option("--json", "Print JSON")
  .action(async (opts: { store?: string; json?: boolean }) => {
    try {
      const storePaths = resolveStorePaths(opts.store || null);
      const status = await getStoreStatus(storePaths);
      if (opts.json) {
        printJson(ok(status));
        return;
      }
      // eslint-disable-next-line no-console
      console.log(`${status.recordings} recordings, ${status.snapshots} snapshots, ${status.blobs} blobs`);
      // eslint-disable-next-line no-console
      console.log(status.storeDir);
    } catch (err: any) {
      process.exitCode = 1;
      printJson(fail(makeError(err)));
    }
  });

storeCmd
  .command("verify")
  .description("Verify local store index references")
  .option("--store <dir>", "Local store directory (default: OS data dir or PLAUD_STORE_DIR)")
  .option("--json", "Print JSON")
  .action(async (opts: { store?: string; json?: boolean }) => {
    try {
      const storePaths = resolveStorePaths(opts.store || null);
      const result = await verifyStore(storePaths);
      if (!result.ok) process.exitCode = 1;
      printJson(ok(result));
    } catch (err: any) {
      process.exitCode = 1;
      printJson(fail(makeError(err)));
    }
  });

storeCmd
  .command("clear")
  .description("Delete the local store")
  .option("--store <dir>", "Local store directory (default: OS data dir or PLAUD_STORE_DIR)")
  .option("--yes", "Confirm deletion", false)
  .option("--i-understand-this-deletes-arbitrary-path", "Allow deleting a custom directory without a Plaud store index", false)
  .option("--json", "Print JSON")
  .action(async (opts: { store?: string; yes?: boolean; iUnderstandThisDeletesArbitraryPath?: boolean; json?: boolean }) => {
    if (!opts.yes) {
      process.exitCode = 2;
      printJson(
        fail(
          makeError(null, {
            code: "CONFIRMATION_REQUIRED",
            message: "Pass --yes to delete the local store.",
          }),
        ),
      );
      return;
    }
    try {
      const storePaths = resolveStorePaths(opts.store || null);
      printJson(ok(await clearStore(storePaths, { allowUnsafeMissingIndex: !!opts.iUnderstandThisDeletesArbitraryPath })));
    } catch (err: any) {
      if (err instanceof StoreClearSafetyError) {
        process.exitCode = 2;
        printJson(fail(makeError(err, { code: "VALIDATION", message: err.message })));
        return;
      }
      process.exitCode = 1;
      printJson(fail(makeError(err)));
    }
  });

const accountCmd = program.command("account").description("Account usage: file statistics and transcription quota");

accountCmd
  .command("stats")
  .description("Total files and recorded time, recent activity")
  .option("--daily", "Include the per-day file counts (JSON output only)", false)
  .option("--json", "Print JSON")
  .action(async (opts: { daily?: boolean; json?: boolean }) => {
    const token = await requireToken({ json: !!opts.json });
    if (!token) return;
    try {
      const { getFileStats } = await import("./plaud-api.js");
      const { summarizeFileStats, formatHours } = await import("./account.js");
      const stats = summarizeFileStats(await getFileStats({ token }), { daily: !!opts.daily });
      if (opts.json) {
        printJson(ok(stats));
        return;
      }
      // eslint-disable-next-line no-console
      console.log(`${stats.totalFiles} files over ${stats.totalDays} active days, ${formatHours(stats.totalDurationMs)} recorded (${formatHours(stats.totalTranscribedDurationMs)} transcribed)`);
      if (stats.recent30DaysDailyAvgMs !== null) {
        // eslint-disable-next-line no-console
        console.log(`Last 30 days: ${formatHours(stats.recent30DaysDailyAvgMs)}/day on average` + (stats.previous30DaysDailyAvgMs !== null ? ` (previous 30 days: ${formatHours(stats.previous30DaysDailyAvgMs)})` : ""));
      }
    } catch (err: any) {
      process.exitCode = 1;
      if (opts.json) printJson(fail(makeError(err)));
      else throw err;
    }
  });

accountCmd
  .command("quota")
  .description("Transcription quota (only plans with a limit report one)")
  .option("--json", "Print JSON")
  .action(async (opts: { json?: boolean }) => {
    const token = await requireToken({ json: !!opts.json });
    if (!token) return;
    try {
      const { getTranscriptionQuota } = await import("./plaud-api.js");
      const { summarizeQuota } = await import("./account.js");
      const quota = summarizeQuota(await getTranscriptionQuota({ token }));
      if (opts.json) {
        printJson(ok(quota));
        return;
      }
      // eslint-disable-next-line no-console
      console.log(quota.isStarter ? `Starter plan quota: ${quota.quota ? JSON.stringify(quota.quota) : "no details reported"}` : "No transcription quota limit reported for this plan.");
    } catch (err: any) {
      process.exitCode = 1;
      if (opts.json) printJson(fail(makeError(err)));
      else throw err;
    }
  });

program
  .command("whoami")
  .description("Fetch the current Plaud user profile")
  .option("--json", "Print JSON")
  .option("--raw", "Print raw /user/me response (may include signed URLs)", false)
  .action(async (opts: { json?: boolean; raw?: boolean }) => {
    const { getMe } = await import("./plaud-api.js");
    const token = await resolveAuthToken();
    if (!token) {
      const out = fail(makeError(null, { code: "AUTH_MISSING", message: "No auth token. Run `plaud auth login`." }));
      // eslint-disable-next-line no-console
      console.log(opts.json ? JSON.stringify(out, null, 2) : out.error.message);
      process.exitCode = 2;
      return;
    }
    let me: any;
    if (opts.raw) {
      me = await getMe({ token });
    } else {
      const validation = await validateToken(token, { renewOn401: true });
      if (!validation.ok) {
        const out = fail(makeError(null, { code: "AUTH_INVALID", message: validation.reason || "Token invalid" }));
        // eslint-disable-next-line no-console
        console.log(opts.json ? JSON.stringify(out, null, 2) : out.error.message);
        process.exitCode = 1;
        return;
      }
      me = validation.me;
    }
    if (opts.json) {
      printJson(ok({ me, raw: !!opts.raw }));
      return;
    }
    const label = pickUserLabel(me);
    // eslint-disable-next-line no-console
    console.log(label || "OK");
  });

program
  .command("doctor")
  .description("Run basic checks for auth and API access")
  .option("--warn-days <n>", "Warn when access ends within this many days (default 7 for a renewable session, 14 for a fixed token; 0 = never)", (v) => Number(v))
  .option("--json", "Print JSON")
  .action(async (opts: { json?: boolean; warnDays?: number }) => {
    if (opts.warnDays !== undefined && (!Number.isFinite(opts.warnDays) || opts.warnDays < 0)) {
      const out = fail(makeError(null, { code: "VALIDATION", message: "--warn-days must be a number of days, 0 or more." }));
      // eslint-disable-next-line no-console
      console.log(opts.json ? JSON.stringify(out, null, 2) : out.error.message);
      process.exitCode = 2;
      return;
    }
    const checks: Array<{ name: string; ok: boolean; detail?: string | null; warning?: string }> = [];
    const token = await resolveAuthToken();
    checks.push({ name: "token.present", ok: !!token });

    if (!token) {
      const out = fail(makeError(null, { code: "AUTH_MISSING", message: "No auth token. Run `plaud auth login`." }), { checks });
      // eslint-disable-next-line no-console
      console.log(opts.json ? JSON.stringify(out, null, 2) : out.error.message);
      process.exitCode = 2;
      return;
    }

    // Access ends on a known date: a fixed token's `exp`, or a renewable session's refresh-token `exp`
    // (renewing never moves it). That's the one failure worth seeing coming.
    // Ended fails the check; close to the end passes with a warning.
    // Read after resolveAuthToken, which may have just renewed the saved 24-hour token.
    const cred: SavedCredential = (await currentCredential()).cred ?? { authToken: token };
    const renewable = !!cred.refreshToken;
    const expiry = credentialExpiry(cred, { warnDays: opts.warnDays });
    const expiryCheck: { name: string; ok: boolean; detail: string; warning?: string } = {
      name: "token.expiry",
      ok: expiry.expired !== true,
      detail: describeCredential(cred, expiry),
    };
    const renewHint = renewable
      ? `Run \`plaud auth login --force\` to start a new session, then \`${COPY_HINT}\` for any other machine using it.`
      : "Run `plaud auth login --force`, then copy it to any other machine using it.";
    if (expiry.expiresSoon) {
      // describeExpiry: "expires 2027-03-10 (5 days left)"
      expiryCheck.warning = `${renewable ? "Session ends" : "Token expires"} ${describeExpiry(expiry).replace(/^expires /, "")}. ${renewHint}`;
    }
    checks.push(expiryCheck);

    const validation = await validateToken(token, { renewOn401: true });
    checks.push({ name: "token.valid", ok: validation.ok, detail: validation.ok ? null : validation.reason });

    try {
      const { listRecordings } = await import("./plaud-api.js");
      await listRecordings({ token, includeTrash: false, max: 1, pageSize: 1 });
      checks.push({ name: "api.listRecordings", ok: true });
    } catch (error: any) {
      checks.push({ name: "api.listRecordings", ok: false, detail: error?.message || String(error) });
    }

    const allOk = checks.every((c) => c.ok);
    const out = allOk
      ? ok({ checks, expiry, renewable })
      : fail(makeError(null, { code: "CHECK_FAILED", message: "One or more checks failed" }), { checks, expiry, renewable });
    const lifetime = `${renewable ? "Session" : "Token"} ${describeCredential(cred, expiry)}`;
    const human = allOk
      ? expiry.expiresSoon
        ? `OK, but: ${lifetime}. ${renewHint}`
        : `OK. ${lifetime}.`
      : `Some checks failed: ${checks
          .filter((c) => !c.ok)
          .map((c) => `${c.name}${c.detail ? ` (${c.detail})` : ""}`)
          .join(", ")}`;
    // eslint-disable-next-line no-console
    console.log(opts.json ? JSON.stringify(out, null, 2) : human);
    if (!allOk) process.exitCode = 1;
  });

program.parseAsync(process.argv).catch((err: any) => {
  // eslint-disable-next-line no-console
  console.error(err?.message || err);
  process.exitCode = 1;
});
