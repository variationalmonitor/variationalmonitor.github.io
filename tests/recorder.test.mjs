// recorder/worker.js: the boundary, the authenticated presence check, one GET of the stats API when missing,
// the body stored untouched under the minute its response ended, nothing stored on a non-200, the one-shot probe, and
// no public address (every request gets 404).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, {
  constants, boundaryOf, stampOf, candidates, record, takeProbe,
} from "../recorder/worker.js";

const { STATS_URL, HEADERS, TTL_S, PROBE, PROBE_RESULT } = constants();

const T = (s) => Date.parse(s);
const REPO = "variationalmonitor/monitor-archive";
const TOKEN = "fixture-archive-read-token";
const ARCHIVE = `https://api.github.com/repos/${REPO}`;
const REF = `${ARCHIVE}/git/ref/heads/data`;
const snapshotUrl = (stamp) => `${ARCHIVE}/contents/snapshots/${stamp}.json.gz?ref=data`;
const env = (kv) => ({ ARCHIVE_REPO: REPO, RECORDS: kv, VM_ARCHIVE_READ_TOKEN: TOKEN });
const BODY = new TextEncoder().encode(JSON.stringify({ listings: [], cumulative_volume: "1" }) + "\n");
const CLOCK = [T("2026-12-01T10:06:00.400Z"), T("2026-12-01T10:06:01.100Z"), T("2026-12-01T10:06:02.300Z")];

// an in-memory KV namespace with the calls the Worker makes; fail: {get, put, delete} make that call throw
function memoryKV({ fail = {}, items = {} } = {}) {
  const store = new Map(Object.entries(items).map(([k, v]) => [k, { value: v, metadata: null }]));
  return {
    store,
    puts: [],
    deletes: [],
    async get(key) {
      if (fail.get) throw new Error("KV GET failed");
      return store.has(key) ? store.get(key).value : null;
    },
    async put(key, value, opts = {}) {
      if (fail.put && (fail.put === true || fail.put === key)) throw new Error("KV PUT failed: 429 Too Many Requests");
      this.puts.push({ key, value, opts });
      store.set(key, { value, metadata: opts.metadata ?? null });
    },
    async delete(key) {
      if (fail.delete) throw new Error("KV DELETE failed");
      this.deletes.push(key);
      store.delete(key);
    },
  };
}

// heads: file statuses (or errors) in order, the last repeating; branch: the data ref's response
function stub(t, { heads = [404], branch = 200, stats = 200, body = BODY, headers = { "Content-Type": "application/json" },
  clock = CLOCK } = {}) {
  const calls = { head: [], get: [], logs: [] };
  const times = [...clock];
  t.mock.method(Date, "now", () => (times.length > 1 ? times.shift() : times[0]));
  t.mock.method(console, "log", (line) => calls.logs.push(line));
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    if ((init.method || "GET") === "HEAD") {
      calls.head.push({ url: String(url), init });
      const reply = url === REF ? branch : heads.length > 1 ? heads.shift() : heads[0];
      if (reply instanceof Error) throw reply;
      return new Response(null, typeof reply === "number" ? { status: reply } : reply);
    }
    calls.get.push({ url: String(url), init });
    if (stats instanceof Error) throw stats;
    return new Response(stats === 200 ? body : "busy", { status: stats, headers });
  });
  return calls;
}

const at = (iso) => ({ scheduledTime: T(iso), cron: "6,36 * * * *", noRetry() { this.noRetried = true; } });
const readings = (kv) => kv.puts.filter((p) => p.key !== PROBE_RESULT);

test("the boundary is the :00 or :30 at or before the scheduled time; a stamp is the UTC minute", () => {
  assert.equal(boundaryOf(T("2026-12-01T10:06:00Z")), T("2026-12-01T10:00:00Z"));
  assert.equal(boundaryOf(T("2026-12-01T10:36:00Z")), T("2026-12-01T10:30:00Z"));
  assert.equal(boundaryOf(T("2026-12-01T00:06:00Z")), T("2026-12-01T00:00:00Z"));
  assert.equal(boundaryOf(T("2026-12-01T10:30:00Z")), T("2026-12-01T10:30:00Z"));
  assert.equal(stampOf(T("2026-12-01T10:06:59.999Z")), "20261201T1006Z");
  assert.equal(stampOf(T("2027-01-09T23:59:00Z")), "20270109T2359Z");
});

test("the stamps looked for run from the boundary's minute to the check's, never into the next half hour", () => {
  const b = T("2026-12-01T10:00:00Z");
  assert.deepEqual(candidates(b, T("2026-12-01T10:06:00.300Z")),
    ["20261201T1000Z", "20261201T1001Z", "20261201T1002Z", "20261201T1003Z", "20261201T1004Z", "20261201T1005Z",
      "20261201T1006Z"]);
  assert.deepEqual(candidates(b, T("2026-12-01T09:59:59Z")), ["20261201T1000Z"]);
  assert.equal(candidates(b, T("2026-12-01T11:10:00Z")).length, 30);
  assert.equal(candidates(b, T("2026-12-01T11:10:00Z")).at(-1), "20261201T1029Z");
});

test("the collector's snapshot on the private archive: one authenticated HEAD, no stats API call or KV write", async (t) => {
  const calls = stub(t, { heads: [200] });
  const kv = memoryKV();
  await worker.scheduled(at("2026-12-01T10:06:00Z"), env(kv));
  assert.deepEqual(calls.head.map(({ url }) => url), [snapshotUrl("20261201T1000Z")]);
  const [{ init }] = calls.head;
  assert.equal(init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(init.method, "HEAD");
  assert.equal(init.cache, "no-store");
  assert.equal(init.redirect, "manual");
  assert.ok(init.signal instanceof AbortSignal);
  assert.equal(calls.get.length, 0);
  assert.equal(kv.puts.length, 0);
  assert.equal(kv.deletes.length, 0);
  assert.match(calls.logs[0], /10:00 UTC: the collector's 20261201T1000Z is on the private archive, nothing to do/);
});

test("a snapshot stamped a minute or two late (a slow or retried response) also counts as present", async (t) => {
  const calls = stub(t, { heads: [404, 404, 200], clock: [T("2026-12-01T10:36:00.400Z")] });
  const kv = memoryKV();
  await worker.scheduled(at("2026-12-01T10:36:00Z"), env(kv));
  assert.deepEqual(calls.head.map(({ url }) => url),
    ["20261201T1030Z", "20261201T1031Z", "20261201T1032Z"].map(snapshotUrl));
  assert.equal(calls.get.length, 0);
  assert.equal(kv.puts.length, 0);
});

test("missing: one stats GET using the recorder's headers and 30 days of unchanged KV bytes", async (t) => {
  const calls = stub(t, { heads: [404] });
  const kv = memoryKV();
  const controller = at("2026-12-01T10:06:00Z");
  await worker.scheduled(controller, env(kv));
  assert.ok(controller.noRetried, "the run asks not to be retried, so the API is never asked twice");
  assert.equal(calls.head.length, 8);
  assert.equal(calls.head.at(-1).url, REF);
  assert.ok(calls.head.every(({ init }) => init.headers.Authorization === `Bearer ${TOKEN}`));
  assert.ok(calls.head.every(({ init }) => init.signal === calls.head[0].init.signal), "all checks share a deadline");
  assert.equal(calls.get.length, 1);
  assert.equal(calls.get[0].url, STATS_URL);
  assert.deepEqual(calls.get[0].init.headers, { "User-Agent": "variational-monitor-recorder (+https://varmonitor.xyz)", Accept: "*/*" });
  assert.equal(kv.puts.length, 1);
  const { key, value, opts } = kv.puts[0];
  assert.equal(key, "20261201T1006Z");                  // the minute the response ended, not the boundary
  assert.deepEqual(new Uint8Array(value), BODY);
  assert.equal(opts.expirationTtl, 30 * 86400);
  assert.equal(TTL_S, 2592000);
  assert.deepEqual(opts.metadata, {
    boundary: "2026-12-01T10:00:00.000Z", started: "2026-12-01T10:06:01.100Z", ended: "2026-12-01T10:06:02.300Z",
    status: 200, bytes: BODY.byteLength, encoding: null,
    checked: "1000:404 1001:404 1002:404 1003:404 1004:404 1005:404 1006:404 data:200",
  });
  assert.ok(JSON.stringify(opts.metadata).length <= 1024, "KV metadata is at most 1024 bytes");
  assert.match(calls.logs[0], /^10:00 UTC: recorded 20261201T1006Z, \d+ bytes \(checked 1000:404/);
});

test("a GitHub outage still records once without repeating failed archive checks or exposing credentials", async (t) => {
  const timeout = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  const denied = { status: 403, headers: { "x-ratelimit-remaining": "0" } };
  const redirect = { status: 302, headers: { Location: "https://example.invalid" } };
  for (const [head, expected] of [[429, "429"], [500, "500"], [timeout, "timeout"], [new TypeError(TOKEN), "error"],
    [denied, "rate-limited"], [redirect, "302"]]) {
    const calls = stub(t, { heads: [head] });
    const kv = memoryKV();
    const out = await record(env(kv), T("2026-12-01T10:06:00Z"), Date.now);
    assert.equal(calls.head.length, 1);
    assert.equal(calls.get.length, 1);
    assert.equal(out.recorded, "20261201T1006Z");
    assert.equal(kv.puts[0].opts.metadata.checked, `1000:${expected}`);
    assert.match(out.line, /archive could not confirm the reading/);
    assert.ok(!out.line.includes(TOKEN));
    t.mock.restoreAll();
  }
});

test("a 404 on the data ref fails before Omni and preserves a pending probe", async (t) => {
  const calls = stub(t, { branch: 404 });
  const kv = memoryKV({ items: { [PROBE]: "1" } });
  await assert.rejects(worker.scheduled(at("2026-12-01T10:06:00Z"), env(kv)),
    /private archive data ref was not found with VM_ARCHIVE_READ_TOKEN.*data:404/);
  assert.equal(calls.head.length, 8);
  assert.equal(calls.head.at(-1).url, REF);
  assert.equal(calls.get.length, 0);
  assert.equal(kv.store.has(PROBE), true);
  assert.equal(kv.puts.length, 0);
});

test("missing and rejected credentials fail before Omni and preserve a pending probe", async (t) => {
  for (const [token, status, expected] of [[undefined, 200, "is missing or invalid"], ["bad token", 200, "is missing or invalid"],
    [TOKEN, 401, "archive rejected VM_ARCHIVE_READ_TOKEN"], [TOKEN, 403, "archive rejected VM_ARCHIVE_READ_TOKEN"]]) {
    const calls = stub(t, { heads: [status] });
    const kv = memoryKV({ items: { [PROBE]: "1" } });
    await assert.rejects(worker.scheduled(at("2026-12-01T10:06:00Z"), { ...env(kv), VM_ARCHIVE_READ_TOKEN: token }),
      new RegExp(expected));
    assert.equal(calls.head.length, token === TOKEN ? 1 : 0);
    assert.equal(calls.get.length, 0);
    assert.equal(kv.store.has(PROBE), true);
    assert.equal(kv.puts.length, 0);
    assert.ok(!calls.logs[0].includes(TOKEN));
    t.mock.restoreAll();
  }
});

test("a local archive stub uses only a dummy credential and cannot point to an external host", async (t) => {
  const calls = stub(t, { heads: [200] });
  const kv = memoryKV();
  const config = env(kv);
  const bad = await record({ ...config, ARCHIVE_API_STUB: "https://example.invalid" }, T("2026-12-01T10:06:00Z"));
  assert.equal(bad.error, true);
  assert.equal(calls.head.length, 0);
  await worker.scheduled(at("2026-12-01T10:06:00Z"), { ...config, ARCHIVE_API_STUB: "http://127.0.0.1:9876" });
  assert.equal(calls.head[0].url, snapshotUrl("20261201T1000Z").replace("https://api.github.com", "http://127.0.0.1:9876"));
  assert.equal(calls.head[0].init.headers.Authorization, "Bearer local-test-token");
  assert.equal(calls.get.length, 0);
});

test("a non-200 answer from the stats API stores nothing and logs one line; the run does not fail", async (t) => {
  for (const stats of [429, 503, 404]) {
    const calls = stub(t, { heads: [404], stats });
    const kv = memoryKV();
    await worker.scheduled(at("2026-12-01T10:06:00Z"), env(kv));
    assert.equal(kv.puts.length, 0);
    assert.equal(calls.logs.length, 1);
    assert.match(calls.logs[0], new RegExp(`not recorded, the stats API answered HTTP ${stats}`));
    t.mock.restoreAll();
  }
});

test("a stats API that cannot be reached stores nothing and logs one line", async (t) => {
  const calls = stub(t, { heads: [404], stats: new TypeError("fetch failed") });
  const kv = memoryKV();
  await worker.scheduled(at("2026-12-01T10:06:00Z"), env(kv));
  assert.equal(kv.puts.length, 0);
  assert.match(calls.logs[0], /not recorded, the stats API could not be read: fetch failed/);
});

test("a failed KV write throws, so the run shows as failed", async (t) => {
  stub(t, { heads: [404] });
  await assert.rejects(worker.scheduled(at("2026-12-01T10:06:00Z"), env(memoryKV({ fail: { put: true } }))),
    /20261201T1006Z .* could not be stored: KV PUT failed/);
});

test("the boundary comes from the scheduled time even when the run starts late", async (t) => {
  const calls = stub(t, { heads: [404], clock: [T("2026-12-01T10:07:30Z")] });
  const kv = memoryKV();
  await worker.scheduled(at("2026-12-01T10:06:00Z"), env(kv));
  assert.equal(calls.head.length, 9);                     // 10:00 to 10:07, plus the data ref
  assert.equal(kv.puts[0].key, "20261201T1007Z");
  assert.equal(kv.puts[0].opts.metadata.boundary, "2026-12-01T10:00:00.000Z");
});

// ---- the probe

test("probe with the collector's snapshot present: the flag is cleared first, one call, the result without the body", async (t) => {
  const calls = stub(t, { heads: [200], headers: { "Content-Type": "application/json", "Content-Encoding": "gzip" } });
  const kv = memoryKV({ items: { [PROBE]: "1" } });
  await worker.scheduled(at("2026-12-01T10:06:00Z"), env(kv));
  assert.deepEqual(kv.deletes, [PROBE]);
  assert.equal(kv.store.has(PROBE), false);
  assert.equal(calls.get.length, 1, "exactly one call, though the snapshot is there");
  assert.equal(calls.get[0].url, STATS_URL);
  assert.deepEqual(readings(kv), [], "the call's body is not kept as a reading: the collector has the boundary");
  const put = kv.puts.find((p) => p.key === PROBE_RESULT);
  assert.equal(put.opts.expirationTtl, TTL_S);
  assert.deepEqual(JSON.parse(put.value), {
    at: "2026-12-01T10:06:02.300Z", started: "2026-12-01T10:06:01.100Z", boundary: "2026-12-01T10:00:00.000Z",
    status: 200, bytes: BODY.byteLength, content_type: "application/json", content_encoding: "gzip", error: null,
    collector_snapshot: "20261201T1000Z", checked: "1000:200",
  });
  assert.doesNotMatch(put.value, /listings|cumulative_volume/, "never the body");
  assert.match(calls.logs[0], /probe: HTTP 200, \d+ bytes, written to probe-result; the collector's 20261201T1000Z is on the private archive/);
});

test("probe with the reading missing: the same one call is also recorded as the reading", async (t) => {
  const calls = stub(t, { heads: [404] });
  const kv = memoryKV({ items: { [PROBE]: "yes" } });
  const out = await record(env(kv), T("2026-12-01T10:06:00Z"), Date.now);
  assert.equal(calls.get.length, 1);
  assert.equal(out.recorded, "20261201T1006Z");
  assert.equal(out.probed, true);
  assert.deepEqual(readings(kv).map((p) => p.key), ["20261201T1006Z"]);
  const result = JSON.parse(kv.store.get(PROBE_RESULT).value);
  assert.deepEqual([result.status, result.collector_snapshot], [200, null]);
});

test("probe that gets an error status or no answer still writes its result; the next run does not probe again", async (t) => {
  let calls = stub(t, { heads: [200], stats: 403 });
  const kv = memoryKV({ items: { [PROBE]: "1" } });
  await worker.scheduled(at("2026-12-01T10:06:00Z"), env(kv));
  let result = JSON.parse(kv.store.get(PROBE_RESULT).value);
  assert.deepEqual([result.status, result.bytes, result.error], [403, 4, null]);
  t.mock.restoreAll();
  calls = stub(t, { heads: [200] });
  await worker.scheduled(at("2026-12-01T10:36:00Z"), env(kv));
  assert.equal(calls.get.length, 0, "the flag is gone: a normal run with the snapshot present calls nothing");
  t.mock.restoreAll();
  stub(t, { heads: [200], stats: new TypeError("fetch failed") });
  await kv.put(PROBE, "1");
  await worker.scheduled(at("2026-12-01T11:06:00Z"), env(kv));
  result = JSON.parse(kv.store.get(PROBE_RESULT).value);
  assert.deepEqual([result.status, result.bytes, result.error], [null, null, "fetch failed"]);
});

test("a probe flag that cannot be read or cleared means no probe and a normal run", async (t) => {
  for (const fail of [{ get: true }, { delete: true }]) {
    const calls = stub(t, { heads: [200] });
    const kv = memoryKV({ items: { [PROBE]: "1" }, fail });
    await worker.scheduled(at("2026-12-01T10:06:00Z"), env(kv));
    assert.equal(calls.get.length, 0, JSON.stringify(fail));
    assert.equal(kv.store.has(PROBE_RESULT), false);
    assert.match(calls.logs[0], /nothing to do; the probe flag could not be (read|cleared, so no probe)/);
    t.mock.restoreAll();
  }
  assert.deepEqual(await takeProbe(memoryKV()), { probing: false });
  assert.deepEqual(await takeProbe(memoryKV({ items: { [PROBE]: "" } })), { probing: true });
});

test("a probe result that cannot be stored fails the run", async (t) => {
  stub(t, { heads: [200] });
  const kv = memoryKV({ items: { [PROBE]: "1" }, fail: { put: PROBE_RESULT } });
  await assert.rejects(worker.scheduled(at("2026-12-01T10:06:00Z"), env(kv)),
    /probe: the result could not be stored/);
});

// ---- no public address

test("every request to the Worker gets 404, whatever the path or method", async () => {
  const kv = memoryKV({ items: { "20261201T1006Z": BODY } });
  for (const [method, path] of [["GET", "/recorder/index.json"], ["GET", "/recorder/20261201T1006Z"], ["GET", "/"],
    ["PUT", "/recorder/20261201T1006Z"], ["POST", "/probe"]]) {
    const res = await worker.fetch(new Request("https://example.invalid" + path, { method }), { RECORDS: kv });
    assert.equal(res.status, 404, `${method} ${path}`);
  }
});

test("every named export is a function: workerd refuses to start on any other (found in the local run)", async () => {
  const mod = await import("../recorder/worker.js");
  for (const [name, value] of Object.entries(mod)) {
    if (name !== "default") assert.equal(typeof value, "function", name);
  }
});

test("the Worker asks the API the collector asks; wrangler.toml has no route, no workers.dev address, no account id", () => {
  const capture = readFileSync(new URL("../ci/capture.py", import.meta.url), "utf8");
  assert.equal(capture.match(/^STATS_URL = "([^"]+)"/m)[1], STATS_URL);
  // the recorder says who it is: it never passes for the collector's curl or for a browser
  assert.match(HEADERS["User-Agent"], /^variational-monitor-recorder \(\+https:\/\/varmonitor\.xyz\)$/);
  assert.deepEqual(Object.keys(HEADERS).sort(), ["Accept", "User-Agent"]);
  const toml = readFileSync(new URL("../recorder/wrangler.toml", import.meta.url), "utf8");
  assert.match(toml, /^name = "variational-monitor-recorder"$/m);
  assert.match(toml, /^workers_dev = false$/m);
  assert.match(toml, /^preview_urls = false$/m);
  assert.match(toml, /^crons = \["6,36 \* \* \* \*"\]$/m);
  assert.match(toml, /^ARCHIVE_REPO = "variationalmonitor\/monitor-archive"$/m);
  assert.match(toml, /^binding = "RECORDS"$/m);
  assert.doesNotMatch(toml, /^\s*(routes?|route|custom_domain|account_id)\s*=|pattern\s*=|STATS_URL|ARCHIVE_API_STUB|^VM_ARCHIVE_READ_TOKEN\s*=/m);
});
