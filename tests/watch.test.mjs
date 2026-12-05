// watch/worker.js with a stubbed fetch: a missed hourly build reported at the first check after it should have landed,
// with the gate issues' link and whether the site answers; stale data once at first and then every 6 hours; unreadable
// once an hour; the live relay stopped and back, once each (remembered in OPS), or hourly without the binding; no
// Telegram secrets = log only; every request gets 404. Telegram is never called.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, { verdict, heldVerdict, relayVerdict, age, utc } from "../watch/worker.js";

const SITE = "https://example.com";
const ISSUES = "https://github.com/o/r/issues?q=is%3Aissue+is%3Aopen+label%3Aqa-gate";
const SECRETS = { SITE_URL: SITE, TELEGRAM_BOT_TOKEN: "bot-token", TELEGRAM_CHAT_ID: "42" };
const AS_OF = "2026-11-30T09:00:00Z";
const T = (iso) => Date.parse(iso);

// replies: what meta.json answers to each read (an object is served as JSON, a number is a bare status, an Error
// throws); relay: what /live/state.json answers (a function of the check's time, or a status); site: the home page's status
function stub(t, replies, { relay = (now) => ({ t: "snap", src: { ticks: { last_at: new Date(now - 10e3).toISOString() } } }), site = 200 } = {}) {
  const calls = { meta: [], relay: [], home: [], telegram: [], logs: [] };
  let now = 0;
  calls.at = (ms) => { now = ms; };
  t.mock.method(globalThis, "setTimeout", (fn) => { fn(); return 0; });
  t.mock.method(console, "log", (line) => calls.logs.push(line));
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith("https://api.telegram.org/")) {
      calls.telegram.push({ url: u, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (u.includes("/live/state.json")) {
      calls.relay.push(u);
      const r = typeof relay === "function" ? relay(now) : relay;
      if (r instanceof Error) throw r;
      return typeof r === "number" ? new Response("nope", { status: r }) : new Response(JSON.stringify(r), { status: 200 });
    }
    if (!u.includes("/data/meta.json")) { calls.home.push(u); return new Response("<html>", { status: site }); }
    calls.meta.push(u);
    const reply = replies.length > 1 ? replies.shift() : replies[0];
    if (reply instanceof Error) throw reply;
    if (typeof reply === "number") return new Response("nope", { status: reply });
    if (typeof reply === "string") return new Response(reply, { status: 200 });
    return new Response(JSON.stringify(reply), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  return calls;
}
async function run(calls, iso, env = SECRETS) { calls.at(T(iso)); await worker.scheduled({ scheduledTime: T(iso) }, env); }
const kv = () => { const m = new Map(); return { m, get: async (k) => (m.has(k) ? m.get(k) : null), put: async (k, v) => { m.set(k, v); } }; };

const meta = (asOf = AS_OF, stale = 120) => ({ built_at: asOf, data_as_of: asOf, stale_after_minutes: stale });

test("the watch runs at :15 and :45, after the hourly deploy lands (about :06 to :10)", () => {
  const toml = readFileSync(new URL("../watch/wrangler.toml", import.meta.url), "utf8");
  assert.match(toml, /crons = \["15,45 \* \* \* \*"\]/);
  assert.match(toml, /GATE_ISSUES_URL = "https:\/\/github\.com\/variationalmonitor\/variationalmonitor\.github\.io\/issues\?q=is%3Aissue\+is%3Aopen\+label%3Aqa-gate"/);
});

test("fresh data sends nothing and reads <site>/data/meta.json with a cache-busting query", async (t) => {
  const calls = stub(t, [meta("2026-11-30T10:00:00Z")]);
  await run(calls, "2026-11-30T10:45:00Z");
  assert.equal(calls.telegram.length, 0);
  assert.match(calls.meta[0], /^https:\/\/example\.com\/data\/meta\.json\?t=\d+$/);
});

test("one missed hourly build: told at the first check after it should have landed, with the gate issues and whether the site answers", async (t) => {
  const calls = stub(t, [meta()]);
  await run(calls, "2026-11-30T09:45:00Z", { ...SECRETS, GATE_ISSUES_URL: ISSUES });
  assert.equal(calls.telegram.length, 0, "the 09:00 build is there");
  await run(calls, "2026-11-30T10:15:00Z", { ...SECRETS, GATE_ISSUES_URL: ISSUES });
  assert.equal(calls.telegram.length, 1);
  assert.equal(calls.telegram[0].body.text, "The 10:00 UTC build has not reached example.com: the data is still as of 2026-11-30 09:00 UTC, so the gate has " +
    `probably held it. The site itself still answers with the last good build. The gate's first failing lines are in its open issues: ${ISSUES}`);
  await run(calls, "2026-11-30T10:45:00Z", { ...SECRETS, GATE_ISSUES_URL: ISSUES });
  await run(calls, "2026-11-30T11:15:00Z", { ...SECRETS, GATE_ISSUES_URL: ISSUES });
  assert.equal(calls.telegram.length, 2, "not again at :45; at 11:15 it is the stale message's turn (two missed, 2 h 15 min old)");
  assert.match(calls.telegram[1].body.text, /^The data on example\.com is 2 h 15 min old, as of 2026-11-30 09:00 UTC\. The site itself still answers/);
});

test("a held build while the site itself does not answer says so", async (t) => {
  const calls = stub(t, [meta()], { site: 522 });
  await run(calls, "2026-11-30T10:15:00Z");
  assert.match(calls.telegram[0].body.text, /The site itself does not answer \(HTTP 522\)\.$/);
});

test("the held-build rule: exactly one build missed, at the first check past :08", () => {
  const read = { ok: true, asOf: T("2026-11-30T09:00:00Z"), staleAfterMin: 120 };
  const sent = [];
  for (let ms = T("2026-11-30T09:15:00Z"); ms <= T("2026-11-30T13:45:00Z"); ms += 30 * 60e3) if (heldVerdict(SITE, read, ms).send) sent.push(new Date(ms).toISOString().slice(11, 16));
  assert.deepEqual(sent, ["10:15"]);
  // a build from a push at :35 counts for its hour
  assert.equal(heldVerdict(SITE, { ok: true, asOf: T("2026-11-30T09:30:00Z") }, T("2026-11-30T10:15:00Z")).send, true);
  assert.equal(heldVerdict(SITE, { ok: true, asOf: T("2026-11-30T10:00:00Z") }, T("2026-11-30T10:15:00Z")).send, false);
  // the deploy lands at about :06 to :10 (the treasury read for the $VAR page takes up to 150 s): 12 minutes allowed
  assert.equal(heldVerdict(SITE, read, T("2026-11-30T10:11:00Z")).send, false, "not before :12");
});

test("stale data: one message at first, then one every 6 hours, over two days of half-hourly checks (after the held one)", async (t) => {
  const calls = stub(t, [meta()]);
  const sentAt = [];
  for (let ms = T("2026-11-30T09:45:00Z"); ms <= T("2026-12-02T09:15:00Z"); ms += 30 * 60e3) {
    const before = calls.telegram.length;
    await run(calls, new Date(ms).toISOString());
    if (calls.telegram.length > before) sentAt.push(new Date(ms).toISOString().slice(0, 16));
  }
  assert.deepEqual(sentAt, ["2026-11-30T10:15", "2026-11-30T11:15", "2026-11-30T17:15", "2026-11-30T23:15", "2026-12-01T05:15",
    "2026-12-01T11:15", "2026-12-01T17:15", "2026-12-01T23:15", "2026-12-02T05:15"]);
});

test("an as-of time off the half hour still gives one stale message per 6-hour window", () => {
  const read = { ok: true, asOf: T("2026-11-30T09:07:00Z"), staleAfterMin: 120 };
  const sent = [];
  for (let ms = T("2026-11-30T11:15:00Z"); ms < T("2026-11-30T23:15:00Z"); ms += 30 * 60e3) {
    if (verdict(SITE, read, ms).send) sent.push(new Date(ms).toISOString().slice(11, 16));
  }
  assert.deepEqual(sent, ["11:15", "17:15"]);
});

test("an unreadable file is tried three times and reported once an hour, on the :15 check", async (t) => {
  const calls = stub(t, [503]);
  await run(calls, "2026-11-30T10:45:00Z");
  assert.equal(calls.meta.length, 3);
  assert.equal(calls.telegram.length, 0);
  await run(calls, "2026-11-30T11:15:00Z");
  assert.equal(calls.telegram.length, 1);
  assert.equal(calls.telegram[0].body.text, "example.com/data/meta.json could not be read at 2026-11-30 11:15 UTC (HTTP 503). The site itself still answers with the last good build.");
});

test("a network error, a non-JSON answer and a file without data_as_of all count as unreadable", async (t) => {
  for (const [reply, why] of [[new TypeError("network down"), "network down"], ["<html>", "it is not JSON"],
    [{ built_at: AS_OF }, "it has no data_as_of or stale_after_minutes"]]) {
    const calls = stub(t, [reply]);
    await run(calls, "2026-11-30T12:15:00Z");
    assert.equal(calls.telegram.length, 1, why);
    assert.ok(calls.telegram[0].body.text.includes(`(${why}).`), calls.telegram[0].body.text);
    t.mock.restoreAll();
  }
});

test("a read that fails once and then succeeds is not reported", async (t) => {
  const calls = stub(t, [502, meta("2026-11-30T10:00:00Z")]);
  await run(calls, "2026-11-30T10:15:00Z");
  assert.equal(calls.meta.length, 2);
  assert.equal(calls.telegram.length, 0);
});

test("the relay stopped: one message when it stops, none while it lasts, one when it is back (remembered in OPS)", async (t) => {
  let down = false;
  const calls = stub(t, [meta("2026-11-30T10:00:00Z")], { relay: (now) => (down ? 522 : { src: { ticks: { last_at: new Date(now - 15e3).toISOString() } } }) });
  const OPS = kv(), env = { ...SECRETS, OPS };
  await run(calls, "2026-11-30T10:15:00Z", env);
  assert.equal(calls.telegram.length, 0);
  down = true;
  await run(calls, "2026-11-30T10:45:00Z", env);
  assert.equal(calls.relay.length, 1 + 3, "tried three times before it counts as stopped");
  assert.equal(calls.telegram.length, 1);
  assert.equal(calls.telegram[0].body.text, "The live relay has stopped: example.com/live/state.json does not answer (HTTP 522). The $VAR page's live figures, the volume and the treasury's inflow stand still until it is back.");
  assert.equal(JSON.parse(OPS.m.get("watch")).told, true);
  const relayLines = () => calls.telegram.map((x) => x.body.text).filter((x) => x.includes("live relay"));
  for (const iso of ["2026-11-30T11:15:00Z", "2026-11-30T11:45:00Z", "2026-11-30T12:15:00Z"]) await run(calls, iso, env);
  assert.equal(relayLines().length, 1, "not one every run");
  down = false;
  await run(calls, "2026-11-30T12:45:00Z", env);
  assert.equal(relayLines().length, 2);
  assert.equal(relayLines()[1], "The live relay is back: it answers and its clock moves (it had stopped about 2 h 0 min ago).");
  assert.deepEqual(JSON.parse(OPS.m.get("watch")), {});
  await run(calls, "2026-11-30T13:15:00Z", env);
  assert.equal(relayLines().length, 2);
});

test("a relay that answers but whose clock stopped is stopped too, dated from its last tick", () => {
  const now = T("2026-11-30T10:45:00Z");
  const v = relayVerdict(SITE, { ok: true, tickAt: T("2026-11-30T10:31:00Z") }, now, {});
  assert.equal(v.send, true);
  assert.match(v.text, /its clock stopped at 2026-11-30 10:31 UTC/);
  assert.equal(v.memo.down_since, T("2026-11-30T10:31:00Z"));
  assert.equal(relayVerdict(SITE, { ok: true, tickAt: now - 4 * 60e3 }, now, {}).send, false, "four minutes is still a slow tick");
  assert.equal(relayVerdict(SITE, { ok: true, tickAt: null }, now, {}).send, false, "a relay without the field is taken as alive");
});

test("without the OPS binding: one message an hour while the relay is stopped, none for its return", () => {
  const sent = [];
  for (let ms = T("2026-11-30T10:15:00Z"); ms <= T("2026-11-30T12:45:00Z"); ms += 30 * 60e3) if (relayVerdict(SITE, { ok: false, why: "HTTP 522" }, ms, null).send) sent.push(new Date(ms).toISOString().slice(11, 16));
  assert.deepEqual(sent, ["10:15", "11:15", "12:15"]);
  assert.equal(relayVerdict(SITE, { ok: true, tickAt: T("2026-11-30T12:45:00Z") }, T("2026-11-30T12:45:00Z"), null).send, false);
});

test("without the Telegram secrets the message is logged and nothing is sent", async (t) => {
  const calls = stub(t, [meta()]);
  await run(calls, "2026-11-30T11:15:00Z", { SITE_URL: SITE });
  assert.equal(calls.telegram.length, 0);
  assert.ok(calls.logs.some((l) => l.includes("not sent: The data on example.com is 2 h 15 min old")));
});

test("a failed Telegram send throws, so it shows in the Worker's logs", async (t) => {
  const calls = stub(t, [meta()]);
  const original = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init) =>
    String(url).startsWith("https://api.telegram.org/") ? new Response("bad", { status: 401 }) : original(url, init));
  calls.at(T("2026-11-30T11:15:00Z"));
  await assert.rejects(worker.scheduled({ scheduledTime: T("2026-11-30T11:15:00Z") }, SECRETS), /Telegram sendMessage failed: HTTP 401/);
});

test("no SITE_URL throws", async () => {
  await assert.rejects(worker.scheduled({ scheduledTime: T("2026-11-30T11:45:00Z") }, {}), /SITE_URL is not set/);
});

test("ages and times read plainly", () => {
  assert.equal(age(45 * 60e3), "45 min");
  assert.equal(age(150 * 60e3), "2 h 30 min");
  assert.equal(age((50 * 60 + 5) * 60e3), "2 d 2 h");
  assert.equal(utc(T("2026-12-01T00:05:00Z")), "2026-12-01 00:05 UTC");
});

test("any request to the Worker gets 404", async () => {
  const res = await worker.fetch(new Request("https://example.invalid/anything"), SECRETS);
  assert.equal(res.status, 404);
});

// ---- audit B35, B36 (5 Dec 2026): a message counts as sent only once Telegram took it; "back" needs a recent tick;
// every read has a deadline, and the build's check and the relay's check never wait on each other
import * as watchModule from "../watch/worker.js";
const LIMITS = watchModule.LIMITS || {};

test("a stopped-relay message Telegram refused is not remembered as told: the next check sends it again", async (t) => {
  const calls = stub(t, [meta("2026-11-30T10:00:00Z")], { relay: 522 });
  const OPS = kv(), env = { ...SECRETS, OPS };
  const original = globalThis.fetch;
  let refuse = true;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).startsWith("https://api.telegram.org/") && refuse) return new Response("busy", { status: 503 });
    return original(url, init);
  });
  calls.at(T("2026-11-30T10:15:00Z"));
  await assert.rejects(worker.scheduled({ scheduledTime: T("2026-11-30T10:15:00Z") }, env), /HTTP 503/);
  assert.notEqual(JSON.parse(OPS.m.get("watch") || "{}").told, true, "not told: Telegram refused it");
  refuse = false;
  await run(calls, "2026-11-30T10:45:00Z", env);
  const lines = calls.telegram.map((x) => x.body.text).filter((x) => x.includes("live relay has stopped"));
  assert.equal(lines.length, 1, "sent on the next check");
  assert.equal(JSON.parse(OPS.m.get("watch")).told, true);
  assert.equal(JSON.parse(OPS.m.get("watch")).down_since, T("2026-11-30T10:15:00Z"), "dated from the first check that saw it");
});

test("after a known outage, an answer without a tick time is not \"back\"; a recent tick is", () => {
  const now = T("2026-11-30T12:45:00Z"), memo = { down_since: T("2026-11-30T10:45:00Z"), told: true };
  const none = relayVerdict(SITE, { ok: true, tickAt: null }, now, memo);
  assert.equal(none.send, false);
  assert.deepEqual(none.memo, memo, "still remembered as stopped");
  assert.equal(relayVerdict(SITE, { ok: true, tickAt: now - 10 * 60e3 }, now, memo).send, false, "an old tick is still stopped");
  const back = relayVerdict(SITE, { ok: true, tickAt: now - 10e3 }, now, memo);
  assert.equal(back.send, true);
  assert.match(back.text, /^The live relay is back/);
});

test("a read that never answers ends at its deadline, and the relay check still runs and is told", { timeout: 5000 }, async (t) => {
  const saved = { ...LIMITS };
  t.after(() => Object.assign(LIMITS, saved));
  Object.assign(LIMITS, { readMs: 30, sendMs: 200 });
  const calls = stub(t, [meta("2026-11-30T10:00:00Z")], { relay: 522 });
  const original = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url, init = {}) =>
    String(url).includes("/data/meta.json") ? new Promise(() => {}) : original(url, init));
  const OPS = kv();
  await run(calls, "2026-11-30T10:45:00Z", { ...SECRETS, OPS });
  assert.equal(calls.telegram.length, 1);
  assert.match(calls.telegram[0].body.text, /^The live relay has stopped/);
});

test("a relay that never answers does not hold the build's message", { timeout: 5000 }, async (t) => {
  const saved = { ...LIMITS };
  t.after(() => Object.assign(LIMITS, saved));
  Object.assign(LIMITS, { readMs: 30, sendMs: 200 });
  const calls = stub(t, [meta()]);
  const original = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url, init = {}) =>
    String(url).includes("/live/state.json") ? new Promise(() => {}) : original(url, init));
  await run(calls, "2026-11-30T10:15:00Z", { ...SECRETS, OPS: kv() });
  const texts = calls.telegram.map((x) => x.body.text);
  assert.ok(texts.some((x) => x.startsWith("The 10:00 UTC build has not reached example.com")), texts.join(" | "));
  assert.ok(texts.some((x) => x.startsWith("The live relay has stopped: example.com/live/state.json does not answer (no answer within")), texts.join(" | "));
});

test("a body that never ends counts as no answer within the deadline", { timeout: 5000 }, async (t) => {
  const saved = { ...LIMITS };
  t.after(() => Object.assign(LIMITS, saved));
  Object.assign(LIMITS, { readMs: 30, sendMs: 200 });
  const calls = stub(t, [meta("2026-11-30T10:00:00Z")]);
  const original = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init = {}) =>
    String(url).includes("/data/meta.json") ? { ok: true, status: 200, json: () => new Promise(() => {}) } : original(url, init));
  await run(calls, "2026-11-30T11:15:00Z");
  assert.equal(calls.telegram.length, 1);
  assert.match(calls.telegram[0].body.text, /meta\.json could not be read at 2026-11-30 11:15 UTC \(no answer within/);
});
