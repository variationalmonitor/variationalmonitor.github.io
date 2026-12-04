// The watch: a Cloudflare Worker that reads <SITE_URL>/data/meta.json every 30 minutes and sends a Telegram message
// when the data is stale (data_as_of older than stale_after_minutes) or the file cannot be read.
//
// Stateless: whether to send follows from the clock alone. Stale: one message on the first check after the data went
// stale, then one every 6 hours while it lasts. Unreadable: one message per hour, on the :00 check. The file is read
// up to three times, 5 seconds apart, before it counts as unreadable.
//
// Config (wrangler.toml): SITE_URL. Secrets, set by the owner with `wrangler secret put`: TELEGRAM_BOT_TOKEN and
// TELEGRAM_CHAT_ID. Without them the message is only logged. A failed send throws, so it shows in the Worker's logs.
// Every request gets 404: the Worker has no public address.
//
// The relay (relay/worker.js) tells the owner through the same path: watch/entry.js, the deployed entry, adds a Notify
// entrypoint that only a service binding reaches (no route, no workers.dev, no HTTP path), and it calls relayNotice.

const SLOT_MS = 30 * 60e3;       // the cron's spacing
const REPEAT_MS = 6 * 3600e3;    // while stale, one message per 6 hours
const ATTEMPTS = 3;
const PAUSE_MS = 5000;

const pad = (n) => String(n).padStart(2, "0");

export function utc(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

export function age(ms) {
  const min = Math.floor(ms / 60e3);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} h ${min % 60} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

const hostOf = (site) => site.replace(/^https?:\/\//, "").replace(/\/+$/, "");

// {ok: true, asOf, staleAfterMin} or {ok: false, why}
export async function readMeta(site, sleep = (ms) => new Promise((r) => setTimeout(r, ms))) {
  const url = `${site.replace(/\/+$/, "")}/data/meta.json?t=${Date.now()}`;
  let why = "";
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, { headers: { "Cache-Control": "no-cache", "User-Agent": "variational-monitor-watch" } });
      if (res.ok) {
        const meta = await res.json();
        const asOf = Date.parse(meta && meta.data_as_of);
        const staleAfterMin = meta && meta.stale_after_minutes;
        if (Number.isFinite(asOf) && Number.isFinite(staleAfterMin) && staleAfterMin > 0) return { ok: true, asOf, staleAfterMin };
        return { ok: false, why: "it has no data_as_of or stale_after_minutes" };   // a broken file is not retried
      }
      why = `HTTP ${res.status}`;
    } catch (err) {
      why = err instanceof SyntaxError ? "it is not JSON" : String(err && err.message || err);
      if (err instanceof SyntaxError) break;
    }
    if (attempt < ATTEMPTS) await sleep(PAUSE_MS);
  }
  return { ok: false, why };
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
    const read = await readMeta(env.SITE_URL);
    const { send, text } = verdict(env.SITE_URL, read, controller.scheduledTime);
    if (!send) {
      console.log(`${read.ok ? "checked" : "unreadable, reported on the hour"}: ${text}`);
      return;
    }
    if (await notify(env, text)) console.log(`sent: ${text}`);
  },
  async fetch() {
    return new Response("Not found", { status: 404 });
  },
};
