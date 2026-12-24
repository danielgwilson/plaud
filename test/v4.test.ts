import test from "node:test";
import assert from "node:assert/strict";
import { getRecordingDetailsBatch, listRecordingsPage, patchFile, renameFile } from "../src/plaud-api.js";

const token = "synthetic";
const migrated = () => Response.json({ status: -1800907 });
const success = (data: unknown) => Response.json({ status: 0, data });

test("migrated list walks opaque cursors and maps timestamps and duration", async t => {
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("/file/simple/web")) return migrated();
    const { pathname, searchParams } = new URL(url);
    assert.equal(pathname, "/file-app/v4/recordings/all");
    assert.equal(searchParams.get("sort_by"), "updated");
    assert.equal(searchParams.get("sort_order"), "asc");
    if (!searchParams.has("cursor")) return success({ items: [{ file_id: "skipped" }], next_cursor: "a+/=" });
    assert.equal(searchParams.get("cursor"), "a+/=");
    return success({ items: [{ file_id: "f_2", name: "second", duration_ms: 500, created_at_show_ms: 100, updated_at_show_ms: 800 }] });
  });
  const rows = await listRecordingsPage({ token, skip: 1, limit: 2, sortBy: "edit_time", isDesc: false });
  assert.deepEqual(rows, [{ id: "f_2", filename: "second", duration: 500, start_time: 100, edit_time: 800, version: 800, is_trans: false }]);
});

test("old and new IDs retain their identity, transcript labels and summary without leaking storage URLs", async t => {
  const old = "a".repeat(32);
  const ids = [old, "f_new"];
  const segment = { speaker: "Speaker 2", start_time: 2, end_time: 8, content: "hello" };
  const storage = "https://fixture.s3.amazonaws.com/";
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    if (url.includes("/file/list?")) return migrated();
    if (url.startsWith(storage)) {
      assert.equal(options.headers, undefined);
      assert.equal(options.redirect, "error");
      return url.endsWith("text") ? Response.json([segment]) : new Response("summary");
    }
    const file_id = url.split("/").at(-1);
    assert.ok(file_id === "of_" + old || file_id === "f_new");
    return success({ node: { name: "test" }, meta: { file_id, duration: 30, start_time: 2 },
      objects: [{ object_type: "TRANSCRIPT", content_url: storage + "text" }, { object_type: "SUMMARY", content_url: storage + "summary" }] });
  });
  const rows = await getRecordingDetailsBatch({ token, ids });
  assert.deepEqual(rows.map(r => r.id), ids);
  assert.deepEqual(rows[0].trans_result, [segment]);
  assert.equal(rows[1].ai_content, "summary");
  assert.ok(!JSON.stringify(rows).includes(storage));
});

test("migrated reads reject a different file and unknown storage hosts", async t => {
  let file_id = "f_wrong";
  t.mock.method(globalThis, "fetch", async (url: string) => url.includes("/file/list?") ? migrated() :
    success({ meta: { file_id }, objects: [{ object_type: "TRANSCRIPT", content_url: "https://example.org/data" }] }));
  const read = () => getRecordingDetailsBatch({ token, ids: ["f_new"] });
  await assert.rejects(read, /Invalid v4 recording/);
  file_id = "f_new";
  await assert.rejects(read, /storage host/);
});

test("legacy ids stay stable and failed tasks have no transcript", async t => {
  const id = "a".repeat(32);
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("/file/")) return migrated();
    if (url.includes("recordings/all")) return success({ items: [
      { file_id: "of_" + id, file_transcription_status: 1 }, { file_id: "f_" + id, file_transcription_status: -1 },
    ] });
    return success({ meta: { file_id: "f_" + id }, node: {}, objects: [
      { object_type: "TRANSCRIPT", task_status: -1 }, { object_type: "SUMMARY", task_status: -1 },
    ] });
  });
  const rows = await listRecordingsPage({ token });
  assert.deepEqual(rows.map(r => [r.id, r.is_trans]), [[id, true], ["f_" + id, false]]);
  const [rec] = await getRecordingDetailsBatch({ token, ids: ["f_" + id] });
  assert.equal(rec.transcription_failed, true);
  assert.deepEqual(rec.trans_result, []);
});

test("edits bind to each original object and indicate partial writes", async t => {
  const storage = "https://fixture.s3.amazonaws.com/";
  const writes: any[] = [];
  const fileId = "f_fixture";
  let fail = false;
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    if (url.includes("/file/list?")) return migrated();
    if (url.startsWith(storage)) return new Response(url.endsWith("0") ? "[]" : "summary");
    if (url.includes("/files/detail/")) return success({ meta: { file_id: fileId }, node: { updated_at_show: 7 },
      objects: ["TRANSCRIPT","SUMMARY"].map((type, i) => ({ object_type: type, object_id: "o" + i,
        content_id: "c" + i, version_ms: i + 10, content_url: storage + i })) });
    assert.equal(options.method, "PATCH");
    assert.ok(url.endsWith("/files/update/content/f_fixture?await_remote_version=true"));
    const body = JSON.parse(String(options.body));
    writes.push(body);
    return fail && body.object_id === "o1" ? Response.json({ status: -1 }) : success({ version_ms: 120 });
  });
  const [source] = await getRecordingDetailsBatch({ token, ids: [fileId] });
  const body = { trans_result: [{ speaker: "Ada" }], ai_content: "Ada" };
  await assert.rejects(patchFile({ token, fileId: "other", source, body }), /changed/);
  assert.equal(writes.length, 0);
  await patchFile({ token, fileId, source, body });
  assert.deepEqual(writes, [
    { object_id: "o0", content_id: "c0", origin_version: 10, content: JSON.stringify(body.trans_result), has_replaced_speaker: true },
    { object_id: "o1", content_id: "c1", origin_version: 11, content: "Ada" },
  ]);
  fail = true;
  await assert.rejects(patchFile({ token, fileId, source, body }), /Transcript saved, summary update failed/);
});

test("generated title guard checks name and manual edit before versioned rename", async t => {
  const fileId = "f_" + "b".repeat(32);
  const node = { node_id: "node", name: "Generated", version_ms: 3, is_name_edit: 1 };
  let writes = 0;
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    if (url.includes("/files/detail/")) return success({ meta: { file_id: fileId }, node, objects: [] });
    assert.equal(options.method, "PATCH");
    assert.ok(url.endsWith("/nodes/rename/node"));
    assert.deepEqual(JSON.parse(String(options.body)), { name: "Revised", origin_version: 3 });
    writes++;
    return success({});
  });
  const rename = (generatedTitle: string) => renameFile({ token, fileId, generatedTitle, body: { filename: "Revised" } });
  await assert.rejects(rename("Generated"), /manually edited/);
  node.is_name_edit = 0;
  await assert.rejects(rename("Other"), /changed/);
  await rename("Generated");
  assert.equal(writes, 1);
});
