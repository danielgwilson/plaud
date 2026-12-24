import test from "node:test";
import assert from "node:assert/strict";
import { getRecordingDetailsBatch, listRecordingsPage } from "../src/plaud-api.js";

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
  assert.deepEqual(rows, [{ id: "f_2", filename: "second", duration: 500, start_time: 100, edit_time: 800, version: undefined }]);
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
