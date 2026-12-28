import { readConfig, writeConfig } from "./config.js";
import { withSessionLock } from "./session-lock.js";
import { exchangeWorkspace } from "./workspace-session.js";
import { subjectOf, tokenExpiry, tokenKind, workspaceIdOf } from "./token-info.js";

const BASE_URL = "https://api.plaud.ai";
const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36";

type PlaudApiError = Error & { status?: number; data?: unknown };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cleanToken(token: string): string {
  return String(token || "")
    .trim()
    .replace(/^bearer\s+/i, "");
}

// The token every API call sends: PLAUD_AUTH_TOKEN if set, else the saved one.
// A saved renewable session gets its 24-hour token renewed here, and again in plaudRequest on a 401.
export async function resolveAuthToken(): Promise<string> {
  if (process.env.PLAUD_AUTH_TOKEN) return cleanToken(process.env.PLAUD_AUTH_TOKEN);
  return await resolveSavedToken();
}

// Allow a three-minute idle polling interval plus network time. v4 can issue
// a new token before expiry. A renewal returning the current token is a no-op.
const RENEW_MARGIN_MS = 5 * 60_000;
const REEXCHANGE_STATUSES = new Set([-419, -420]);
// A failed preflight followed by rejection of the old token in the same
// command must not repeat the whole exchange.
const renewalFailures = new Set<string>();
let renewWarningShown = false;
// Tokens this process already renewed away from, so a long command still holding the old one
// switches to the new one without renewing again on every call.
const renewedFrom = new Map<string, string>();

function warnOnce(message: string): void {
  if (renewWarningShown) return;
  renewWarningShown = true;
  process.stderr.write(`plaud: ${message}\n`);
}

export async function resolveSavedToken(): Promise<string> {
  const config = await readConfig();
  if (!config?.authToken) return "";
  const token = cleanToken(config.authToken);
  if (!config.refreshToken) return token;

  const exp = tokenExpiry(token).expiresAt;
  if (exp && Date.parse(exp) - Date.now() > RENEW_MARGIN_MS) return token;
  if (tokenExpiry(config.refreshToken).expired && !config.sessionCookies?.length) return token;

  try {
    return (await renewSavedSession({ expected: token })).authToken;
  } catch (err: any) {
    renewalFailures.add(token);
    warnOnce(`couldn't renew the saved session (${err?.message || err}). Using the current token.`);
    return token;
  }
}

// plaudRequest got a 401 with `token`. If that token belongs to the saved session, return a newer
// one to retry with (renewing if needed); otherwise null and the 401 stands.
async function tokenAfterRejection(token: string, reexchange = false): Promise<string | null> {
  if (process.env.PLAUD_AUTH_TOKEN) return null;
  const known = renewedFrom.get(token);
  if (known) return known;
  const config = await readConfig();
  if (!config?.authToken || !config.refreshToken) return null;
  const saved = cleanToken(config.authToken);
  const sessionWid = config.workspaceId || workspaceIdOf(config.refreshToken);
  if (saved !== token) {
    // Another command may have renewed in the meantime: use the saved token if it is the same
    // person's token for the same workspace.
    const sameSession =
      tokenKind(token) === "WT" &&
      !!sessionWid &&
      workspaceIdOf(token) === sessionWid &&
      !!subjectOf(token) &&
      subjectOf(token) === subjectOf(saved);
    return sameSession && !tokenExpiry(saved).expired ? saved : null;
  }
  if (renewalFailures.has(token) || ((reexchange || tokenExpiry(config.refreshToken).expired) && !config.sessionCookies?.length)) return null;
  try {
    const next = await renewSavedSession({ expected: token, reexchange });
    if (next.authToken === token) return null;
    renewedFrom.set(token, next.authToken);
    return next.authToken;
  } catch (err: any) {
    warnOnce(`couldn't renew the saved session (${err?.message || err}).`);
    return null;
  }
}

export type RenewResult = {
  authToken: string;
  refreshToken: string;
  workspaceId: string;
  // written: saved. unchanged: Plaud handed back the same tokens. superseded: a login or logout
  // happened meanwhile, so nothing was written over it. failed: couldn't write the config.
  saved: "written" | "unchanged" | "superseded" | "failed";
  saveError?: string;
  exchanged?: boolean;
};

// One renewal at a time per process: concurrent calls that all got a 401 share it.
let renewInFlight: Promise<RenewResult> | null = null;

// Ask Plaud for a 24-hour token with the saved refresh token, and save it if it changed.
// Returns the new tokens even when saving fails, so the command can still use them.
export function renewSavedSession(options: { expected?: string; reexchange?: boolean } = {}): Promise<RenewResult> {
  renewInFlight ??= withSessionLock(() => renewOnce(options)).finally(() => {
    renewInFlight = null;
  });
  return renewInFlight;
}

async function renewOnce({ expected, reexchange }: { expected?: string; reexchange?: boolean }): Promise<RenewResult> {
  const config = await readConfig();
  if (!config?.refreshToken) throw new Error("The saved sign-in can't renew (no refresh token). Run `plaud auth login`.");
  const used = config.refreshToken;
  const current = cleanToken(config.authToken ?? "");
  if (expected && expected !== current) {
    if (!subjectOf(expected) || !workspaceIdOf(expected) || subjectOf(expected) !== subjectOf(current) ||
        workspaceIdOf(expected) !== workspaceIdOf(current) || tokenExpiry(current).expired !== false) {
      throw new Error("The signed-in account changed during renewal");
    }
    return { authToken: current, refreshToken: used, workspaceId: workspaceIdOf(current)!, saved: "unchanged" };
  }
  let exchanged = false;
  const exchange = async () => {
    const next = await exchangeWorkspace(config);
    exchanged = true;
    return next;
  };
  const next = reexchange || tokenExpiry(used).expired
    ? await exchange()
    : await refreshWorkspaceToken({ refreshToken: used, workspaceId: config.workspaceId }).catch(error => {
        if (!config.sessionCookies?.length || error.status !== 401) throw error;
        return exchange();
      });
  const result = { authToken: next.authToken, refreshToken: next.refreshToken, workspaceId: next.workspaceId, exchanged };
  if (!exchanged && next.authToken === current && next.refreshToken === used) return { ...result, saved: "unchanged" };
  try {
    // Re-read: a login or logout may have happened while this waited on the network.
    // Only write over the session this renewal started from.
    const latest = await readConfig();
    if (latest?.refreshToken !== used || latest.authToken !== config.authToken) return { ...result, saved: "superseded" };
    await writeConfig({ ...latest, ...next });
    return { ...result, saved: "written" };
  } catch (err: any) {
    const saveError = String(err?.message || err);
    warnOnce(`renewed the session but couldn't save it (${saveError}); this command still uses the new token.`);
    return { ...result, saved: "failed", saveError };
  }
}

// POST /user-app/auth/workspace/refresh/<workspaceId> with the refresh token as the bearer.
// The refresh token's end date never moves, so a session lasts until that date however often
// it's renewed.
export async function refreshWorkspaceToken({
  refreshToken,
  workspaceId,
}: {
  refreshToken: string;
  workspaceId?: string;
}): Promise<{ authToken: string; refreshToken: string; workspaceId: string }> {
  const wid = workspaceId || workspaceIdOf(refreshToken);
  if (!wid) throw new Error("The refresh token has no workspace id");
  const res = await plaudRequest({
    token: refreshToken,
    endpoint: `/user-app/auth/workspace/refresh/${encodeURIComponent(wid)}`,
    method: "POST",
    body: {},
    timeoutMs: 15_000,
    retries: 2,
    renewOn401: false,
    // Spelled the way the web app sends it.
    headers: { authorization: `Bearer ${cleanToken(refreshToken)}`, "X-Scope-Type": "workspace", "X-Scope-Id": wid },
  });
  const data = res?.data;
  const authToken = data?.workspace_token ?? data?.access_token;
  if (res?.status !== 0 || typeof authToken !== "string" || !authToken) {
    const error = new Error(`Plaud refused to renew the session${res?.msg ? ` (${res.msg})` : ""}`) as PlaudApiError;
    // Only a known "session over" answer means signing in again; anything else may pass.
    if (REEXCHANGE_STATUSES.has(res?.status) || res?.status === -401) error.status = 401;
    error.data = { status: res?.status ?? null, msg: res?.msg ?? null };
    throw error;
  }
  return {
    authToken: cleanToken(authToken),
    refreshToken: typeof data.refresh_token === "string" && data.refresh_token ? cleanToken(data.refresh_token) : refreshToken,
    workspaceId: typeof data.workspace_id === "string" && data.workspace_id ? data.workspace_id : wid,
  };
}


async function readJsonOrThrow(response: Response): Promise<any> {
  let data: any;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (response.ok) return data;

  const detail =
    (data && typeof data === "object" && (data.detail || data.msg || data.message)) || "";
  const message = detail ? String(detail) : `HTTP ${response.status} ${response.statusText}`;
  const error = new Error(message) as PlaudApiError;
  error.status = response.status;
  error.data = data;
  throw error;
}

export async function plaudRequest({
  token,
  endpoint,
  method = "GET",
  body,
  timeoutMs = 30_000,
  retries = 4,
  headers: extraHeaders,
  renewOn401 = true,
}: {
  token: string;
  endpoint: string;
  method?: string;
  body?: unknown;
  timeoutMs?: number;
  retries?: number;
  headers?: Record<string, string>;
  // On a 401 with the saved session's token, renew it and retry once.
  renewOn401?: boolean;
}): Promise<any> {
  let renewTried = false;
  const url = `${BASE_URL}${endpoint}`;
  const headers: Record<string, string> = {
    accept: "application/json, text/plain, */*",
    "accept-language": "en-US,en;q=0.9",
    "app-platform": "web",
    authorization: `bearer ${cleanToken(token)}`,
    "content-type": "application/json",
    dnt: "1",
    "edit-from": "web",
    origin: "https://app.plaud.ai",
    referer: "https://app.plaud.ai/",
    "user-agent": BROWSER_USER_AGENT,
    ...extraHeaders,
  };

  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      const result = await readJsonOrThrow(response);
      // v4 also reports expired credentials inside a successful HTTP response.
      // Keep the refresh endpoint's own status for refreshWorkspaceToken.
      if ((result?.status === -419 || result?.status === -420) && !endpoint.startsWith("/user-app/auth/workspace/refresh/")) {
        const error: PlaudApiError = new Error("Workspace session expired. Run `plaud auth login --force`.");
        error.data = { status: result.status };
        throw error;
      }
      return result;
    } catch (error: any) {
      const status = error?.status as number | undefined;
      if ((status === 401 || REEXCHANGE_STATUSES.has(error?.data?.status)) && renewOn401 && !renewTried) {
        renewTried = true;
        const fresh = await tokenAfterRejection(cleanToken(token), error?.data?.status === -420);
        if (fresh) {
          headers.authorization = `bearer ${fresh}`;
          attempt--;
          continue;
        }
      }
      const isLast = attempt === retries;
      const transient =
        error?.name === "AbortError" ||
        status === 429 ||
        (typeof status === "number" && status >= 500);

      if (isLast || !transient) throw error;

      const backoffMs = Math.min(10_000, 500 * 2 ** attempt);
      await sleep(backoffMs);
    } finally {
      clearTimeout(timeout);
    }
  }

  // unreachable
  throw new Error("Request failed");
}

// renewOn401: false checks exactly the token given (login checking a new token must never pass
// because the saved session renewed itself).
export async function getMe({ token, renewOn401 = true }: { token: string; renewOn401?: boolean }): Promise<any> {
  return await plaudRequest({ token, endpoint: "/user/me", timeoutMs: 15_000, retries: 1, renewOn401 });
}

export async function getRecordingTempUrls({ token, id }: { token: string; id: string }): Promise<any> {
  if (!id) throw new Error("Missing recording id");
  const res = await plaudRequest({ token, endpoint: `/file/temp-url/${encodeURIComponent(String(id))}` });
  if (res?.status !== MIGRATED) return res;
  const detail = await v4Detail(token, id);
  const audio = detail?.objects.find((o: any) => o.object_type === "AUDIO");
  if (!audio) throw new Error("Recording audio unavailable");
  const url = contentUrl(audio);
  return { temp_url: url, temp_url_opus: url };
}

// The server explicitly directs migrated accounts to the v4 reader. Keep v3 for everyone else.
const MIGRATED = -1800907;
const V4 = "/file-app/v4";

async function v4Detail(token: string, id: string) {
  const fileId = /^[a-f0-9]{32}$/i.test(id) ? "of_" + id : id;
  const res = await plaudRequest({ token, endpoint: V4 + "/files/detail/" + encodeURIComponent(fileId) });
  if (res?.status === -1800311) return null;
  assertApiOk(res);
  if (res.data?.meta?.file_id !== fileId || !Array.isArray(res.data.objects)) throw new Error("Invalid v4 recording detail");
  return res.data;
}

function contentUrl(object: any): string {
  const url = new URL(object.content_url);
  if (url.protocol !== "https:" || !url.hostname.endsWith(".amazonaws.com") || !url.hostname.includes(".s3")) {
    throw new Error("Unexpected recording storage host");
  }
  return url.href;
}

async function readContent(object: any) {
  // Signed storage URLs need no workspace authorization. Never include them in recording JSON.
  const response = await fetch(contentUrl(object), { redirect: "error", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error("Recording content HTTP " + response.status);
  return response.text();
}

// Keep the object revisions from the read that produced the edit. They must never
// be replaced with fresh revisions after the user has edited a stale copy.
const revisions = new WeakMap<object, { fileId: string; transcript: any; summary: any }>();

async function readV4(token: string, id: string) {
  const detail = await v4Detail(token, id);
  if (!detail) return null;
  const { meta, node, objects } = detail;
  const latest = (type: string) => objects.filter((o: any) => o.object_type === type && o.content_url && !(o.task_status < 0))
    .sort((a: any, b: any) => b.version_ms - a.version_ms)[0];
  const transcript = latest("TRANSCRIPT");
  const summary = latest("SUMMARY");
  const [text, markdown] = await Promise.all([transcript ? readContent(transcript) : "[]", summary ? readContent(summary) : ""]);
  const segments = JSON.parse(text);
  if (!Array.isArray(segments)) throw new Error("Unexpected v4 transcript format");
  const start = meta.start_time ?? node.created_at_show;
  const recording = {
    id, filename: node.name, start_time: start, end_time: start + meta.duration, duration: meta.duration,
    edit_time: node.updated_at_show, version: node.updated_at_show ?? meta.version_ms, is_trans: !!transcript, is_summary: !!summary,
    is_name_edit: node.is_name_edit === 0 || node.is_name_edit === false ? false : true,
    transcription_failed: !transcript && objects.some((o: any) => o.object_type === "TRANSCRIPT" && o.task_status < 0),
    trans_result: segments, ai_content: markdown,
  };
  revisions.set(recording, { fileId: meta.file_id, transcript, summary });
  return recording;
}

// Retain the next cursor for consecutive pages in the same command. A standalone --skip
// must walk from the beginning because the server only accepts opaque cursors.
let continuation: { workspace: string; sort: string; offset: number; cursor: string } | undefined;
async function v4Page(token: string, includeTrash: boolean, sortBy: string, isDesc: boolean, skip: number, limit: number) {
  if (includeTrash) throw new Error("The v4 recordings list does not include trash");
  const sort = new URLSearchParams({ sort_by: sortBy === "edit_time" ? "updated" : "created", sort_order: isDesc ? "desc" : "asc" }).toString();
  const workspace = workspaceIdOf(token);
  const previous = workspace && continuation?.workspace === workspace && continuation.sort === sort && continuation.offset === skip ? continuation : undefined;
  let cursor = previous?.cursor;
  let offset = previous?.offset ?? 0;
  const rows: any[] = [];
  while (rows.length < limit) {
    const query = new URLSearchParams(sort);
    query.set("page_size", String(Math.min(100, skip + limit - offset)));
    if (cursor) query.set("cursor", cursor);
    const res = await plaudRequest({ token, endpoint: V4 + "/recordings/all?" + query });
    assertApiOk(res);
    if (!Array.isArray(res.data?.items)) throw new Error("Invalid v4 recordings page");
    for (const item of res.data.items) {
      if (offset++ < skip) continue;
      // Migrated files keep their original identity in existing exports and write ledgers.
      const id = String(item.file_id).replace(/^of_(?=[a-f0-9]{32}$)/i, "");
      rows.push({ id, filename: item.name, start_time: item.created_at_show_ms,
        edit_time: item.updated_at_show_ms, duration: item.duration_ms, version: item.updated_at_show_ms ?? item.version_ms,
        is_trans: item.file_transcription_status === 1 });
    }
    if (!res.data.next_cursor || !res.data.items.length) break;
    if (cursor === res.data.next_cursor) throw new Error("Repeated v4 recordings cursor");
    cursor = res.data.next_cursor;
    if (workspace && cursor) continuation = { workspace, sort, offset, cursor };
  }
  return rows;
}

function parseFileListResponse(listResponse: any): any[] {
  if (!listResponse || typeof listResponse !== "object") return [];

  if (listResponse.detail && String(listResponse.detail).toLowerCase().includes("token")) {
    throw new Error("Auth token expired/invalid. Run `plaud auth login`.");
  }

  if (listResponse.status !== undefined && listResponse.status !== 0) {
    throw new Error(listResponse.msg || listResponse.message || "API error");
  }

  const candidates = [
    listResponse.data_file_list,
    listResponse.files,
    listResponse.data,
    listResponse.dataFileList,
    listResponse.list,
    listResponse.file_list,
    listResponse.items,
    listResponse.records,
  ];

  for (const c of candidates) {
    if (Array.isArray(c)) return c;
  }

  return [];
}

export async function listRecordings({
  token,
  includeTrash = false,
  sortBy = "start_time",
  isDesc = true,
  pageSize = 200,
  max = Infinity,
}: {
  token: string;
  includeTrash?: boolean;
  sortBy?: string;
  isDesc?: boolean;
  pageSize?: number;
  max?: number;
}): Promise<any[]> {
  const isTrash = includeTrash ? 2 : 0;
  const recordings: any[] = [];
  let skip = 0;

  while (recordings.length < max) {
    const limit = Math.min(pageSize, max - recordings.length);
    const res = await plaudRequest({
      token,
      endpoint: `/file/simple/web?skip=${skip}&limit=${limit}&is_trash=${isTrash}&sort_by=${encodeURIComponent(
        String(sortBy || "start_time"),
      )}&is_desc=${isDesc ? "true" : "false"}`,
    });
    const batch = res?.status === MIGRATED ? await v4Page(token, includeTrash, sortBy, isDesc, skip, limit) : parseFileListResponse(res);
    if (batch.length === 0) break;
    recordings.push(...batch);
    skip += batch.length;
    if (batch.length < limit) break;
  }

  return recordings;
}

export async function listRecordingsPage({
  token,
  includeTrash = false,
  sortBy = "start_time",
  isDesc = true,
  skip = 0,
  limit = 25,
}: {
  token: string;
  includeTrash?: boolean;
  sortBy?: string;
  isDesc?: boolean;
  skip?: number;
  limit?: number;
}): Promise<any[]> {
  const isTrash = includeTrash ? 2 : 0;
  const res = await plaudRequest({
    token,
    endpoint: `/file/simple/web?skip=${Number(skip || 0)}&limit=${Number(limit || 0)}&is_trash=${isTrash}&sort_by=${encodeURIComponent(
      String(sortBy || "start_time"),
    )}&is_desc=${isDesc ? "true" : "false"}`,
  });
  if (res?.status === MIGRATED) return v4Page(token, includeTrash, sortBy, isDesc, skip, limit);
  return parseFileListResponse(res);
}

export async function getRecordingDetailsBatch({ token, ids }: { token: string; ids: string[] }): Promise<any[]> {
  if (!Array.isArray(ids) || ids.length === 0) return [];
  const res = await plaudRequest({
    token,
    endpoint: "/file/list?support_mul_summ=true",
    method: "POST",
    body: ids,
  });

  if (res?.status === MIGRATED) {
    const results = [];
    for (const id of ids) {
      const row = await readV4(token, id);
      if (row) results.push(row);
    }
    return results;
  }
  if (res?.status === 0 && Array.isArray(res?.data_file_list)) return res.data_file_list;
  return [];
}

function assertApiOk(res: any): void {
  if (!res || typeof res !== "object") throw new Error("API error");
  if (typeof (res as any).status === "number" && (res as any).status !== 0) {
    throw new Error((res as any).msg || (res as any).message || "API error");
  }
}

export async function trashFiles({ token, ids }: { token: string; ids: string[] }): Promise<any> {
  if (!Array.isArray(ids) || ids.length === 0) throw new Error("Missing file id(s)");
  const res = await plaudRequest({ token, endpoint: "/file/trash/", method: "POST", body: ids });
  assertApiOk(res);
  return res;
}

export async function untrashFiles({ token, ids }: { token: string; ids: string[] }): Promise<any> {
  if (!Array.isArray(ids) || ids.length === 0) throw new Error("Missing file id(s)");
  const res = await plaudRequest({ token, endpoint: "/file/untrash/", method: "POST", body: ids });
  assertApiOk(res);
  return res;
}

export type PlaudTag = { id: string; name: string; icon?: string; color?: string };

function parseTagListResponse(res: any): PlaudTag[] {
  assertApiOk(res);
  const list = res?.data_filetag_list;
  if (Array.isArray(list)) return list as PlaudTag[];
  const nested = res?.data?.data_filetag_list || res?.data?.list || res?.data?.items;
  if (Array.isArray(nested)) return nested as PlaudTag[];
  return [];
}

export async function listTags({ token }: { token: string }): Promise<PlaudTag[]> {
  const res = await plaudRequest({ token, endpoint: "/filetag/" });
  return parseTagListResponse(res);
}

export async function updateTags({
  token,
  fileIds,
  filetagId,
}: {
  token: string;
  fileIds: string[];
  filetagId: string;
}): Promise<any> {
  if (!Array.isArray(fileIds) || fileIds.length === 0) throw new Error("Missing file id(s)");
  const res = await plaudRequest({
    token,
    endpoint: "/file/update-tags",
    method: "POST",
    body: { file_id_list: fileIds, filetag_id: String(filetagId ?? "") },
  });
  assertApiOk(res);
  return res;
}

export async function triggerTransSumm({
  token,
  fileId,
  payload,
}: {
  token: string;
  fileId: string;
  payload: Record<string, unknown>;
}): Promise<any> {
  if (!fileId) throw new Error("Missing file id");
  const res = await plaudRequest({
    token,
    endpoint: `/ai/transsumm/${encodeURIComponent(String(fileId))}`,
    method: "POST",
    body: payload,
  });
  assertApiOk(res);
  return res;
}

export type PlaudRunningTask = {
  file_id: string;
  task_id: string;
  task_status: number;
  task_type: string;
  sum_type?: string;
  sum_type_type?: string;
  [k: string]: unknown;
};

export async function listRunningTasks({ token }: { token: string }): Promise<PlaudRunningTask[]> {
  const res = await plaudRequest({ token, endpoint: "/ai/file-task-status" });
  assertApiOk(res);
  const list = res?.data?.file_status_list;
  return Array.isArray(list) ? (list as PlaudRunningTask[]) : [];
}

export async function patchFile({
  token,
  fileId,
  body,
  source,
}: {
  token: string;
  fileId: string;
  body: Record<string, unknown>;
  source?: object;
}): Promise<any> {
  if (!fileId) throw new Error("Missing file id");
  const revision = source && revisions.get(source);
  if (revision) {
    if (revision.fileId !== fileId && revision.fileId !== "of_" + fileId) throw new Error("Recording changed");
    const updates = [];
    if (Array.isArray(body.trans_result)) updates.push({ object: revision.transcript, content: JSON.stringify(body.trans_result), speaker: true });
    if (typeof body.ai_content === "string") updates.push({ object: revision.summary, content: body.ai_content, speaker: false });
    if (!updates.length || updates.some(({ object }) => !object?.object_id || !object.content_id || !Number.isSafeInteger(object.version_ms))) {
      throw new Error("Missing v4 object revision. Read the recording again.");
    }
    let saved = 0;
    for (const { object, content, speaker } of updates) {
      try {
        const res = await plaudRequest({
          token, method: "PATCH", retries: 0,
          endpoint: V4 + "/files/update/content/" + encodeURIComponent(revision.fileId) + "?await_remote_version=true",
          body: { object_id: object.object_id, content_id: object.content_id, origin_version: object.version_ms,
            content, ...(speaker ? { has_replaced_speaker: true } : {}) },
        });
        assertApiOk(res);
        if (!Number.isSafeInteger(res.data?.version_ms)) throw new Error("Unconfirmed recording update. Read the recording again.");
        saved++;
      } catch (err) {
        if (saved) throw new Error("Transcript saved, summary update failed. Read the recording again.", { cause: err });
        throw err;
      }
    }
    return { status: 0 };
  }
  const res = await plaudRequest({
    token,
    endpoint: `/file/${encodeURIComponent(String(fileId))}`,
    method: "PATCH",
    body,
  });
  assertApiOk(res);
  return res;
}

export async function renameFile({ token, fileId, body, generatedTitle }: {
  token: string; fileId: string; body: Record<string, unknown>; generatedTitle?: string;
}): Promise<any> {
  if (!/^o?f_[a-f0-9]{32}$/i.test(fileId) && generatedTitle === undefined) {
    const res = await plaudRequest({ token, endpoint: "/file/" + encodeURIComponent(fileId), method: "PATCH", body });
    if (res?.status !== MIGRATED) {
      assertApiOk(res);
      return res;
    }
  }
  {
    const node = (await v4Detail(token, fileId))?.node;
    if (!node?.node_id || !Number.isSafeInteger(node.version_ms)) throw new Error("Missing recording node revision");
    if (generatedTitle !== undefined && (node.name !== generatedTitle || ![0, false].includes(node.is_name_edit))) {
      throw new Error("Title changed or was manually edited");
    }
    const res = await plaudRequest({
      token, method: "PATCH", retries: 0, endpoint: V4 + "/nodes/rename/" + encodeURIComponent(node.node_id),
      body: { name: body.filename, origin_version: node.version_ms },
    });
    assertApiOk(res);
    return { status: 0 };
  }
}

export async function listNotes({ token, fileId }: { token: string; fileId: string }): Promise<any[]> {
  if (!fileId) throw new Error("Missing file id");
  const res = await plaudRequest({ token, endpoint: "/ai/query_note", headers: { "file-id": fileId } });
  assertApiOk(res);
  return Array.isArray(res?.data) ? res.data : [];
}

export async function updateNote({ token, body }: { token: string; body: Record<string, unknown> }): Promise<any> {
  const res = await plaudRequest({ token, endpoint: "/ai/update_note_info", method: "POST", body, retries: 1 });
  assertApiOk(res);
  return res;
}

export async function deleteNote({ token, body }: { token: string; body: Record<string, unknown> }): Promise<any> {
  const res = await plaudRequest({ token, endpoint: "/ai/del_note_info", method: "POST", body, retries: 1 });
  assertApiOk(res);
  return res;
}

// The API reports a duplicate folder name as status -2, either in a 200 body or as an HTTP error.
const isDuplicateFolder = (x: any) => x?.status === -2 || x?.data?.status === -2;

export class FolderDuplicateError extends Error {
  constructor() {
    super("A folder with that name already exists.");
    this.name = "FolderDuplicateError";
  }
}

async function folderWrite(req: Parameters<typeof plaudRequest>[0]): Promise<any> {
  let res: any;
  try {
    res = await plaudRequest(req);
  } catch (err: any) {
    if (isDuplicateFolder(err)) throw new FolderDuplicateError();
    throw err;
  }
  if (isDuplicateFolder(res)) throw new FolderDuplicateError();
  assertApiOk(res);
  return res;
}

export async function createFolder({ token, body }: { token: string; body: { name: string; icon: string; color: string } }): Promise<PlaudTag> {
  const res = await folderWrite({ token, endpoint: "/filetag/", method: "POST", body, retries: 0 });
  const tag = res?.data_filetag;
  if (!tag?.id) throw new Error("Plaud did not return the new folder.");
  return tag as PlaudTag;
}

export async function updateFolder({ token, id, body }: { token: string; id: string; body: { name: string; icon: string; color: string } }): Promise<any> {
  return await folderWrite({ token, endpoint: `/filetag/${encodeURIComponent(id)}`, method: "PATCH", body, retries: 1 });
}

/** Files (not already in the trash) that sit in a folder. Deleting the folder sends these to the trash. */
export async function listFilesInFolder({ token, id }: { token: string; id: string }): Promise<Array<{ id: string; name: string }>> {
  const files = await listRecordings({ token });
  return files
    .filter((f: any) => Array.isArray(f?.filetag_id_list) && f.filetag_id_list.map(String).includes(String(id)))
    .map((f: any) => ({ id: String(f.id), name: String(f.filename || "") }));
}

export class FolderDeleteUncertainError extends Error {
  constructor(detail: string) {
    super(`Plaud did not confirm the deletion (${detail}), and the folder list could not settle it. Run \`plaud files tags list\` to check.`);
    this.name = "FolderDeleteUncertainError";
  }
}

/** One DELETE, never retried: a retry after a lost reply would say "not found" for a delete that worked. */
export async function deleteFolder({ token, id }: { token: string; id: string }): Promise<any> {
  try {
    const res = await plaudRequest({ token, endpoint: `/filetag/${encodeURIComponent(id)}`, method: "DELETE", retries: 0 });
    assertApiOk(res);
    return res;
  } catch (err: any) {
    // The reply may have been lost after the delete went through. The folder list is the source of truth.
    let remaining: PlaudTag[];
    try {
      remaining = await listTags({ token });
    } catch {
      throw new FolderDeleteUncertainError(err?.message || "request failed");
    }
    if (!remaining.some((t) => String(t.id) === String(id))) return { status: 0, msg: "folder already gone" };
    throw err;
  }
}

export async function getFileStats({ token }: { token: string }): Promise<any> {
  const res = await plaudRequest({ token, endpoint: "/user/stat/file" });
  assertApiOk(res);
  return res;
}

/**
 * The endpoint requires a `notification` type (the web app sends "popup" or "tag" and then POSTs
 * /user/stat/transcription/quota/notification to record it). We only read: no POST, so no notification state changes.
 */
export async function getTranscriptionQuota({ token }: { token: string }): Promise<any> {
  const res = await plaudRequest({ token, endpoint: "/user/stat/transcription/quota?notification=tag" });
  assertApiOk(res);
  return res;
}

/** Like getRecordingDetailsBatch, but an error reply or unexpected shape throws instead of reading as "no files". */
export async function getRecordingDetailsStrict({ token, ids }: { token: string; ids: string[] }): Promise<any[]> {
  const res = await plaudRequest({ token, endpoint: "/file/list?support_mul_summ=true", method: "POST", body: ids });
  assertApiOk(res);
  if (!Array.isArray(res?.data_file_list)) throw new Error("Plaud returned an unexpected file lookup response.");
  return res.data_file_list;
}

/**
 * Permanent deletion (DELETE /file/ with the ids as the body). The server does NOT check that a file is in the
 * trash: a raw call deletes an active file too (checked live on a throwaway clip). The trash check is the CLI's
 * (src/delete.ts). Sent once, never retried: a retry after a lost reply would only report "not found". The caller
 * checks the result by re-reading the files.
 */
export async function deleteFilesPermanently({ token, ids }: { token: string; ids: string[] }): Promise<any> {
  if (!Array.isArray(ids) || ids.length === 0) throw new Error("Missing file id(s)");
  const res = await plaudRequest({ token, endpoint: "/file/", method: "DELETE", body: ids, retries: 0 });
  assertApiOk(res);
  return res;
}

// ---- Sharing (see src/share.ts) ----

const SHARE_NOT_FOUND = 40400;

async function shareCall(token: string, endpoint: string, body: unknown): Promise<any> {
  // Never retried: a retried create could email twice or mint a second link.
  const res = await plaudRequest({ token, endpoint, method: "POST", body, retries: 0 });
  if (res && typeof res.status === "number" && res.status !== 0) {
    const err = new Error(res.msg || "Share request failed") as PlaudApiError;
    err.status = res.status === SHARE_NOT_FOUND ? 404 : 400;
    err.data = res;
    throw err;
  }
  return res?.data ?? null;
}

/** Returns null when the file has no such share (Plaud answers status 40400). */
async function shareGet(token: string, endpoint: string, fileId: string): Promise<any | null> {
  try {
    return await shareCall(token, endpoint, { object_id: fileId, object_type: "file" });
  } catch (err: any) {
    if (err?.data?.status === SHARE_NOT_FOUND) return null;
    throw err;
  }
}

export const getPublicShare = ({ token, fileId }: { token: string; fileId: string }) => shareGet(token, "/share/public/get", fileId);
export const getPrivateShare = ({ token, fileId }: { token: string; fileId: string }) => shareGet(token, "/share/private/get", fileId);
export const createPublicShare = ({ token, body }: { token: string; body: unknown }) => shareCall(token, "/share/public/create", body);
export const createPrivateShare = ({ token, body }: { token: string; body: unknown }) => shareCall(token, "/share/private/create", body);
export const setPublicShareExpiry = ({ token, fileId, expireAt }: { token: string; fileId: string; expireAt: string }) =>
  shareCall(token, "/share/public/update", { object_id: fileId, object_type: "file", expire_at: expireAt });
export const deletePublicShare = ({ token, fileId }: { token: string; fileId: string }) =>
  shareCall(token, "/share/public/delete", { object_id: fileId, object_type: "file" });
export const removePrivateRecipient = ({ token, fileId, recipientId }: { token: string; fileId: string; recipientId: string }) =>
  shareCall(token, "/share/private/remove-recipient", { object_id: fileId, object_type: "file", recipient_id: recipientId });
