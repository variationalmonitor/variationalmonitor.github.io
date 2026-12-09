import { ORIGIN, PREFIX, verifyRestoreJob } from "./oidc.js";

const READINGS = PREFIX + "/v1/readings";
// Recorder readings use a 20xx UTC minute key. The prefix excludes its operations keys at listing time.
const KEY_PREFIX = "20";
const KEY = /^20\d{6}T\d{4}Z$/;
const UTC_TIME = /^20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const CURSOR = /^[!-~]{1,4096}$/;
const ENCODINGS = new Set(["identity", "gzip", "x-gzip", "br", "deflate", "zstd"]);
const HEADERS = {
  "Cache-Control": "private, no-store",
  "CDN-Cache-Control": "no-store",
  "Cloudflare-CDN-Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

function send(body, status, type) {
  const headers = new Headers(HEADERS);
  if (type) headers.set("Content-Type", type);
  return new Response(body, { status, headers });
}

function utcTime(value) {
  if (typeof value !== "string" || !UTC_TIME.test(value)) return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return null;
  const normalized = new Date(time).toISOString();
  return value === normalized || value === normalized.replace(".000Z", "Z") ? value : null;
}

function validKey(value) {
  if (typeof value !== "string" || !KEY.test(value)) return false;
  const iso = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}T` +
    `${value.slice(9, 11)}:${value.slice(11, 13)}:00Z`;
  return utcTime(iso) !== null;
}

function reading({ name, metadata, expiration }) {
  const epoch = Number.isSafeInteger(expiration) ? new Date(expiration * 1000) : null;
  return {
    key: name,
    boundary: utcTime(metadata?.boundary),
    started: utcTime(metadata?.started),
    ended: utcTime(metadata?.ended),
    status: metadata?.status === 200 ? 200 : null,
    bytes: Number.isSafeInteger(metadata?.bytes) && metadata.bytes >= 0 ? metadata.bytes : null,
    encoding: ENCODINGS.has(metadata?.encoding) ? metadata.encoding : null,
    expires: epoch && Number.isFinite(epoch.valueOf()) ? epoch.toISOString().replace(".000Z", "Z") : null,
  };
}

async function listPage(records, params) {
  const cursor = params.get("cursor");
  if ([...params.keys()].some(key => key !== "cursor") || params.getAll("cursor").length > 1 ||
      (cursor !== null && !CURSOR.test(cursor))) return send(null, 400);
  const options = { limit: 1000, prefix: KEY_PREFIX };
  if (cursor !== null) options.cursor = cursor;
  const page = await records.list(options);
  if (!Array.isArray(page.keys) || typeof page.list_complete !== "boolean" ||
      (!page.list_complete && (typeof page.cursor !== "string" || !CURSOR.test(page.cursor) ||
                             page.cursor === cursor))) return send(null, 503);
  const readings = page.keys.filter(item => validKey(item?.name)).map(reading);
  return send(JSON.stringify({ readings, cursor: page.list_complete ? null : page.cursor }), 200, "application/json");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method !== "GET" || url.origin !== ORIGIN) return send(null, 404);
    const list = url.pathname === READINGS;
    const key = url.pathname.startsWith(READINGS + "/") ? url.pathname.slice(READINGS.length + 1) : null;
    if (!list && (!validKey(key) || url.search)) return send(null, 404);
    if (!await verifyRestoreJob(request)) return send(null, 404);
    try {
      const { RECORDS } = env;
      if (list) return await listPage(RECORDS, url.searchParams);
      const body = await RECORDS.get(key, "arrayBuffer");
      if (body === null) return send(null, 404);
      if (!(body instanceof ArrayBuffer)) return send(null, 503);
      return send(body, 200, "application/octet-stream");
    } catch {
      return send(null, 503);
    }
  },
};
