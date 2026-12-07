import { signIn, cookieOf } from './rehearsal-session.mjs';
// The wallet lookup (spec 48 step 6, amendment 5): GET /live/wallet/<address> (and the rehearsal's
// /live/rehearsal/wallet/<address>). Only a well-formed address reaches the object; an answer is cached at the edge for
// 10 s, an unknown address's 404 for a minute, under the address in lower case; the object reads the address's row by key
// and its latest movements, nothing more. The row in the shape of the reader's wallet files, with null where a list is
// missing. No live endpoint is called.
import test from "node:test";
import assert from "node:assert/strict";
import worker, { Relay, forgetSecret, forgetWalletLimits } from "../relay/worker.js";
import { Ledger, ZERO, MOVES, KINDS, CATS } from "../relay/ledger.js";
import { sqlStorage } from "./relay-sql.mjs";

const A = (n) => "0x" + String(n).padStart(40, "0");
const DIST = A("d15"), R1 = A(101), R2 = A(102), W = A(201), POOL = A("9001");
const ONE = 10n ** 18n;

function env({ status = 200, body = '{"row":[]}', kv = {} } = {}) {
  const seen = [];
  const stub = { fetch: async (req) => { seen.push(new URL(req.url).pathname + " " + req.headers.get("X-Relay-Role")); return new Response(status === 200 ? body : "Not found", { status }); } };
  return { seen, OPS: { get: async (k) => (k in kv ? kv[k] : null) }, RELAY: { idFromName: (n) => n, get: () => stub } };
}
function edgeCache() {
  const store = new Map(), puts = [];
  return { puts, store, default: { match: async (req) => { const r = store.get(req.url); return r ? r.clone() : undefined; },
    put: async (req, res) => { puts.push([req.url, res.status, res.headers.get("Cache-Control")]); store.set(req.url, res.clone()); } } };
}
const ctx = { waitUntil: (p) => p };

test("the door: only a well-formed address reaches the object; GET and HEAD only; the address in lower case", async () => {
  const e = env();
  for (const path of ["/live/wallet/", "/live/wallet/0x123", "/live/wallet/0x" + "g".repeat(40), "/live/wallet/" + "a".repeat(42), "/live/wallet/0x" + "a".repeat(41),
    "/live/wallet/0x" + "a".repeat(40) + "/x", "/live/wallet/0x" + "a".repeat(40) + "%00"]) {
    assert.equal((await worker.fetch(new Request(`https://varmonitor.xyz${path}`), e, ctx)).status, 404, path);
  }
  assert.equal((await worker.fetch(new Request(`https://varmonitor.xyz/live/wallet/${R1}`, { method: "POST", body: "x" }), e, ctx)).status, 404);
  assert.deepEqual(e.seen, [], "none of these woke the object");
  const up = "0x" + "AbCd".repeat(10), res = await worker.fetch(new Request(`https://varmonitor.xyz/live/wallet/${up}`), e, ctx);
  assert.equal(res.status, 200);
  assert.deepEqual(e.seen, [`/wallet/${up.toLowerCase()} live`]);
  assert.equal(res.headers.get("Cache-Control"), "public, max-age=10");
});

test("the edge cache: an answer for 10 s, an unknown address's 404 for a minute, one object request per address and spell", async (t) => {
  const c = edgeCache();
  t.after(() => { delete globalThis.caches; });
  globalThis.caches = c;
  const e = env();
  const a = "0x" + "ab".repeat(20);
  await worker.fetch(new Request(`https://varmonitor.xyz/live/wallet/${a}`), e, ctx);
  await worker.fetch(new Request(`https://varmonitor.xyz/live/wallet/${a.toUpperCase().replace("0X", "0x")}`), e, ctx);
  assert.equal(e.seen.length, 1, "the second, in capitals, came from the cache");
  assert.deepEqual(c.puts[0], [`https://varmonitor.xyz/live/wallet/${a}`, 200, "public, max-age=10"]);
  const missing = env({ status: 404 }), b = "0x" + "cd".repeat(20);
  const r = await worker.fetch(new Request(`https://varmonitor.xyz/live/wallet/${b}`), missing, ctx);
  assert.equal(r.status, 404);
  assert.equal(r.headers.get("Cache-Control"), "public, max-age=60");
  await worker.fetch(new Request(`https://varmonitor.xyz/live/wallet/${b}`), missing, ctx);
  assert.equal(missing.seen.length, 1);
});

test("the rehearsal's wallet: behind its secret, never cached or indexed", async () => {
  forgetSecret();
  const secret = "s".repeat(32), e = env({ kv: { rehearsal: secret } });
  const url = `https://varmonitor.xyz/live/rehearsal/wallet/${R1}`;
  assert.equal((await worker.fetch(new Request(url), e, ctx)).status, 404);
  const Cookie = cookieOf(await signIn(e, secret));
  const res = await worker.fetch(new Request(url, { headers: { Cookie } }), e, ctx);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Cache-Control"), "no-store");
  assert.equal(res.headers.get("X-Robots-Tag"), "noindex, nofollow");
  assert.deepEqual(e.seen, [`/wallet/${R1} rehearsal`]);
  forgetSecret();
});

test("Genesis view has a distinct canonical key and cannot bypass the arm or rehearsal cookie", async (t) => {
  const c = edgeCache(), seen = [];
  globalThis.caches = c;
  forgetWalletLimits();
  forgetSecret();
  t.after(() => { delete globalThis.caches; forgetWalletLimits(); forgetSecret(); });
  const secret = "s".repeat(32), e = env({ kv: { rehearsal: secret } });
  const stub = { fetch: async (req) => {
    const u = new URL(req.url), role = req.headers.get("X-Relay-Role");
    seen.push([u.pathname, u.search, role]);
    return new Response(JSON.stringify({ type: u.searchParams.get("view") || "legacy" }));
  } };
  e.RELAY.get = () => stub;
  const root = "https://varmonitor.xyz/live";
  const address = "0x" + "ab".repeat(20), upper = "0x" + "AB".repeat(20), path = `${root}/wallet/${address}`;
  const get = (url, init) => worker.fetch(new Request(url, init), e, ctx);
  assert.deepEqual(await (await get(path + "?v=12")).json(), { type: "legacy" });
  assert.deepEqual(await (await get(`${root}/wallet/${upper}?view=%67enesis&v=12`)).json(), { type: "genesis" });
  assert.deepEqual(await (await get(path + "?view=genesis")).json(), { type: "genesis" });
  assert.equal(seen.length, 2);
  assert.deepEqual(c.puts.map(([key]) => key), [path, path + "?view=genesis"]);
  for (const q of ["?view=legacy", "?view=Genesis", "?view=", "?view=genesis&view=genesis"])
    assert.equal((await get(path + q)).status, 404);
  assert.equal(seen.length, 2);

  e.PUBLIC_VAR_AUTH_REQUIRED = "on";
  stub.fetch = async () => new Response(null, { status: 404 });
  const held = await get(path + "?view=genesis");
  assert.equal(held.status, 404);
  assert.equal(held.headers.get("Cache-Control"), "no-store");
  delete e.PUBLIC_VAR_AUTH_REQUIRED;

  e.RELAY.get = () => ({ fetch: async (req) => {
    const u = new URL(req.url);
    seen.push([u.pathname, u.search, req.headers.get("X-Relay-Role")]);
    assert.ok(req.headers.get("X-Relay-Key"));
    return Response.json({ type: u.searchParams.get("view") });
  } });
  const rehearsal = `${root}/rehearsal/wallet/${upper}?view=genesis`;
  assert.equal((await get(rehearsal)).status, 404);
  const Cookie = cookieOf(await signIn(e, secret));
  const result = await get(rehearsal, { headers: { Cookie } });
  assert.deepEqual(await result.json(), { type: "genesis" });
  assert.equal(result.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(seen.at(-1), [`/wallet/${address}`, "?view=genesis", "rehearsal"]);
  assert.equal(c.puts.length, 2);
});

const tr = (block, from, to, tokens, kind) => ({ block, index: 0, ts: 1774920000 + block * 60, from, to, amount: BigInt(tokens) * ONE, tx: null });
function ledger(lists = { exclude: [], exchange: [], pools: [POOL], vesting: {}, burn: [] }) {
  const st = sqlStorage(), L = new Ledger(st, { key: "w", decimals: 18, distributor: DIST, flows_from: 1, supply: 1e9, ...lists });
  L.setKinds({ [POOL]: { kind: "contract" }, [R1]: { kind: "wallet" } });
  const list = [tr(1, ZERO, DIST, 1000), tr(2, DIST, R1, 300), tr(3, DIST, R2, 300), tr(4, ZERO, W, 5)];
  for (let i = 0; i < 25; i++) list.push(tr(5 + i, R1, POOL, 1));
  list.push(tr(40, R2, R1, 7));
  for (const t of list) L.apply({ from: L.cursor === null ? t.block : L.cursor + 1, to: t.block, ts: t.ts, transfers: [t] });
  return { L, st };
}

test("the row: the reader's wallet-file shape, ties sharing a rank, the latest movements, two reads by key and nothing more", () => {
  const { L } = ledger();
  const before = { ...L.stats }, w = L.walletRow(R1.toUpperCase().replace("0X", "0x"));
  assert.equal(L.stats.statements - before.statements, 2, "the row by key, the latest movements");
  assert.ok(L.stats.rows_read - before.rows_read <= 1 + MOVES);
  assert.deepEqual(Object.keys(w), ["address", "block", "as_of", "recipients", "cats", "kinds", "transfers_kept", "row"]);
  assert.deepEqual([w.cats, w.kinds, w.transfers_kept, w.recipients], [CATS, KINDS, MOVES, 2]);
  const [rank, got, held, where, n, moves, bal] = w.row;
  assert.equal(rank, 1, "R1 and R2 both claimed 300: they share the first rank");
  assert.equal(L.walletRow(R2).row[0], 1);
  assert.deepEqual([got, n, bal], [300, 26, 282]);
  assert.equal(held, 282, "25 sold into the pool, 7 received back: the first 7 out of the claim were the 7 received");
  assert.equal(where.reduce((a, b) => a + b, 0), 1000);
  assert.deepEqual(where, [940, 0, 0, 60, 0]);
  assert.equal(moves.length, MOVES);
  assert.deepEqual(moves[0], [1774920000 + 29 * 60, 1, 2, POOL.slice(2)], "the latest first: 1 token into the pool (kind 2)");
  assert.equal(L.walletRow(W).row[0], null, "a holder that claimed nothing");
  assert.deepEqual(L.walletRow(W).row, [null, 0, 0, null, 0, [], 5]);
  assert.equal(L.walletRow(A(999)), null, "never seen");
  assert.equal(L.walletRow("0x123"), null);
  const half = ledger({ exclude: [], exchange: [], pools: undefined, vesting: {}, burn: [], holders: false }).L.walletRow(R1).row;
  assert.deepEqual([half[1], half[2], half[3], half[6]], [300, 282, null, null], "where needs the pools, a balance the token's first block");
});

test("the object answers /wallet/<address> from its ledger, 404 for an unknown one, 503 while the ledger is off (B25)", async () => {
  const { st } = ledger();
  const store = new Map();
  const ctx2 = { storage: { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, JSON.parse(JSON.stringify(v))); }, getAlarm: async () => 1, setAlarm: async () => {},
    deleteAlarm: async () => {}, sql: st.sql, transactionSync: st.transactionSync }, blockConcurrencyWhile: (fn) => fn(), acceptWebSocket() {}, getWebSockets: () => [] };
  const r = new Relay(ctx2, { TREASURY: "off" });
  await r.ready;
  r.ledger = new Ledger({ sql: st.sql, transactionSync: st.transactionSync }, { key: "w", decimals: 18, distributor: DIST, flows_from: 1, supply: 1e9, exclude: [], exchange: [], pools: [POOL], vesting: {}, burn: [] });
  const ok = await r.fetch(new Request(`https://relay/wallet/${R1}`));
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).row[1], 300);
  assert.equal((await r.fetch(new Request(`https://relay/wallet/${A(999)}`))).status, 404);
  const genesis = await r.fetch(new Request(`https://relay/wallet/${R1}?view=genesis`));
  assert.equal(genesis.status, 200);
  assert.equal((await genesis.json()).view, "genesis");
  r.lgc.status = "off";
  // (since the audit's B25: a ledger off is unavailable, not an address without a record)
  assert.equal((await r.fetch(new Request(`https://relay/wallet/${R1}`))).status, 503);
  assert.equal((await r.fetch(new Request(`https://relay/wallet/${R1}?view=genesis`))).status, 503);
});
