// The recorder: a Cloudflare Worker that takes the Omni stats reading when the collector did not, so that a reading
// is not lost while GitHub does not run the collector (tick.yml). ci/recorder.py restore brings what it holds home,
// reading the KV namespace through Cloudflare's API or wrangler. The Worker has no public address.
//
// Cron, minutes 6 and 36 of every hour. For the :00 or :30 boundary just passed it looks for the collector's snapshot
// on the private archive's data branch, with an authenticated GitHub API HEAD under every stamp the
// collector can have given it by now: its stamp is the UTC minute its response ended, so the boundary's minute up to
// the minute of this check. Only an HTTP 200 counts as present. One final HEAD of the data ref distinguishes an
// absent reading from an inaccessible archive. Missing credentials, explicit denial, or an archive ref that returns
// 404 fail the event. If the snapshot is absent or a transient failure interrupts the check, make one GET of the
// stats API (ci/capture.py STATS_URL) under the recorder's own name (HEADERS),
// and a 200 body is stored as it came (no parsing, no compression: the Free plan allows 10 ms of CPU) in the KV
// namespace RECORDS, keyed by the UTC minute its response ended (the collector's stamp rule), with its metadata and a
// 30-day expiry. Any other answer stores nothing and logs one line. Nothing is retried, so the API is asked at most
// once per run; a failed KV write throws, so it shows as a failed event in the dashboard.
//
// The probe: when the key `probe` exists, the run clears it first and then makes its one call whether or not the
// collector's snapshot is there, and writes what came back under `probe-result` (times, status, byte count,
// content-type and content-encoding; never the body). A missing reading is still recorded from that same call. The
// flag is cleared before the call so that a run that fails halfway can never lead to a second probe call.
//
// Config (wrangler.toml): ARCHIVE_REPO and the KV binding RECORDS. VM_ARCHIVE_READ_TOKEN is a Worker secret
// limited to Contents read on the private archive. STATS_URL and ARCHIVE_API_STUB are for local stub runs only.

const STATS_URL = "https://omni-client-api.prod.ap-northeast-1.variational.io/metadata/v2/stats";
// The recorder names itself and the site it works for: it does not pass for the collector's curl. If the API refuses
// a caller that says who it is, the recorder is not to be disguised (AGENTS.md rule 3: the bot check is never worked
// around); the owner asks the team instead. The Accept-Encoding is left to the Workers runtime, which asks for gzip
// (brotli only with a compatibility flag) and decodes the body when it is read, as the collector's curl --compressed
// does; it is not documented to decode zstd or deflate, which curl also offers.
const HEADERS = { "User-Agent": "variational-monitor-recorder (+https://varmonitor.xyz)", Accept: "*/*" };
const GITHUB_API = "https://api.github.com";
const BRANCH = "data";
const PERIOD_MS = 30 * 60e3;
const TTL_S = 30 * 86400;
const CHECK_TIMEOUT_MS = 10e3;
const FETCH_TIMEOUT_MS = 60e3;     // curl -m 60 in ci/capture.py
const KEY_RE = /^\d{8}T\d{4}Z$/;
const PROBE = "probe";
const PROBE_RESULT = "probe-result";

const pad = (n) => String(n).padStart(2, "0");

// workerd takes every named export of this module for an entrypoint, which must be a function: constants are
// exported through this one, for the tests
export function constants() {
  return { STATS_URL, HEADERS, GITHUB_API, BRANCH, PERIOD_MS, TTL_S, CHECK_TIMEOUT_MS, FETCH_TIMEOUT_MS, KEY_RE, PROBE,
    PROBE_RESULT };
}

// the :00 or :30 boundary at or before t (ms)
export function boundaryOf(t) {
  return Math.floor(t / PERIOD_MS) * PERIOD_MS;
}

// the collector's stamp of a moment: its UTC minute, 20261201T1006Z
export function stampOf(t) {
  const d = new Date(t);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}Z`;
}

const iso = (t) => new Date(t).toISOString();
const short = (err) => String((err && err.message) || err).slice(0, 200);

// every stamp the collector's snapshot of `boundary` can have at `now`: the boundary's minute up to now's, at most
// to the last minute before the next boundary
export function candidates(boundary, now) {
  const last = Math.min(now, boundary + PERIOD_MS - 60e3);
  const out = [];
  for (let t = boundary; t <= last; t += 60e3) out.push(stampOf(t));
  return out.length ? out : [stampOf(boundary)];
}

async function archiveHead(url, token, signal) {
  try {
    const res = await fetch(url, {
      method: "HEAD",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "User-Agent": "variational-monitor-recorder",
        "X-GitHub-Api-Version": "2026-03-10",
      },
      cache: "no-store",
      redirect: "manual",
      signal,
    });
    if (res.status === 403 && (res.headers.has("retry-after") || res.headers.get("x-ratelimit-remaining") === "0")) {
      return "rate-limited";
    }
    return res.status;
  } catch (err) {
    return err && err.name === "TimeoutError" ? "timeout" : "error";
  }
}

// Contents HEAD returns the status without downloading a snapshot or listing the growing archive directory.
async function collectorHas(api, repo, token, stamps) {
  const base = `${api}/repos/${repo}`;
  const seen = [];
  const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
  for (const stamp of stamps) {
    const status = await archiveHead(`${base}/contents/snapshots/${stamp}.json.gz?ref=${BRANCH}`, token, signal);
    seen.push(`${stamp.slice(9, 13)}:${status}`);
    if (status === 200) return { present: stamp, seen };
    if (status !== 404) return { present: null, seen, unavailable: status };
  }
  const status = await archiveHead(`${base}/git/ref/heads/${BRANCH}`, token, signal);
  seen.push(`${BRANCH}:${status}`);
  return { present: null, seen, unavailable: status === 200 ? undefined : status };
}

// the one call of the stats API: {status, body, bytes, contentType, contentEncoding, started, ended} or, when it could
// not be made or read, {error, started, ended}
export async function callApi(url, clock = Date.now) {
  const started = clock();
  try {
    const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    const body = await res.arrayBuffer();
    return { status: res.status, body, bytes: body.byteLength, contentType: res.headers.get("content-type"),
      contentEncoding: res.headers.get("content-encoding"), started, ended: clock() };
  } catch (err) {
    return { error: short(err), started, ended: clock() };
  }
}

// true when the probe flag was there and is now cleared; a flag that cannot be read or cleared means no probe
export async function takeProbe(kv) {
  try {
    if ((await kv.get(PROBE)) === null) return { probing: false };
  } catch (err) {
    return { probing: false, note: `the probe flag could not be read: ${short(err)}` };
  }
  try {
    await kv.delete(PROBE);
  } catch (err) {
    return { probing: false, note: `the probe flag could not be cleared, so no probe: ${short(err)}` };
  }
  return { probing: true };
}

// what one scheduled run does; returns {line, recorded?, probed?, error?}. Never throws.
export async function record(env, scheduledTime, clock = Date.now) {
  const boundary = boundaryOf(scheduledTime);
  const at = iso(boundary).slice(11, 16);
  const repo = env.ARCHIVE_REPO;
  if (!repo || !/^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9_.-]*$/i.test(repo)) {
    return { line: "ARCHIVE_REPO must name the private archive in wrangler.toml", error: true };
  }
  const stub = env.ARCHIVE_API_STUB;
  if (stub && !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(stub)) {
    return { line: "ARCHIVE_API_STUB must be a local IPv4 loopback origin", error: true };
  }
  const token = stub ? "local-test-token" : env.VM_ARCHIVE_READ_TOKEN?.trim();
  if (!token || /\s/.test(token)) return { line: "VM_ARCHIVE_READ_TOKEN is missing or invalid", error: true };
  const check = await collectorHas(stub || GITHUB_API, repo, token, candidates(boundary, clock()));
  const checked = check.seen.join(" ");
  if (check.unavailable === 401 || check.unavailable === 403) {
    return { line: `${at} UTC: archive rejected VM_ARCHIVE_READ_TOKEN (checked ${checked})`, error: true };
  }
  if (check.unavailable === 404) {
    return { line: `${at} UTC: private archive data ref was not found with VM_ARCHIVE_READ_TOKEN (checked ${checked})`, error: true };
  }
  const kv = env.RECORDS;
  const probe = await takeProbe(kv);
  const note = probe.note ? `; ${probe.note}` : "";
  if (check.present && !probe.probing) {
    return { line: `${at} UTC: the collector's ${check.present} is on the private archive, nothing to do${note}` };
  }
  const call = await callApi(env.STATS_URL || STATS_URL, clock);
  const parts = [];
  if (check.unavailable !== undefined) parts.push("archive could not confirm the reading");
  let error = false;
  let recorded;
  if (probe.probing) {
    const result = {
      at: iso(call.ended), started: iso(call.started), boundary: iso(boundary), status: call.status ?? null,
      bytes: call.bytes ?? null, content_type: call.contentType ?? null, content_encoding: call.contentEncoding ?? null,
      error: call.error ?? null, collector_snapshot: check.present, checked,
    };
    try {
      await kv.put(PROBE_RESULT, JSON.stringify(result), { expirationTtl: TTL_S });
      parts.push(`probe: ${call.error ? `no answer (${call.error})` : `HTTP ${call.status}, ${call.bytes} bytes`}, written to ${PROBE_RESULT}`);
    } catch (err) {
      parts.push(`probe: the result could not be stored: ${short(err)}`);
      error = true;
    }
  }
  if (check.present) {
    parts.push(`the collector's ${check.present} is on the private archive, nothing recorded`);
  } else if (call.error) {
    parts.push(`not recorded, the stats API could not be read: ${call.error}`);
  } else if (call.status !== 200) {
    parts.push(`not recorded, the stats API answered HTTP ${call.status}`);
  } else {
    const key = stampOf(call.ended);
    const metadata = {
      boundary: iso(boundary), started: iso(call.started), ended: iso(call.ended), status: call.status,
      bytes: call.bytes, encoding: call.contentEncoding, checked,
    };
    try {
      await kv.put(key, call.body, { expirationTtl: TTL_S, metadata });
      parts.push(`recorded ${key}, ${call.bytes} bytes`);
      recorded = key;
    } catch (err) {
      parts.push(`the reading ${key} (${call.bytes} bytes) could not be stored: ${short(err)}`);
      error = true;
    }
  }
  return { line: `${at} UTC: ${parts.join("; ")} (checked ${checked})${note}`, recorded, probed: probe.probing, error };
}

export default {
  async scheduled(controller, env) {
    if (typeof controller.noRetry === "function") controller.noRetry();   // never a second call of the API
    const result = await record(env, controller.scheduledTime);
    console.log(result.line);
    if (result.error) throw new Error(result.line);
  },
  async fetch() {
    return new Response("Not found", { status: 404 });
  },
};
