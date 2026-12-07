import assert from "node:assert/strict";
import test from "node:test";
import { Ledger, ZERO } from "../relay/ledger.js";
import { PAYOUTS_PATH, PAYOUT_PAGE_SIZE, payoutQuery, payoutSlice, payoutHistory } from "../relay/genesis-payouts.js";
import { AUDIENCE, verifyPayoutPublisher } from "../relay/payout-publisher.js";
import worker, { Relay } from "../relay/worker.js";
import { sqlStorage } from "./relay-sql.mjs";

const A = n => "0x" + n.toString(16).padStart(40, "0");
const TOKEN = A(1), DIST = A(2), EXCLUDED = A(3);
const facts = { token: TOKEN, chain: "arbitrum", distributor: DIST, from_block: 100, lists: { exclude: [EXCLUDED] } };
const cfg = { key: "arbitrum:" + TOKEN, decimals: 18, distributor: DIST, flows_from: 100, exclude: [EXCLUDED] };
const GENERATION = "11111111-2222-3333-4444-555555555555";
const query = (str = "since=1990&until=2000") => payoutQuery(new URLSearchParams(str));

test("only accepted, in-window and non-excluded Genesis payouts enter the ordered feed", () => {
  const st = sqlStorage();
  const L = new Ledger(st, cfg);
  L.apply({ from: 99, to: 103, ts: 2002, transfers: [
    { block: 99, index: 1, from: ZERO, to: DIST, amount: 10000n, ts: 1995 },
    { block: 99, index: 2, from: DIST, to: A(4), amount: 1n, ts: 1995 },
    { block: 100, index: 1, from: DIST, to: A(5), amount: 1n, ts: 1997 },
    { block: 100, index: 2, from: DIST, to: EXCLUDED, amount: 1n, ts: 1997 },
    { block: 100, index: 4, from: DIST, to: A(5), amount: 1n, ts: 1997 },
    { block: 101, index: 1, from: A(5), to: A(6), amount: 1n, ts: 1999 },
    { block: 101, index: 2, from: DIST, to: A(6), amount: 1n, ts: 1999 },
    { block: 102, index: 1, from: DIST, to: A(7), amount: 1n, ts: 2001 },
  ] });
  const result = payoutSlice(L, facts, "epoch", query());
  assert.deepEqual(result.rows, [[1997, 100, 1, A(5)], [1997, 100, 4, A(5)], [1999, 101, 2, A(6)]]);
  assert.equal(result.first_at, 1997);
  assert.equal(result.next, null);
  assert.equal(payoutSlice(L, facts, "epoch", query("since=1990&until=2002")), null, "coverage must be past the last second");
  assert.equal(payoutSlice(L, { ...facts, from_block: 99 }, "epoch", query()), null, "different facts require re-derivation");
  assert.equal(payoutSlice(L, { ...facts, lists: { exclude: [] } }, "epoch", query()), null);
  const plan = st.db.prepare(`EXPLAIN QUERY PLAN
    SELECT ts,block,idx,a FROM lg_xfer WHERE c=-1 AND (ts,block,idx)>(1990,0,0) AND ts<=2000 ORDER BY ts,block,idx LIMIT 2501`).all();
  assert.match(plan[0].detail, /SEARCH.*lg_xfer_claim_time/);
});

test("continuations hold the coverage window and generation fixed and have a row cap", () => {
  const L = { cfg, parts: { claims: true }, s: { key: cfg.key, cursor: 9, ts: 2001, first_claim: { ts: 1999 } }, cursor: 9, P: "lg_",
    log: { first: 1, generation: GENERATION }, flowsFrom: facts.from_block, dist: DIST, exclude: new Set([EXCLUDED]),
    payoutPage(after, until, limit) {
      assert.equal(limit, PAYOUT_PAGE_SIZE + 1);
      assert.equal(until, 2000);
      return Array.from({ length: after[0] === 1990 ? limit : 1 }, (_, i) => ({ ts: 1999, block: 2, idx: i, a: A(4) }));
    } };
  const page = payoutSlice(L, facts, "original", query());
  assert.equal(page.rows.length, PAYOUT_PAGE_SIZE);
  const tail = query(`since=1990&until=2000&after=${page.next}&proof=${page.proof}`);
  assert.ok(payoutSlice(L, facts, "original", tail));
  assert.equal(payoutSlice(L, facts, "new", tail), null);
  assert.equal(payoutSlice(L, facts, "original", { ...tail, until: 1999 }), null);
  assert.equal(query("since=1990&since=1991&until=2000"), null);
  assert.equal(query("since=1990&until=2000&after=1990:0:1&proof=other"), null);
});

test("raw-log rebuild and sorted claim-rule corrections change the marked history", () => {
  const st = sqlStorage();
  function funded(beneficiary) {
    const l = new Ledger(st, cfg);
    l.apply({ from: 99, to: 103, ts: 2002, transfers: [
      { block: 99, index: 1, from: ZERO, to: DIST, amount: 10000n, ts: 1995 },
      { block: 100, index: 0, from: DIST, to: beneficiary, amount: 1n, ts: 1997 },
    ] });
    return l;
  }
  const first = funded(A(4)), a = payoutSlice(first, facts, "original", query());
  assert.equal(payoutHistory(new Ledger(st, cfg), facts), a.token.payout_history);
  assert.equal(payoutHistory(first, { ...facts, token: A(99), chain: "base" }), null);
  const changed = { ...facts, lists: { exclude: [EXCLUDED, A(90)] } };
  assert.equal(payoutHistory(first, changed), null, "current rules do not match the derived claims");
  first.exclude = new Set(changed.lists.exclude);
  assert.notEqual(payoutHistory(first, changed), a.token.payout_history, "an applied change retracts the old history marker");
  Ledger.erase(st);
  const b = payoutSlice(funded(A(5)), facts, "original", query());
  assert.equal(a.first_at, b.first_at);
  assert.notEqual(a.proof, b.proof);
  assert.notEqual(a.key, b.key);
  assert.notEqual(a.token.payout_history, b.token.payout_history);
});

async function signer() {
  const key = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const jwk = { ...await crypto.subtle.exportKey("jwk", key.publicKey), kid: "fixture-key", use: "sig" };
  const encoded = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  return { jwk, async sign(overrides = {}) {
    const now = Math.floor(Date.now() / 1000), sha = "a".repeat(40);
    const h = encoded({ alg: "RS256", typ: "JWT", kid: jwk.kid });
    const data = { iss: "https://token.actions.githubusercontent.com", aud: AUDIENCE, repository_id: "1465204684",
      ref: "refs/heads/main", workflow_ref: "variationalmonitor/variationalmonitor.github.io/.github/workflows/publish.yml@refs/heads/main",
      runner_environment: "github-hosted", event_name: "workflow_dispatch", sha, workflow_sha: sha,
      exp: now + 300, iat: now, nbf: now, ...overrides };
    const packet = h + "." + encoded(data);
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key.privateKey, Buffer.from(packet));
    return "Bearer " + packet + "." + Buffer.from(sig).toString("base64url");
  } };
}

test("only the signed production publisher can reach the armed payout route", async t => {
  const make = (path, options) => new Request(`https://varmonitor.xyz${path}`, options);
  const path = `${PAYOUTS_PATH}?since=1990&until=2000`;
  const publisher = await signer();
  let calls = 0, jwksReads = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    jwksReads++;
    assert.equal(url, "https://token.actions.githubusercontent.com/.well-known/jwks");
    assert.equal(init.redirect, "error");
    return Response.json({ keys: [publisher.jwk] });
  });
  const env = { PUBLIC_VAR_AUTH_REQUIRED: "on", RELAY: { idFromName(name) {
    assert.equal(name, "live");
    return name;
  }, get() { return { async fetch(req) {
    calls++;
    assert.equal(req.headers.get("X-Relay-Role"), "live");
    assert.equal(req.headers.get("X-Relay-Key"), null);
    assert.equal(req.headers.get("Cookie"), null);
    assert.equal(req.headers.get("Authorization"), null);
    assert.equal(req.headers.get("X-Verified-Publisher"), "1");
    assert.equal(new URL(req.url).search, "?since=1990&until=2000");
    return new Response(null, { status: 503, headers: { "Cache-Control": "no-store" } });
  } }; } } };
  const unauth = await worker.fetch(make(path, { headers: { "X-Verified-Publisher": "1" } }), env, {});
  assert.equal(unauth.status, 404);
  assert.equal((await worker.fetch(make(path), {}, {})).status, 404);
  assert.equal((await worker.fetch(make(path, { method: "POST" }), env, {})).status, 404);
  assert.equal((await worker.fetch(make(path.replace("/live/", "/live/rehearsal/")), env, {})).status, 404);
  for (const overrides of [{ repository_id: "1234" }, { ref: "refs/heads/other" }, { aud: "other" },
    { workflow_ref: "variationalmonitor/variationalmonitor.github.io/.github/workflows/other.yml@refs/heads/main" },
    { event_name: "pull_request_target" }, { exp: 1 }]) {
    const Authorization = await publisher.sign(overrides);
    assert.equal((await worker.fetch(make(path, { headers: { Authorization } }), env, {})).status, 404);
  }
  assert.equal(jwksReads, 0, "garbage and wrong claims do not cause key lookups");
  const Authorization = await publisher.sign();
  const wrong = Authorization.replace(/\.[A-Za-z0-9_-]+$/, ".invalidSignature");
  assert.equal(await verifyPayoutPublisher(make(path, { headers: { Authorization: wrong } })), false);
  assert.equal((await worker.fetch(make(path, { headers: { Authorization, "X-Relay-Key": "untrusted", Cookie: "x=y" } }), env, {})).status, 503);
  assert.equal(calls, 1);
  assert.equal(jwksReads, 1, "the pinned signing key is cached, including after a bad signature");

  const m = new Map();
  const storage = { get: async k => m.get(k), put: async (k, v) => m.set(k, v), delete: async k => m.delete(k),
    getAlarm: async () => Date.now() + 1000, setAlarm: async () => {} };
  const ctx = { id: { name: "live" }, storage, blockConcurrencyWhile: f => f(), getWebSockets: () => [] };
  const live = new Relay(ctx, { PUBLIC_VAR_AUTH_REQUIRED: "on", TREASURY: "off" });
  await live.ready;
  const headers = { "X-Relay-Role": "live", "X-Verified-Publisher": "1" };
  const held = await live.fetch(make(path, { headers }));
  assert.equal(held.status, 404, "the verified publisher still needs the current public arm");
  assert.equal(held.headers.get("Cache-Control"), "no-store");

  const st = sqlStorage();
  const L = new Ledger(st, cfg);
  L.apply({ from: 100, to: 103, ts: 2002, transfers: [
    { block: 100, index: 1, from: DIST, to: A(7), amount: 1n, ts: 1997 },
  ] });
  live.ledger = L;
  live.token = { key: cfg.key + ":" + DIST };
  live.publicArmed = true;
  live.operator = { token: TOKEN, chain: "arbitrum", distributor: DIST, from_block: 100, exclude: [EXCLUDED] };
  const success = await live.fetch(make(path, { headers }));
  assert.equal(success.status, 200);
  assert.equal(success.headers.get("Cache-Control"), "no-store");
  assert.deepEqual((await success.json()).rows, [[1997, 100, 1, A(7)]]);
  const cachePath = PAYOUTS_PATH + "?cache=retention-v1";
  const secret = await (await live.fetch(make(cachePath, { headers }))).json();
  assert.match(secret.key, /^[a-f0-9]{64}$/);
  assert.equal((await live.fetch(make(cachePath, { headers: { "X-Relay-Role": "live" } }))).status, 404);
  live.operator = { ...live.operator, chain: "base", token: A(90) };
  assert.equal((await live.fetch(make(path, { headers }))).status, 503, "ahead-of-ledger fact swap cannot relabel payouts");
});
