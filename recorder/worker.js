// The recorder: a Cloudflare Worker that takes the Omni stats reading when the collector did not, so that a reading
// is not lost while GitHub does not run the collector (tick.yml). ci/recorder.py restore brings what it holds home.
//
// Cron, minutes 4 and 34 of every hour. For the :00 or :30 boundary just passed it looks for the collector's snapshot
// on the data branch, snapshots/<stamp>.json.gz on raw.githubusercontent.com (no token), under every stamp the
// collector can have given it by now: its stamp is the UTC minute its response ended, so the boundary's minute up to
// the minute of this check. Only an HTTP 200 counts as present; a 404, any other status, a timeout or an error count
// as missing. When missing: one GET of the stats API (ci/capture.py STATS_URL) with the headers the collector's curl
// sends, and a 200 body is stored as it came (no parsing, no compression: the Free plan allows 10 ms of CPU) in the KV
// namespace RECORDS, keyed by the UTC minute its response ended (the collector's stamp rule), with its metadata and a
// 30-day expiry. Any other answer stores nothing and logs one line. Nothing is retried, so the API is asked at most
// once per boundary; a failed KV write throws, so it shows as a failed event in the dashboard.
//
// Route varmonitor.xyz/recorder/*, GET only: /recorder/index.json lists what is held with its metadata,
// /recorder/<key> returns one body. Any other method gets 405, any other path 404. There is no write path.
//
// Config (wrangler.toml): REPO and the KV binding RECORDS. STATS_URL and RAW_BASE may be set only for a local run
// against stubs (wrangler dev --var); the deployed Worker uses the constants below.

const STATS_URL = "https://omni-client-api.prod.ap-northeast-1.variational.io/metadata/v2/stats";
// what the collector's `curl -sS -m 60 --compressed` sends on GitHub's ubuntu-24.04 image (curl 8.5.0). The
// Accept-Encoding is left to the Workers runtime, which asks for gzip (brotli only with a compatibility flag) and
// decodes the body when it is read, as curl --compressed does; it is not documented to decode zstd or deflate, which
// curl also offers.
const HEADERS = { "User-Agent": "curl/8.5.0", Accept: "*/*" };
const RAW_BASE = "https://raw.githubusercontent.com";
const BRANCH = "data";
const PERIOD_MS = 30 * 60e3;
const TTL_S = 30 * 86400;
const CHECK_TIMEOUT_MS = 10e3;
const FETCH_TIMEOUT_MS = 60e3;     // curl -m 60 in ci/capture.py
const KEY_RE = /^\d{8}T\d{4}Z$/;

const pad = (n) => String(n).padStart(2, "0");

// workerd takes every named export of this module for an entrypoint, which must be a function: constants are
// exported through this one, for the tests
export function constants() {
  return { STATS_URL, HEADERS, RAW_BASE, BRANCH, PERIOD_MS, TTL_S, CHECK_TIMEOUT_MS, FETCH_TIMEOUT_MS, KEY_RE };
}

// the :00 or :30 boundary at or before t (ms)
export function boundaryOf(t) {
  return Math.floor(t / PERIOD_MS) * PERIOD_MS;
}

// the collector's stamp of a moment: its UTC minute, 20261201T1004Z
export function stampOf(t) {
  const d = new Date(t);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}Z`;
}

const iso = (t) => new Date(t).toISOString();

// every stamp the collector's snapshot of `boundary` can have at `now`: the boundary's minute up to now's, at most
// to the last minute before the next boundary
export function candidates(boundary, now) {
  const last = Math.min(now, boundary + PERIOD_MS - 60e3);
  const out = [];
  for (let t = boundary; t <= last; t += 60e3) out.push(stampOf(t));
  return out.length ? out : [stampOf(boundary)];
}

export function snapshotUrl(rawBase, repo, stamp) {
  return `${rawBase}/${repo}/${BRANCH}/snapshots/${stamp}.json.gz`;
}

// {present: stamp or null, seen: ["1000:404", ...]}: HEAD each candidate in order, stop at the first 200
export async function collectorHas(repo, stamps, rawBase = RAW_BASE) {
  const seen = [];
  for (const stamp of stamps) {
    let status;
    try {
      const res = await fetch(snapshotUrl(rawBase, repo, stamp), {
        method: "HEAD",
        headers: { "User-Agent": "variational-monitor-recorder" },
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });
      status = res.status;
    } catch (err) {
      status = err && err.name === "TimeoutError" ? "timeout" : "error";
    }
    seen.push(`${stamp.slice(9, 13)}:${status}`);
    if (status === 200) return { present: stamp, seen };
  }
  return { present: null, seen };
}

// what one scheduled run does; returns {line, recorded?, error?}. Never throws: a failed KV write is returned as error.
export async function record(env, scheduledTime, clock = Date.now) {
  const boundary = boundaryOf(scheduledTime);
  const at = iso(boundary).slice(11, 16);
  const repo = env.REPO;
  if (!repo) return { line: "REPO is not set in wrangler.toml", error: true };
  const check = await collectorHas(repo, candidates(boundary, clock()), env.RAW_BASE || RAW_BASE);
  if (check.present) return { line: `${at} UTC: the collector's ${check.present} is on the branch, nothing to do` };
  const checked = check.seen.join(" ");
  const started = clock();
  let res, body;
  try {
    res = await fetch(env.STATS_URL || STATS_URL, { headers: HEADERS, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (res.status !== 200) {
      await res.body?.cancel();
      return { line: `${at} UTC: not recorded, the stats API answered HTTP ${res.status} (checked ${checked})` };
    }
    body = await res.arrayBuffer();
  } catch (err) {
    return { line: `${at} UTC: not recorded, the stats API could not be read: ${String(err && err.message || err).slice(0, 200)} (checked ${checked})` };
  }
  const ended = clock();
  const key = stampOf(ended);
  const metadata = {
    boundary: iso(boundary), started: iso(started), ended: iso(ended), status: res.status, bytes: body.byteLength,
    encoding: res.headers.get("content-encoding"), checked,
  };
  try {
    await env.RECORDS.put(key, body, { expirationTtl: TTL_S, metadata });
  } catch (err) {
    return { line: `${at} UTC: the reading ${key} (${body.byteLength} bytes) could not be stored: ${String(err && err.message || err).slice(0, 200)}`, error: true };
  }
  return { line: `${at} UTC: recorded ${key}, ${body.byteLength} bytes (checked ${checked})`, recorded: key };
}

// {kind: "index"} | {kind: "body", key} | {status, allow?}: what a request to the route asks for
export function route(method, pathname) {
  if (!pathname.startsWith("/recorder/")) return { status: 404 };
  if (method !== "GET") return { status: 405, allow: "GET" };
  const rest = pathname.slice("/recorder/".length);
  if (rest === "index.json") return { kind: "index" };
  if (KEY_RE.test(rest)) return { kind: "body", key: rest };
  return { status: 404 };
}

// every key held, oldest first, with its metadata and expiry
export async function index(kv) {
  const readings = [];
  let cursor;
  do {
    const page = await kv.list(cursor ? { cursor } : {});
    for (const k of page.keys) {
      if (!KEY_RE.test(k.name)) continue;
      readings.push({ key: k.name, ...(k.metadata || {}), expires: k.expiration ? iso(k.expiration * 1000) : null });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  readings.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { format: 1, readings };
}

const plain = (status, text, extra = {}) =>
  new Response(text, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...extra } });

export default {
  async scheduled(controller, env) {
    if (typeof controller.noRetry === "function") controller.noRetry();   // never a second call of the API
    const result = await record(env, controller.scheduledTime);
    console.log(result.line);
    if (result.error) throw new Error(result.line);
  },
  async fetch(request, env) {
    const want = route(request.method, new URL(request.url).pathname);
    if (want.status === 405) return plain(405, "Method not allowed", { Allow: want.allow });
    if (want.status) return plain(404, "Not found");
    const json = { "Content-Type": "application/json", "Cache-Control": "no-store" };
    if (want.kind === "index") return new Response(JSON.stringify(await index(env.RECORDS)), { headers: json });
    const body = await env.RECORDS.get(want.key, { type: "stream" });
    if (body === null) return plain(404, "Not found");
    return new Response(body, { headers: json });
  },
};
