// recorder/worker.js: the boundary, the presence check (only a 200 is present), one GET of the stats API when missing,
// the body stored untouched under the minute its response ended, nothing stored on a non-200, and the GET-only route.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, {
  constants, boundaryOf, stampOf, candidates, snapshotUrl, record, route, index,
} from "../recorder/worker.js";

const { STATS_URL, HEADERS, TTL_S } = constants();

const T = (s) => Date.parse(s);
const REPO = "owner/repo";
const RAW = "https://raw.githubusercontent.com/owner/repo/data/snapshots/";
const BODY = new TextEncoder().encode(JSON.stringify({ listings: [], cumulative_volume: "1" }) + "\n");

// an in-memory KV namespace with the calls the Worker makes
function memoryKV({ failPut = false } = {}) {
  const items = new Map();
  return {
    items,
    puts: [],
    async put(key, value, opts = {}) {
      if (failPut) throw new Error("KV PUT failed: 429 Too Many Requests");
      this.puts.push({ key, value, opts });
      items.set(key, { value: new Uint8Array(value), metadata: opts.metadata ?? null,
        expiration: opts.expirationTtl ? Math.floor(T("2026-12-01T10:04:00Z") / 1000) + opts.expirationTtl : undefined });
    },
    async get(key, opts = {}) {
      const item = items.get(key);
      if (!item) return null;
      return opts.type === "stream" ? new Response(item.value).body : item.value.buffer;
    },
    async list({ cursor } = {}) {
      const names = [...items.keys()].sort();
      const start = cursor ? Number(cursor) : 0;
      const page = names.slice(start, start + 2);       // pages of two, to walk the cursor
      const done = start + 2 >= names.length;
      return {
        keys: page.map((name) => ({ name, metadata: items.get(name).metadata, expiration: items.get(name).expiration })),
        list_complete: done, cursor: done ? undefined : String(start + 2),
      };
    },
  };
}

// heads: status (or Error) per HEAD in order, the last repeating; stats: the stats API's answer
function stub(t, { heads = [404], stats = 200, body = BODY, clock = [T("2026-12-01T10:04:00.400Z"), T("2026-12-01T10:04:01.100Z"), T("2026-12-01T10:04:02.300Z")] } = {}) {
  const calls = { head: [], get: [], logs: [] };
  const times = [...clock];
  t.mock.method(Date, "now", () => (times.length > 1 ? times.shift() : times[0]));
  t.mock.method(console, "log", (line) => calls.logs.push(line));
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    if ((init.method || "GET") === "HEAD") {
      calls.head.push(String(url));
      const reply = heads.length > 1 ? heads.shift() : heads[0];
      if (reply instanceof Error) throw reply;
      return new Response(null, { status: reply });
    }
    calls.get.push({ url: String(url), init });
    if (stats instanceof Error) throw stats;
    return new Response(stats === 200 ? body : "busy", { status: stats, headers: { "Content-Type": "application/json" } });
  });
  return calls;
}

const at = (iso) => ({ scheduledTime: T(iso), cron: "4,34 * * * *", noRetry() { this.noRetried = true; } });

test("the boundary is the :00 or :30 at or before the scheduled time; a stamp is the UTC minute", () => {
  assert.equal(boundaryOf(T("2026-12-01T10:04:00Z")), T("2026-12-01T10:00:00Z"));
  assert.equal(boundaryOf(T("2026-12-01T10:34:00Z")), T("2026-12-01T10:30:00Z"));
  assert.equal(boundaryOf(T("2026-12-01T00:04:00Z")), T("2026-12-01T00:00:00Z"));
  assert.equal(boundaryOf(T("2026-12-01T10:30:00Z")), T("2026-12-01T10:30:00Z"));
  assert.equal(stampOf(T("2026-12-01T10:04:59.999Z")), "20261201T1004Z");
  assert.equal(stampOf(T("2027-01-09T23:59:00Z")), "20270109T2359Z");
  assert.equal(snapshotUrl("https://raw.githubusercontent.com", REPO, "20261201T1000Z"), RAW + "20261201T1000Z.json.gz");
});

test("the stamps looked for run from the boundary's minute to the check's, never into the next half hour", () => {
  const b = T("2026-12-01T10:00:00Z");
  assert.deepEqual(candidates(b, T("2026-12-01T10:04:00.300Z")),
    ["20261201T1000Z", "20261201T1001Z", "20261201T1002Z", "20261201T1003Z", "20261201T1004Z"]);
  assert.deepEqual(candidates(b, T("2026-12-01T09:59:59Z")), ["20261201T1000Z"]);
  assert.equal(candidates(b, T("2026-12-01T11:10:00Z")).length, 30);
  assert.equal(candidates(b, T("2026-12-01T11:10:00Z")).at(-1), "20261201T1029Z");
});

test("the collector's snapshot on the branch: one HEAD, no call of the stats API, nothing stored", async (t) => {
  const calls = stub(t, { heads: [200] });
  const kv = memoryKV();
  await worker.scheduled(at("2026-12-01T10:04:00Z"), { REPO, RECORDS: kv });
  assert.deepEqual(calls.head, [RAW + "20261201T1000Z.json.gz"]);
  assert.equal(calls.get.length, 0);
  assert.equal(kv.puts.length, 0);
  assert.match(calls.logs[0], /10:00 UTC: the collector's 20261201T1000Z is on the branch, nothing to do/);
});

test("a snapshot stamped a minute late (a slow or retried response) also counts as present", async (t) => {
  const calls = stub(t, { heads: [404, 404, 200], clock: [T("2026-12-01T10:34:00.400Z")] });
  const kv = memoryKV();
  await worker.scheduled(at("2026-12-01T10:34:00Z"), { REPO, RECORDS: kv });
  assert.deepEqual(calls.head.map((u) => u.slice(RAW.length)),
    ["20261201T1030Z.json.gz", "20261201T1031Z.json.gz", "20261201T1032Z.json.gz"]);
  assert.equal(calls.get.length, 0);
  assert.equal(kv.puts.length, 0);
});

test("missing: one GET of ci/capture.py's STATS_URL with curl's headers, the body stored untouched for 30 days", async (t) => {
  const calls = stub(t, { heads: [404] });
  const kv = memoryKV();
  const controller = at("2026-12-01T10:04:00Z");
  await worker.scheduled(controller, { REPO, RECORDS: kv });
  assert.ok(controller.noRetried, "the run asks not to be retried, so the API is never asked twice");
  assert.equal(calls.head.length, 5);
  assert.equal(calls.get.length, 1);
  assert.equal(calls.get[0].url, STATS_URL);
  assert.deepEqual(calls.get[0].init.headers, { "User-Agent": "curl/8.5.0", Accept: "*/*" });
  assert.equal(kv.puts.length, 1);
  const { key, value, opts } = kv.puts[0];
  assert.equal(key, "20261201T1004Z");                  // the minute the response ended, not the boundary
  assert.deepEqual(new Uint8Array(value), BODY);
  assert.equal(opts.expirationTtl, 30 * 86400);
  assert.equal(TTL_S, 2592000);
  assert.deepEqual(opts.metadata, {
    boundary: "2026-12-01T10:00:00.000Z", started: "2026-12-01T10:04:01.100Z", ended: "2026-12-01T10:04:02.300Z",
    status: 200, bytes: BODY.byteLength, encoding: null,
    checked: "1000:404 1001:404 1002:404 1003:404 1004:404",
  });
  assert.ok(JSON.stringify(opts.metadata).length <= 1024, "KV metadata is at most 1024 bytes");
  assert.match(calls.logs[0], /^10:00 UTC: recorded 20261201T1004Z, \d+ bytes \(checked 1000:404/);
});

test("anything but a 200 counts as missing: rate limit, server error, timeout, network error", async (t) => {
  const timeout = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  const calls = stub(t, { heads: [429, 500, timeout, new TypeError("network"), 403] });
  const kv = memoryKV();
  const out = await record({ REPO, RECORDS: kv }, T("2026-12-01T10:04:00Z"), Date.now);
  assert.equal(calls.get.length, 1);
  assert.equal(out.recorded, "20261201T1004Z");
  assert.equal(kv.puts[0].opts.metadata.checked, "1000:429 1001:500 1002:timeout 1003:error 1004:403");
});

test("a non-200 answer from the stats API stores nothing and logs one line; the run does not fail", async (t) => {
  for (const stats of [429, 503, 404]) {
    const calls = stub(t, { heads: [404], stats });
    const kv = memoryKV();
    await worker.scheduled(at("2026-12-01T10:04:00Z"), { REPO, RECORDS: kv });
    assert.equal(kv.puts.length, 0);
    assert.equal(calls.logs.length, 1);
    assert.match(calls.logs[0], new RegExp(`not recorded, the stats API answered HTTP ${stats}`));
    t.mock.restoreAll();
  }
});

test("a stats API that cannot be reached stores nothing and logs one line", async (t) => {
  const calls = stub(t, { heads: [404], stats: new TypeError("fetch failed") });
  const kv = memoryKV();
  await worker.scheduled(at("2026-12-01T10:04:00Z"), { REPO, RECORDS: kv });
  assert.equal(kv.puts.length, 0);
  assert.match(calls.logs[0], /not recorded, the stats API could not be read: fetch failed/);
});

test("a failed KV write throws, so the run shows as failed", async (t) => {
  stub(t, { heads: [404] });
  await assert.rejects(worker.scheduled(at("2026-12-01T10:04:00Z"), { REPO, RECORDS: memoryKV({ failPut: true }) }),
    /20261201T1004Z .* could not be stored: KV PUT failed/);
});

test("the boundary comes from the scheduled time even when the run starts late", async (t) => {
  const calls = stub(t, { heads: [404], clock: [T("2026-12-01T10:05:30Z")] });
  const kv = memoryKV();
  await worker.scheduled(at("2026-12-01T10:04:00Z"), { REPO, RECORDS: kv });
  assert.equal(calls.head.length, 6);                     // 10:00 to 10:05
  assert.equal(kv.puts[0].key, "20261201T1005Z");
  assert.equal(kv.puts[0].opts.metadata.boundary, "2026-12-01T10:00:00.000Z");
});

test("the route: GET index.json and GET /recorder/<key> only; any other method 405, any other path 404", () => {
  assert.deepEqual(route("GET", "/recorder/index.json"), { kind: "index" });
  assert.deepEqual(route("GET", "/recorder/20261201T1004Z"), { kind: "body", key: "20261201T1004Z" });
  for (const method of ["HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
    assert.deepEqual(route(method, "/recorder/index.json"), { status: 405, allow: "GET" });
    assert.deepEqual(route(method, "/recorder/20261201T1004Z"), { status: 405, allow: "GET" });
  }
  for (const path of ["/recorder/", "/recorder/x", "/recorder/20261201T1004Z.json", "/recorder/../index.html",
    "/recorder/index.json/", "/recorder/2026120T1004Z", "/", "/store/manifest.json", "/recorderx/index.json"]) {
    assert.deepEqual(route("GET", path), { status: 404 }, path);
  }
});

test("index.json lists every reading held, oldest first, with its metadata and expiry, across list pages", async () => {
  const kv = memoryKV();
  for (const key of ["20261201T1034Z", "20261201T1004Z", "20261130T2304Z"]) {
    await kv.put(key, BODY, { expirationTtl: TTL_S, metadata: { boundary: "b-" + key, bytes: BODY.byteLength, status: 200 } });
  }
  const doc = await index(kv);
  assert.equal(doc.format, 1);
  assert.deepEqual(doc.readings.map((r) => r.key), ["20261130T2304Z", "20261201T1004Z", "20261201T1034Z"]);
  assert.deepEqual(doc.readings[0], { key: "20261130T2304Z", boundary: "b-20261130T2304Z", bytes: BODY.byteLength,
    status: 200, expires: "2026-12-31T10:04:00.000Z" });
});

test("over HTTP: the index as JSON, one body byte for byte, 404 for a key not held, 405 with Allow for a write", async () => {
  const kv = memoryKV();
  await kv.put("20261201T1004Z", BODY, { expirationTtl: TTL_S, metadata: { boundary: "2026-12-01T10:00:00.000Z" } });
  const env = { RECORDS: kv };
  const get = (path, method = "GET") => worker.fetch(new Request("https://varmonitor.xyz" + path, { method }), env);
  let res = await get("/recorder/index.json");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Type"), "application/json");
  assert.equal((await res.json()).readings[0].key, "20261201T1004Z");
  res = await get("/recorder/20261201T1004Z");
  assert.equal(res.status, 200);
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), BODY);
  assert.equal((await get("/recorder/20261201T1034Z")).status, 404);
  res = await get("/recorder/20261201T1004Z", "PUT");
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("Allow"), "GET");
  assert.equal((await get("/recorder/index.json", "DELETE")).status, 405);
  assert.equal(kv.items.size, 1);
});

test("every named export is a function: workerd refuses to start on any other (found in the local run)", async () => {
  const mod = await import("../recorder/worker.js");
  for (const [name, value] of Object.entries(mod)) {
    if (name !== "default") assert.equal(typeof value, "function", name);
  }
});

test("the Worker asks the API the collector asks, and wrangler.toml has no workers.dev address and no account id", () => {
  const capture = readFileSync(new URL("../ci/capture.py", import.meta.url), "utf8");
  assert.equal(capture.match(/^STATS_URL = "([^"]+)"/m)[1], STATS_URL);
  assert.match(capture, /\["curl", "-sS", "-m", str\(timeout\), "--compressed", "-o", body, "-D", head,/,
    "the collector still calls curl with no headers of its own; HEADERS copies curl's defaults");
  assert.deepEqual(Object.keys(HEADERS).sort(), ["Accept", "User-Agent"]);
  const toml = readFileSync(new URL("../recorder/wrangler.toml", import.meta.url), "utf8");
  assert.match(toml, /^name = "variational-monitor-recorder"$/m);
  assert.match(toml, /^workers_dev = false$/m);
  assert.match(toml, /^preview_urls = false$/m);
  assert.match(toml, /^crons = \["4,34 \* \* \* \*"\]$/m);
  assert.match(toml, /pattern = "varmonitor\.xyz\/recorder\/\*", zone_name = "varmonitor\.xyz"/);
  assert.match(toml, /^REPO = "variationalmonitor\/variationalmonitor\.github\.io"$/m);
  assert.doesNotMatch(toml, /account_id|STATS_URL|RAW_BASE|custom_domain/);
});
