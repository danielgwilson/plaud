import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { officialList, officialRecording } from "../scripts/official-reader.js";

const encoded = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const token = [encoded({typ: "WT"}), encoded({sub: "user", wid: "home"}), "fake"].join(".");
const id = "a".repeat(32), cloud = "of_" + id, newer = "f_" + "b".repeat(32);
const account = "User Info:\n  id: user\n  workspace_id: home\n  workspace_type: personal\n" +
  "  scope: files-all file-sources file-notes\n  authorization: identity";

// Exercise the real process boundary with only an isolated synthetic home,
// refusing unexpected flags, web credentials, alternate commands and extra reads.
async function fixture(t: TestContext, steps: [string, unknown][]) {
  const home = await mkdtemp(join(tmpdir(), "reader-fixture-"));
  const keys = ["HOME", "PLAUD_OFFICIAL_CLI", "PLAUD_AUTH_TOKEN"];
  const env = keys.map(k => process.env[k]);
  t.after(async () => {
    keys.forEach((key, i) => {
      if (env[i] === undefined) delete process.env[key];
      else process.env[key] = env[i];
    });
    await rm(home, { force: true, recursive: true });
  });
  const pkg = join(home, "node_modules", "@plaud-ai", "cli");
  await mkdir(join(pkg, "dist"), { recursive: true });
  await mkdir(join(home, ".plaud"));
  const bin = join(pkg, "dist/index.js");
  await writeFile(join(pkg, "package.json"), JSON.stringify({name: "@plaud-ai/cli", version: "0.3.21"}));
  await writeFile(join(home, "steps"), JSON.stringify(steps));
  await writeFile(bin, `
    const fs = require("node:fs");
    const path = process.env.HOME + "/steps";
    const steps = JSON.parse(fs.readFileSync(path));
    const [command, reply] = steps.shift();
    if (process.env.PLAUD_AUTH_TOKEN || command !== process.argv.slice(2).join(" ")) process.exit(2);
    fs.writeFileSync(path, JSON.stringify(steps));
    console.log(typeof reply === "string" ? reply : JSON.stringify({ schema_version: "1", ...reply }));
  `);
  process.env.HOME = home;
  process.env.PLAUD_OFFICIAL_CLI = bin;
  process.env.PLAUD_AUTH_TOKEN = "never-passed";
}

const row = { space: "personal", file_id: cloud, name: "Test", duration_ms: 3000, created_at_ms: 200,
  updated_at_ms: 901, file_task_status: 1 };
const page = { recordings: [row], next_cursor: null, coverage: {
  authorization_scope_limited: false, returned: 1, scanned: 1, complete: true, sort: "created_desc",
} };
const inventory = { metadata: row, contents: [
  {content_type: "TRANSCRIPT", object_id: "t", content_id: "words", content_version: "2", availability: "available"},
  {content_type: "SUMMARY", object_id: "s", content_id: "notes", content_version: "4", availability: "available"},
] };
const list = "recordings list --limit 100 --start-date 100 --json";
const get = "recordings get " + cloud + " --json";
const read = "recordings content " + cloud + " --content-id words --expected-version 2 --limit 500";
const segment = {speaker: "Voice A", content: "Hello", start_time: 10, end_time: 20};
const first = { ...inventory.contents[0], file_id: cloud, content_fingerprint: "one", items: [segment],
  returned: 1, total: 2, offset: 0, next_cursor: "next", complete: false };
const last = { ...first, offset: 1, next_cursor: null, complete: true };

test("mirror paginates twice and confirms the transcript independently of file task status", async t => {
  const start = { ...page, recordings: [{...row, file_id: newer}], next_cursor: "next",
    coverage: {...page.coverage, complete: false} };
  const scan: [string, unknown][] = [[list, start], [list.replace("--json", "--cursor next --json"), page]];
  await fixture(t, [["me", account], ...scan, ["recordings get " + newer + " --json",
    {metadata: start.recordings[0], contents: []}], [get, inventory], ...scan, ["me", account]]);
  const rows = await officialList(token, 100);
  assert.deepEqual(rows.map(r => [r.id, r.is_trans, r.edit_time, r.version]),
    [[newer, false, 901, 901], [id, true, 901, 901]]);
});

test("read joins version-bound segments and summary and protects titles", async t => {
  await fixture(t, [["me", account], [get, inventory], [read + " --json", first], [read + " --cursor next --json", last],
    [read.replace("words", "notes").replace("version 2", "version 4") + " --json",
      { ...inventory.contents[1], file_id: cloud, content_fingerprint: "two", text: "Hi",
        total: 2, offset: 0, returned: 2, next_cursor: null, complete: true }], [get, inventory], ["me", account]]);
  const result = await officialRecording(token, id);
  assert.deepEqual(result.trans_result, [segment, segment]);
  assert.equal(result.ai_content, "Hi");
  assert.equal(result.is_name_edit, true);
  assert.equal(result.id, id);
});

test("a different account cannot supply records", async t => {
  await fixture(t, [["me", account.replace("id: user", "id: other")]]);
  await assert.rejects(officialList(token), /identity/);
});

test("an account switch during a scan discards all rows", async t => {
  await fixture(t, [["me", account], [list, page], [get, inventory], [list, page],
    ["me", account.replace("workspace_id: home", "workspace_id: other")]]);
  await assert.rejects(officialList(token, 100), /identity/);
});

test("limited grants do not pass as a complete mirror", async t => {
  await fixture(t, [["me", account], [list, {...page, coverage: {...page.coverage, authorization_scope_limited: true}}]]);
  await assert.rejects(officialList(token, 100), /incomplete/);
});

test("unstable snapshots cannot advance mirror state", async t => {
  await fixture(t, [["me", account], [list, page], [get, inventory], [list, {...page, recordings: [{...row, updated_at_ms: 902}]}]]);
  await assert.rejects(officialList(token, 100), /changed/);
});

test("pages from different versions cannot be joined", async t => {
  await fixture(t, [["me", account], [get, inventory], [read + " --json", first],
    [read + " --cursor next --json", {...last, content_fingerprint: "changed"}]]);
  await assert.rejects(officialRecording(token, id), /incomplete/);
});
