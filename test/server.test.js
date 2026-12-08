import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { parse } from "csv-parse/sync";
import { app, buildCsv, hasExistingBpm, requestBpm, lookupBpm } from "../server.js";

test("existing BPM values and retry markers", () => {
  assert.equal(hasExistingBpm("120"), true);
  assert.equal(hasExistingBpm(" ? "), false);
  assert.equal(hasExistingBpm(""), false);
});

test("CSV preserves columns and escapes quotes and commas", () => {
  const csv = buildCsv(["artist", "title", "extra"], [
    { artist: 'A, B', title: 'A "song"', extra: "keep", bpm: 120, status: "found" }
  ]);
  assert.deepEqual(parse(csv, { columns: true }), [
    { artist: "A, B", title: 'A "song"', extra: "keep", bpm: "120", status: "found" }
  ]);
});

test("mocked API responses and shared rate limiter", async t => {
  const original = process.env.GETSONGBPM_API_KEY;
  process.env.GETSONGBPM_API_KEY = "test-key";
  t.after(() => {
    if (original === undefined) delete process.env.GETSONGBPM_API_KEY;
    else process.env.GETSONGBPM_API_KEY = original;
  });
  const times = [];
  let response = { search: [{ tempo: "123" }] };
  let status = 200;
  t.mock.method(globalThis, "fetch", async url => {
    assert.equal(url.searchParams.get("api_key"), "test-key");
    times.push(Date.now());
    return new Response(JSON.stringify(response), { status });
  });
  assert.equal(await requestBpm("Artist", "Title"), 123);
  response = { search: [] };
  assert.equal(await requestBpm("Artist", "Title"), "?");
  status = 503;
  assert.equal(await requestBpm("Artist", "Title"), null);
  status = 200;
  times.length = 0;
  await Promise.all([lookupBpm("A", "One"), lookupBpm("B", "Two")]);
  assert.equal(times.length, 2);
  assert.ok(times[1] - times[0] >= 1900);
});

test("HTTP upload validation, incremental status and CSV download", async t => {
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  async function upload(csv) {
    const body = new FormData();
    body.append("csvFile", new Blob([csv], { type: "text/csv" }), "songs.csv");
    return fetch(base + "/upload", { method: "POST", body, redirect: "manual" });
  }
  assert.equal((await upload("bad,header\n1,2")).status, 400);
  assert.equal((await upload("artist,title\n" + "x".repeat(2 * 1024 * 1024))).status, 413);
  const res = await upload("artist,title,bpm,extra\nA,One,120,keep\nB,Two,130,keep2");
  assert.equal(res.status, 302);
  const id = res.headers.get("location").split("/").pop();
  const job = await (await fetch(base + "/status/" + id)).json();
  assert.equal(job.done, true);
  assert.equal(job.processed, 2);
  assert.equal(job.found, 0);
  assert.equal(job.results[0].status, "skipped");
  const next = await (await fetch(base + "/status/" + id + "?offset=1")).json();
  assert.equal(next.results.length, 1);
  assert.equal(next.results[0].title, "Two");
  assert.equal((await fetch(base + "/status/" + id + "?offset=-1")).status, 400);
  assert.equal((await fetch(base + "/status/missing")).status, 404);
  const csv = await (await fetch(base + "/download/" + id)).text();
  assert.equal(parse(csv, { columns: true })[1].extra, "keep2");
});
