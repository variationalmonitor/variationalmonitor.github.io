// watch/worker.js: reads meta.json with a stubbed fetch; one message when the data first goes stale, then one every
// 6 hours; unreadable = one per hour (the :00 check); no Telegram secrets = log only; every request gets 404.
import test from "node:test";
import assert from "node:assert/strict";
import worker, { verdict, age, utc } from "../watch/worker.js";

const SITE = "https://example.com";
const SECRETS = { SITE_URL: SITE, TELEGRAM_BOT_TOKEN: "bot-token", TELEGRAM_CHAT_ID: "42" };
const AS_OF = "2026-11-30T09:00:00Z";
const T = (iso) => Date.parse(iso);

// replies: what the site answers to each read (an object is served as JSON, a number is a bare status, an Error throws)
function stub(t, replies) {
  const calls = { site: [], telegram: [], logs: [] };
  t.mock.method(globalThis, "setTimeout", (fn) => { fn(); return 0; });
  t.mock.method(console, "log", (line) => calls.logs.push(line));
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    if (String(url).startsWith("https://api.telegram.org/")) {
      calls.telegram.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    calls.site.push(String(url));
    const reply = replies.length > 1 ? replies.shift() : replies[0];
    if (reply instanceof Error) throw reply;
    if (typeof reply === "number") return new Response("nope", { status: reply });
    if (typeof reply === "string") return new Response(reply, { status: 200 });
    return new Response(JSON.stringify(reply), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  return calls;
}

const meta = (asOf = AS_OF, stale = 120) => ({ built_at: asOf, data_as_of: asOf, stale_after_minutes: stale });
const at = (iso) => ({ scheduledTime: T(iso), cron: "*/30 * * * *" });

test("fresh data sends nothing and reads <site>/data/meta.json with a cache-busting query", async (t) => {
  const calls = stub(t, [meta()]);
  await worker.scheduled(at("2026-11-30T10:30:00Z"), SECRETS);
  assert.equal(calls.telegram.length, 0);
  assert.match(calls.site[0], /^https:\/\/example\.com\/data\/meta\.json\?t=\d+$/);
});

test("exactly stale_after_minutes old is not stale yet; the next check sends one plain sentence", async (t) => {
  const calls = stub(t, [meta()]);
  await worker.scheduled(at("2026-11-30T11:00:00Z"), SECRETS);
  assert.equal(calls.telegram.length, 0);
  await worker.scheduled(at("2026-11-30T11:30:00Z"), SECRETS);
  assert.equal(calls.telegram.length, 1);
  const { url, body } = calls.telegram[0];
  assert.equal(url, "https://api.telegram.org/botbot-token/sendMessage");
  assert.equal(body.chat_id, "42");
  assert.equal(body.text, "The data on example.com is 2 h 30 min old, as of 2026-11-30 09:00 UTC.");
});

test("while stale: one message at first, then one every 6 hours, over two days of half-hourly checks", async (t) => {
  const calls = stub(t, [meta()]);
  const sentAt = [];
  for (let ms = T("2026-11-30T09:30:00Z"); ms <= T("2026-12-02T09:00:00Z"); ms += 30 * 60e3) {
    const before = calls.telegram.length;
    await worker.scheduled({ scheduledTime: ms }, SECRETS);
    if (calls.telegram.length > before) sentAt.push(new Date(ms).toISOString().slice(0, 16));
  }
  assert.deepEqual(sentAt, ["2026-11-30T11:30", "2026-11-30T17:30", "2026-11-30T23:30", "2026-12-01T05:30",
    "2026-12-01T11:30", "2026-12-01T17:30", "2026-12-01T23:30", "2026-12-02T05:30"]);
});

test("an as-of time off the half hour still gives one message per 6-hour window", () => {
  const read = { ok: true, asOf: T("2026-11-30T09:07:00Z"), staleAfterMin: 120 };
  const sent = [];
  for (let ms = T("2026-11-30T11:00:00Z"); ms < T("2026-11-30T23:30:00Z"); ms += 30 * 60e3) {
    if (verdict(SITE, read, ms).send) sent.push(new Date(ms).toISOString().slice(11, 16));
  }
  assert.deepEqual(sent, ["11:30", "17:30"]);
});

test("an unreadable file is tried three times and reported once an hour, on the :00 check", async (t) => {
  const calls = stub(t, [503]);
  await worker.scheduled(at("2026-11-30T10:30:00Z"), SECRETS);
  assert.equal(calls.site.length, 3);
  assert.equal(calls.telegram.length, 0);
  await worker.scheduled(at("2026-11-30T11:00:00Z"), SECRETS);
  assert.equal(calls.telegram.length, 1);
  assert.equal(calls.telegram[0].body.text, "example.com/data/meta.json could not be read at 2026-11-30 11:00 UTC (HTTP 503).");
});

test("a network error, a non-JSON answer and a file without data_as_of all count as unreadable", async (t) => {
  for (const [reply, why] of [[new TypeError("network down"), "network down"], ["<html>", "it is not JSON"],
    [{ built_at: AS_OF }, "it has no data_as_of or stale_after_minutes"]]) {
    const calls = stub(t, [reply]);
    await worker.scheduled(at("2026-11-30T12:00:00Z"), SECRETS);
    assert.equal(calls.telegram.length, 1, why);
    assert.ok(calls.telegram[0].body.text.endsWith(`(${why}).`), calls.telegram[0].body.text);
    t.mock.restoreAll();
  }
});

test("a read that fails once and then succeeds is not reported", async (t) => {
  const calls = stub(t, [502, meta()]);
  await worker.scheduled(at("2026-11-30T10:00:00Z"), SECRETS);
  assert.equal(calls.site.length, 2);
  assert.equal(calls.telegram.length, 0);
});

test("without the Telegram secrets the message is logged and nothing is sent", async (t) => {
  const calls = stub(t, [meta()]);
  await worker.scheduled(at("2026-11-30T11:30:00Z"), { SITE_URL: SITE });
  assert.equal(calls.telegram.length, 0);
  assert.ok(calls.logs.some((l) => l.includes("not sent: The data on example.com is 2 h 30 min old")));
});

test("a failed Telegram send throws, so it shows in the Worker's logs", async (t) => {
  stub(t, [meta()]);
  const original = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init) =>
    String(url).startsWith("https://api.telegram.org/") ? new Response("bad", { status: 401 }) : original(url, init));
  await assert.rejects(worker.scheduled(at("2026-11-30T11:30:00Z"), SECRETS), /Telegram sendMessage failed: HTTP 401/);
});

test("no SITE_URL throws", async () => {
  await assert.rejects(worker.scheduled(at("2026-11-30T11:30:00Z"), {}), /SITE_URL is not set/);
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
