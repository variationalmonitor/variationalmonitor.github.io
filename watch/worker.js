// The watch: a Cloudflare Worker that runs at :15 and :45 each hour and sends the owner a Telegram message when
//   - the hourly build has not reached the site (one build missed, at the first run after it should have landed: the
//     hourly publish lands by about :10, reading the treasury for up to 150 s; the watch allows 12 minutes), with the
//     link to the open gate issues and whether the site still answers;
//   - the data is stale (data_as_of older than stale_after_minutes) or meta.json cannot be read, as before;
//   - the live relay (<SITE_URL>/live/state.json) stops: unreachable, or its clock (src.ticks.last_at) more than five
//     minutes old. One message when it stops and one when it is back, remembered in the KV namespace bound as OPS (key
//     `watch`); without that binding, one message an hour while it lasts and none for its return.
// The relay raises its own alarms (a venue down, a reader failing, the docs unread) through the Notify entrypoint below;
// the watch is the outside check that the relay is alive at all.
//
// The build checks are stateless: whether to send follows from the clock and data_as_of. Stale: one message on the first
// check after the data went stale, then one every 6 hours while it lasts. Unreadable: one message per hour, on the :15
// check. A file is read up to three times, 5 seconds apart, before it counts as unreadable.
//
// Config (wrangler.toml): SITE_URL, GATE_ISSUES_URL. Secrets, set by the owner with `wrangler secret put`:
// TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID. Without them the message is only logged. A failed send throws, so it shows in
// the Worker's logs. Every request gets 404: the Worker has no public address.
//
// The relay (relay/worker.js) tells the owner through the same path: watch/entry.js, the deployed entry, adds a Notify
// entrypoint that only a service binding reaches (no route, no workers.dev, no HTTP path), and it calls relayNotice.

const SLOT_MS = 30 * 60e3;       // the cron's spacing
const REPEAT_MS = 6 * 3600e3;    // while stale, one message per 6 hours
const HOUR = 3600e3;
const LAND_MS = 12 * 60e3;       // the hourly build is live by :12 (its deploy lands at about :06 to :10)
const RELAY_STOPPED_MS = 5 * 60e3;
const ATTEMPTS = 3;
const PAUSE_MS = 5000;
const MEMO_KEY = "watch";

const pad = (n) => String(n).padStart(2, "0");

export function utc(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}
const hhmm = (ms) => utc(ms).slice(11);

export function age(ms) {
  const min = Math.floor(ms / 60e3);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} h ${min % 60} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

const hostOf = (site) => site.replace(/^https?:\/\//, "").replace(/\/+$/, "");
const sleepFor = (ms) => new Promise((r) => setTimeout(r, ms));

/** A JSON file of the site, read up to three times: {ok: true, doc} or {ok: false, why}. */
async function readJson(url, sleep) {
  let why = "";
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const res = await fetch(`${url}?t=${Date.now()}`, { headers: { "Cache-Control": "no-cache", "User-Agent": "variational-monitor-watch" } });
      if (res.ok) return { ok: true, doc: await res.json() };
      why = `HTTP ${res.status}`;
    } catch (err) {
      why = err instanceof SyntaxError ? "it is not JSON" : String(err && err.message || err);
      if (err instanceof SyntaxError) return { ok: false, why };
    }
    if (attempt < ATTEMPTS) await sleep(PAUSE_MS);
  }
  return { ok: false, why };
}

// {ok: true, asOf, staleAfterMin} or {ok: false, why}
export async function readMeta(site, sleep = sleepFor) {
  const r = await readJson(`${site.replace(/\/+$/, "")}/data/meta.json`, sleep);
  if (!r.ok) return r;
  const meta = r.doc, asOf = Date.parse(meta && meta.data_as_of), staleAfterMin = meta && meta.stale_after_minutes;
  if (Number.isFinite(asOf) && Number.isFinite(staleAfterMin) && staleAfterMin > 0) return { ok: true, asOf, staleAfterMin };
  return { ok: false, why: "it has no data_as_of or stale_after_minutes" };
}

// {ok: true, tickAt (ms or null)} or {ok: false, why}: the relay's snapshot and the time of its last tick
export async function readRelay(site, sleep = sleepFor) {
  const r = await readJson(`${site.replace(/\/+$/, "")}/live/state.json`, sleep);
  if (!r.ok) return r;
  const t = Date.parse(r.doc && r.doc.src && r.doc.src.ticks && r.doc.src.ticks.last_at);
  return { ok: true, tickAt: Number.isFinite(t) ? t : null };
}

// {send, text}: what this check reports, from what was read and the check's scheduled time
export function verdict(site, read, now) {
  const host = hostOf(site);
  if (!read.ok) {
    const onTheHour = new Date(now).getUTCMinutes() < 30;
    return { send: onTheHour, text: `${host}/data/meta.json could not be read at ${utc(now)} (${read.why}).` };
  }
  const old = now - read.asOf;
  const over = old - read.staleAfterMin * 60e3;          // how long it has been stale
  const text = `The data on ${host} is ${age(old)} old, as of ${utc(read.asOf)}.`;
  if (over <= 0) return { send: false, text };
  const r = over % REPEAT_MS;                              // one check in each window (k x 6 h, k x 6 h + 30 min]
  return { send: r > 0 && r <= SLOT_MS, text };
}

/** One hourly build missed: {send, text}, sent at the first check after the build should have landed (by :12), and
 *  only when exactly one is missing (two and more are the stale message's). */
export function heldVerdict(site, read, now) {
  if (!read.ok) return { send: false, text: "" };
  const due = Math.floor((now - LAND_MS) / HOUR) * HOUR;   // the latest hourly build that should be live by now
  const missed = Math.round((due - Math.floor(read.asOf / HOUR) * HOUR) / HOUR);
  const text = `The ${hhmm(due)} build has not reached ${hostOf(site)}: the data is still as of ${utc(read.asOf)}, so the gate has probably held it.`;
  return { send: missed === 1 && now - (due + LAND_MS) < SLOT_MS, text, missed };
}

/** The live relay: {send, text, memo}. `memo` (KV, or null without the binding): {down_since, told}. */
export function relayVerdict(site, read, now, memo) {
  const host = hostOf(site);
  const stopped = !read.ok || (read.tickAt !== null && now - read.tickAt > RELAY_STOPPED_MS);
  const why = !read.ok ? `${host}/live/state.json does not answer (${read.why})` : `its clock stopped at ${utc(read.tickAt)}`;
  const text = `The live relay has stopped: ${why}. The $VAR page's live figures, the volume and the treasury's inflow stand still until it is back.`;
  if (memo === null) return { send: stopped && new Date(now).getUTCMinutes() < 30, text, memo: null };
  const m = memo || {};
  if (stopped) {
    if (m.told) return { send: false, text, memo: m };
    const since = read.ok && read.tickAt !== null ? read.tickAt : now;
    return { send: true, text, memo: { down_since: since, told: true } };
  }
  if (m.told) return { send: true, text: `The live relay is back: it answers and its clock moves (it had stopped about ${age(now - m.down_since)} ago).`, memo: {} };
  return { send: false, text: "", memo: m };
}

async function siteAnswers(site) {
  try {
    const res = await fetch(`${site.replace(/\/+$/, "")}/?t=${Date.now()}`, { headers: { "Cache-Control": "no-cache", "User-Agent": "variational-monitor-watch" } });
    return res.ok ? "The site itself still answers with the last good build." : `The site itself does not answer (HTTP ${res.status}).`;
  } catch (e) {
    return `The site itself does not answer (${String(e && e.message || e).slice(0, 80)}).`;
  }
}

async function notify(env, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
    console.log(`no Telegram secrets set; not sent: ${text}`);
    return false;
  }
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, disable_web_page_preview: true }),
  });
  if (!res.ok) throw new Error(`Telegram sendMessage failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return true;
}

const NOTICE_MAX = 600;

/** A message from the relay: a short line of text, sent as it is (it already names the relay). Returns true when sent. */
export async function relayNotice(env, text) {
  if (typeof text !== "string" || !text.trim()) return false;
  const line = text.trim().slice(0, NOTICE_MAX);
  return notify(env, line.startsWith("varmonitor relay:") ? line : `varmonitor relay: ${line}`);
}

export default {
  async scheduled(controller, env) {
    if (!env.SITE_URL) throw new Error("SITE_URL is not set in wrangler.toml");
    const now = controller.scheduledTime, out = [];
    // the build: one missed (earlier, with where to look), or stale and unreadable as before
    const read = await readMeta(env.SITE_URL);
    const held = heldVerdict(env.SITE_URL, read, now), stale = verdict(env.SITE_URL, read, now);
    const build = held.send ? held : stale;
    if (build.send) {
      const issues = env.GATE_ISSUES_URL ? ` The gate's first failing lines are in its open issues: ${env.GATE_ISSUES_URL}` : "";
      out.push(`${build.text} ${await siteAnswers(env.SITE_URL)}${read.ok ? issues : ""}`);
    } else console.log(`${read.ok ? "checked" : "unreadable, reported on the hour"}: ${stale.text}`);
    // the relay: stopped or back, remembered in OPS when the binding is there
    const relay = await readRelay(env.SITE_URL);
    let memo = null;
    if (env.OPS) { try { memo = JSON.parse((await env.OPS.get(MEMO_KEY)) || "{}"); } catch { memo = {}; } }
    const rv = relayVerdict(env.SITE_URL, relay, now, memo);
    if (env.OPS && JSON.stringify(rv.memo) !== JSON.stringify(memo)) await env.OPS.put(MEMO_KEY, JSON.stringify(rv.memo));
    if (rv.send) out.push(rv.text);
    for (const text of out) if (await notify(env, text)) console.log(`sent: ${text}`);
  },
  async fetch() {
    return new Response("Not found", { status: 404 });
  },
};
