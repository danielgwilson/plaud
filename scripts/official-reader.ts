// Staged reader for parity testing only. The external CLI owns its OAuth grant. Never use
// these results as edit sources, or count this path as a working web login.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import lockfile from "proper-lockfile";
import { subjectOf, tokenKind, workspaceIdOf } from "../src/token-info.js";

function check(condition: unknown, message = "Invalid or incomplete official recording response"): asserts condition {
  if (!condition) throw new Error(message);
}

type Run = (...args: string[]) => Promise<string>;
const execute = promisify(execFile);
const idPattern = /^(?:of_|f_)?[a-f0-9]{32}$/;

async function withReader<T>(token: string, action: (run: Run) => Promise<T>): Promise<T> {
  const bin = process.env.PLAUD_OFFICIAL_CLI;
  check(bin && isAbsolute(bin) && bin.endsWith("/@plaud-ai/cli/dist/index.js"), "Official reader is not configured");
  const pkg = JSON.parse(await readFile(join(bin, "../../package.json"), "utf8"));
  check(pkg.name === "@plaud-ai/cli" && pkg.version === "0.3.21", "Unsupported official CLI version");
  const subject = subjectOf(token), workspace = workspaceIdOf(token);
  check(tokenKind(token) === "WT" && subject && workspace, "Cannot verify the expected recording account");

  // The CLI coalesces refreshes within one process. Serialize between processes
  // too, so two simultaneous mirror runs cannot reuse a rotated refresh token.
  const home = homedir();
  const release = await lockfile.lock(join(home, ".plaud"), { stale: 60_000, update: 5_000 });
  let nextRead = 0;
  const run: Run = async (...args) => {
    if (args[0] === "recordings") {
      // The hosted server advertises 60 V2 operations per minute.
      if (nextRead > Date.now()) await delay(nextRead - Date.now());
      nextRead = Date.now() + 1000;
    }
    try {
      const result = await execute(process.execPath, [bin, ...args], {
        env: { HOME: home, NO_COLOR: "1", PLAUD_NO_UPDATE_NOTIFIER: "1", PLAUD_TELEMETRY_DISABLED: "1" },
        timeout: 30_000, maxBuffer: 2 ** 21,
      });
      return result.stdout;
    } catch {
      // Child errors contain command arguments, stderr and sometimes bodies.
      throw new Error("Official recording read failed. Check the separate CLI sign-in and connection.");
    }
  };
  async function verify() {
    // v0.3.21 has no JSON option for me. Reject missing or ambiguous fields.
    const me = await run("me");
    function field(name: string) {
      const lines = me.split(/\r?\n/).map(l => l.trim()).filter(l => l.startsWith(name + ": "));
      return lines.length === 1 ? lines[0].slice(name.length + 2) : "";
    }
    const scopes = field("scope").split(/\s+/);
    check(field("authorization") === "identity" && field("workspace_type") === "personal" &&
      field("id") === subject && field("workspace_id") === workspace &&
      ["files-all", "file-sources", "file-notes"].every(s => scopes.includes(s)),
      "Official reader identity, workspace or access scope does not match");
  }
  try {
    await verify();
    const result = await action(run);
    await verify();
    return result;
  } finally {
    await release();
  }
}

async function read(run: Run, ...args: string[]) {
  const raw = await run("recordings", ...args, "--json");
  let result;
  try { result = JSON.parse(raw); } catch { throw new Error("Invalid official recording JSON"); }
  check(result?.schema_version === "1" && !result.error);
  return result;
}

function advance(page: any, complete: unknown, seen: Set<string>) {
  if (page.next_cursor === null && complete === true) return [];
  const cursor = page.next_cursor;
  check(complete === false && typeof cursor === "string" && /^[\w-]+$/.test(cursor) && !seen.has(cursor));
  seen.add(cursor);
  return ["--cursor", cursor];
}

async function inventory(run: Run, id: string) {
  const { metadata: meta, contents } = await read(run, "get", id);
  check(meta?.file_id === id && meta.space === "personal" && typeof meta.name === "string" &&
    Number.isSafeInteger(meta.duration_ms) && meta.duration_ms >= 0 &&
    Number.isSafeInteger(meta.created_at_ms) && meta.created_at_ms > 0 && Array.isArray(contents));
  function latest(type: string) {
    const matches = (contents as Record<string, any>[]).filter(c => c.content_type === type && c.processing_state !== "failed");
    if (!matches.length) return null;
    check(matches.every(c => typeof c.content_id === "string" && !!c.content_id &&
      typeof c.object_id === "string" && !!c.object_id && typeof c.content_version === "string" && /^\d+$/.test(c.content_version)));
    matches.sort((a, b) => Number(b.content_version) - Number(a.content_version));
    const first = matches[0];
    check(first.content_version !== matches[1]?.content_version);
    if (first.processing_state === "processing") return null;
    check(first.availability === "available");
    return first;
  }
  return { meta, transcript: latest("TRANSCRIPT"), summary: latest("SUMMARY") };
}

async function scan(run: Run, fromMs?: number) {
  const rows = [], ids = new Set<string>(), cursors = new Set<string>();
  const bounds = fromMs === undefined ? [] : ["--start-date", String(fromMs)];
  let next: string[] = [];
  do {
    const page = await read(run, "list", "--limit", "100", ...bounds, ...next);
    const coverage = page.coverage;
    check(Array.isArray(page.recordings) && coverage?.authorization_scope_limited === false &&
      coverage.returned === page.recordings.length && coverage.scanned === coverage.returned &&
      coverage.returned <= 100 && coverage.sort === "created_desc");
    for (const r of page.recordings) {
      check(r.space === "personal" && typeof r.file_id === "string" && idPattern.test(r.file_id) &&
        typeof r.name === "string" && Number.isSafeInteger(r.created_at_ms) && r.created_at_ms > 0 &&
        r.created_at_ms >= (fromMs ?? 0) && Number.isSafeInteger(r.updated_at_ms) && r.updated_at_ms > 0 &&
        Number.isSafeInteger(r.duration_ms) && r.duration_ms >= 0);
      const id = r.file_id.replace(/^of_/, "");
      check(!ids.has(id) && (!rows.length || r.created_at_ms <= rows.at(-1)!.start_time));
      ids.add(id);
      rows.push({ cloudId: r.file_id, id, filename: r.name, start_time: r.created_at_ms,
        edit_time: r.updated_at_ms, version: r.updated_at_ms, duration: r.duration_ms });
    }
    next = advance(page, coverage.complete, cursors);
    check(!next.length || coverage.returned > 0);
  } while (next.length);
  check(rows.length > 0, "Cannot verify empty official listing");
  return rows;
}

export function officialList(token: string, fromMs?: number) {
  return withReader(token, async run => {
    const before = await scan(run, fromMs);
    const rows = [];
    // file_task_status on the list covers other processing too. Only the
    // inventory can tell us whether a transcript is available to the mirror.
    for (const {cloudId, ...row} of before) {
      const { meta, transcript } = await inventory(run, cloudId);
      check(meta.created_at_ms === row.start_time && meta.name === row.filename && meta.duration_ms === row.duration);
      rows.push({ ...row, is_trans: !!transcript });
    }
    // V2 pages explicitly have snapshot_consistent=false.
    check(JSON.stringify(before) === JSON.stringify(await scan(run, fromMs)), "Recording list changed during read");
    return rows;
  });
}

async function content(run: Run, id: string, source: any) {
  const segments = [], cursors = new Set<string>();
  const transcript = source.content_type === "TRANSCRIPT";
  let next: string[] = [], offset = 0, text = "", fingerprint, total;
  do {
    const page = await read(run, "content", id, "--content-id", source.content_id,
      "--expected-version", source.content_version, "--limit", "500", ...next);
    fingerprint ??= page.content_fingerprint;
    total ??= page.total;
    check(page.file_id === id && page.content_type === source.content_type && page.content_id === source.content_id &&
      page.object_id === source.object_id && page.content_version === source.content_version &&
      typeof fingerprint === "string" && !!fingerprint && page.content_fingerprint === fingerprint &&
      page.offset === offset && page.total === total && Number.isSafeInteger(total) &&
      Number.isSafeInteger(page.returned) && page.returned > 0 && page.returned <= total - offset);
    if (transcript) {
      check(Array.isArray(page.items) && page.items.length === page.returned &&
        page.items.every((s: any) => typeof s?.content === "string" && typeof s.speaker === "string" &&
          Number.isFinite(s.start_time) && Number.isFinite(s.end_time)));
      segments.push(...page.items);
    } else {
      check(typeof page.text === "string" && Array.from(page.text).length === page.returned);
      text += page.text;
    }
    offset += page.returned;
    next = advance(page, page.complete, cursors);
    check((offset === total) === !next.length);
  } while (next.length);
  return transcript ? segments : text;
}

export function officialRecording(token: string, id: string) {
  return withReader(token, async run => {
    check(idPattern.test(id));
    const cloudId = id.includes("_") ? id : "of_" + id;
    const before = await inventory(run, cloudId);
    const { meta, transcript, summary } = before;
    check(transcript, "No readable official transcript");
    const trans_result = await content(run, cloudId, transcript);
    const ai_content = summary ? await content(run, cloudId, summary) : "";
    check(JSON.stringify(before) === JSON.stringify(await inventory(run, cloudId)), "Recording changed during read");
    const start = meta.start_at_ms ?? meta.created_at_ms;
    check(Number.isSafeInteger(start) && start > 0);
    // Detail lacks updated_at_ms. Let the mirror use its list marker instead
    // of substituting a revision from a different object.
    return { id, filename: meta.name, start_time: start, end_time: start + meta.duration_ms, duration: meta.duration_ms,
      edit_time: null, version: null, is_trans: true, is_summary: !!summary, is_name_edit: true,
      transcription_failed: false, trans_result, ai_content };
  });
}
