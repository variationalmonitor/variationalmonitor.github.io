// Round 12 (the review's seventh pass, scratchpad review5c/p7/): a reader sees it (A1 the wallet lookup's 404 while the
// figures are not live; A2 "live" while the chain reader itself is far behind the head), and the owner not told (B1 the
// budget stop's line refused once; B2 parts of the launch facts the relay drops or cannot use). Offline.
import test from "node:test";
import assert from "node:assert/strict";
import * as M from "../relay/ledger.js";
import * as W from "../relay/worker.js";
import { chain, object, tr, A, DIST, ZERO, TOKEN } from "./relay-audit-kit.mjs";

const R = Array.from({ length: 10 }, (_, i) => A(0x7001 + i)), X = A(0xe8c), NEW = A(0x7777);
const genesis = () => { const out = [tr(10, 0, ZERO, DIST, 100000)]; let b = 30; for (let i = 0; i < 10; i++) out.push(tr(b++, 0, DIST, R[i], 100 + i)); for (let i = 0; i < 10; i++) out.push(tr(b++, 0, R[i], X, 9 + i)); return out; };
async function rig(t, { env = {}, launch = {}, list = genesis(), head = 60 } = {}) {
  t.mock.method(console, "log", () => {});
  const w = chain(list, { head });
  const o = object(w, { launch: { token_block: 10, from_block: 25, supply: 200000, exchange: [], at: new Date(Date.now() + 3600e3).toISOString(), ...launch }, env: { LIST_MS: "1", ...env } });
  await o.start();
  const d = { o, w, now: Date.now() };
  d.tick = async (k = 1) => { for (let i = 0; i < k; i++) { d.now += 5000; await d.o.step(d.now); await d.o.r.checkAlerts(d.now); } };
  return d;
}
const atHead = async (d) => { for (let i = 0; i < 60 && !(d.o.r.ledger && d.o.r.ledger.s.cursor === d.w.head); i++) await d.tick(); };
const ask = async (r, a) => (await r.fetch(new Request(`https://relay.example/wallet/${a}`))).status;
const paced = (t, n) => { const cu0 = M.Ledger.prototype.catchUp; M.Ledger.prototype.catchUp = function (dl, max, ch) { return cu0.call(this, dl, n, 1); }; t.after(() => { M.Ledger.prototype.catchUp = cu0; }); };

test("round 12, A1: a wallet first seen after the figures' block, while they are not live (a replay, a stop, a rebuild part way): unavailable (503), never \"not a recipient or a holder\" (404)", { timeout: 120000 }, async (t) => {
  { const d = await rig(t); await atHead(d); paced(t, 2);
    d.o.setFacts({ exchange: [X] }); await d.tick();
    d.w.transfers.push(tr(61, 0, DIST, NEW, 250)); d.w.head = 61; await d.tick(2);
    assert.equal(d.o.r.hub.lg.status, "replaying");
    assert.equal(await ask(d.o.r, NEW), 503, "replaying");
    assert.equal(await ask(d.o.r, R[0]), 200, "one it has: its row, as of the figures' block"); }
  { const d = await rig(t); await atHead(d); d.o.kv.ledger_rows_day = "1"; await d.tick(2);
    d.w.transfers.push(tr(61, 0, DIST, NEW, 250)); d.w.head = 61; await d.tick(3);
    assert.equal(d.o.r.hub.lg.status, "stopped"); assert.equal(await ask(d.o.r, NEW), 503, "stopped"); }
  { const d = await rig(t, { env: { LEDGER_CAP: "1" } }); await atHead(d); d.o.kv.ledger = "rebuild 1"; await d.tick(4);
    assert.equal(await ask(d.o.r, R[9]), 503, "rebuilding"); }
  { const d = await rig(t); await atHead(d); await d.tick(2); assert.equal(d.o.r.hub.lg.status, "live"); assert.equal(await ask(d.o.r, NEW), 404, "live: a real 404"); }
});

test("round 12, A2: the chain reader itself far behind the head (its first read from from_block): never \"live\" until it has reached it", { timeout: 120000 }, async (t) => {
  const list = [tr(10, 0, ZERO, DIST, 100000)];
  for (let i = 0; i < 6; i++) list.push(tr(30 + i, 0, DIST, R[i], 100 + i));
  for (let b = 20000; b <= 400000; b += 20000) list.push(tr(b, 0, R[(b / 20000) % 5], R[(b / 20000) % 5 + 1], 1));
  const d = await rig(t, { list, head: 400000 });
  let said = 0, ticks = 0;
  for (let i = 0; i < 40; i++) {
    await d.tick();
    const lg = d.o.r.hub.lg, safe = d.o.r.token.reader.safe;
    if (!lg) continue;
    if (Number.isFinite(safe) && lg.block < safe - 4) { ticks++; if (lg.status === "live") said++; }
    if (lg.block >= 400000) break;
  }
  assert.ok(ticks > 0, "the reader was behind for some ticks");
  assert.equal(said, 0, `"live" in ${said} of ${ticks} ticks with the reader behind the head`);
  assert.equal(d.o.r.hub.lg.status, "live", "live once it reached the head");
});

test("round 12, B1: the budget stop's one line refused once by the watch is said on a later tick", { timeout: 120000 }, async (t) => {
  const d = await rig(t); await atHead(d);
  let refuse = 1; const real = d.o.r.env.WATCH;
  d.o.r.env.WATCH = { send: async (x) => { if (refuse-- > 0) return false; return real.send(x); } };
  d.o.kv.ledger_rows_day = "1";
  await d.tick(6);
  assert.equal(d.o.r.lgc.status, "stopped");
  assert.ok(d.o.sent.some((x) => /ledger stopped at block/.test(x)), "said");
  assert.equal(d.o.r.lgc.told, true);
});

test("round 12, B2: every part of the launch facts the relay drops or cannot use is said once with the part and the reason, and listed in src.launch_problems; an accepted value says nothing", { timeout: 120000 }, async (t) => {
  // the parts, one by one, through the function the relay uses
  const P = (op, raw) => W.launchProblems(op, raw === undefined ? JSON.stringify(op) : raw).map((p) => `${p.part}: ${p.reason}`);
  assert.match(P(null, '{"chain": "arbitrum", "exchange": [}')[0], /^launch: not JSON/);
  assert.match(P([1, 2])[0], /^launch: not an object/);
  assert.match(P({ chain: "Arbitrum" })[0], /^chain: "Arbitrum" is not one of the relay's chains .* nearest: "arbitrum"/);
  assert.match(P({ venues: [{ venue: "bybitt", symbol: "VARUSDT" }] })[0], /^venues\[0\]\.venue: "bybitt" has no adapter .* nearest: "bybit"/);
  assert.match(P({ venues: [{ venue: "okx", symbol: "VAR USDT" }] })[0], /^venues\[0\]\.symbol: "VAR USDT" does not fit the symbol pattern/);
  assert.match(P({ venues: { venue: "okx" } })[0], /^venues: not a list/);
  assert.match(P({ token: "0x123" })[0], /^token: "0x123" is not an address \(0x and 40 hex\)/);
  assert.match(P({ distributor: "0xzz" + "0".repeat(38) })[0], /^distributor: .* is not an address/);
  assert.match(P({ from_block: "25" })[0], /^from_block: "25" is not a whole number/);
  assert.match(P({ token_block: 10.5 })[0], /^token_block: 10.5 is not a whole number/);
  assert.match(P({ exclude: A(1) })[0], /^exclude: not a list/);
  assert.match(P({ exchange: [A(1), "0x12"] })[0], /^exchange\[1\]: "0x12" is not an address/);
  assert.match(P({ vesting: [A(1)] })[0], /^vesting: not an object/);
  assert.match(P({ supply: -3 })[0], /^supply: -3 is not a positive number/);
  assert.match(P({ at: "tomorrow noon" })[0], /^at: "tomorrow noon" is not a time/);
  assert.match(P({ exchanges: [A(1)] })[0], /^exchanges: not a fact the relay reads.*nearest: "exchange"/);
  assert.deepEqual(P({ chain: "arbitrum", token: A(0xe0), distributor: A(0xd1), decimals: 18, from_block: 25, token_block: 10, supply: 1000, at: "2026-12-10T13:00:00Z",
    venues: [{ venue: "bybit", symbol: "VARUSDT" }], exclude: [], exchange: [A(1)], pools: [], vesting: { [A(2)]: A(3) }, burn: [A(4)], names: { [A(5)]: "x" }, claim_topics: [] }), [], "accepted values say nothing");
  // through the relay: said once, listed in src.launch_problems, gone when corrected
  const d = await rig(t); await atHead(d);
  const n0 = d.o.sent.length;
  d.o.kv.launch = JSON.stringify({ ...JSON.parse(d.o.kv.launch), chain: "Arbitrum", venues: [{ venue: "bybitt", symbol: "VARUSDT" }], exchanges: [] });
  await d.tick(3);
  const said = d.o.sent.slice(n0).filter((x) => /launch facts/.test(x));
  assert.equal(said.length, 1, "said once");
  assert.match(said[0], /chain: "Arbitrum"/); assert.match(said[0], /bybitt/); assert.match(said[0], /exchanges/);
  assert.deepEqual(d.o.r.status(d.now).launch_problems.map((p) => p.part), ["chain", "venues[0].venue", "exchanges"]);
  d.o.kv.launch = '{"chain": "arbitrum",';
  await d.tick(2);
  assert.match(d.o.sent.slice(n0).filter((x) => /launch facts/.test(x))[1] || "", /not JSON/);
  d.o.kv.launch = JSON.stringify({ chain: "arbitrum", token: TOKEN, distributor: DIST, decimals: 18, supply: 200000, token_block: 10, from_block: 25, exchange: [] });
  await d.tick(2);
  assert.deepEqual(d.o.r.status(d.now).launch_problems, []);
  assert.equal(d.o.sent.slice(n0).filter((x) => /launch facts/.test(x)).length, 2, "nothing said of accepted facts");
});


test("a late claim event signature updates only the distributor filter and survives a restart", async t => {
  const first = '0x' + '11'.repeat(32), second = '0x' + '22'.repeat(32);
  const d = await rig(t, { launch: { claim_topics: [first] } });
  const { r } = d.o, reader = r.token.reader, ledger = r.ledger;
  const filterOf = reader => reader.filters.find(f => f.kind === 'claim').topics;
  assert.deepEqual(filterOf(reader), [[first]]);
  const next = reader.next;
  for (const topics of [[first, second], [second], null]) {
    d.o.setFacts({ claim_topics: topics }); r.next.ops = 0;
    await r.readOperator(d.now); await r.arrange(d.o.facts(), d.now);
    assert.strictEqual(r.token.reader, reader); assert.strictEqual(r.ledger, ledger);
    assert.equal(reader.next, next); assert.deepEqual(filterOf(reader), topics ? [topics] : []);
  }
  for (const invalid of [second, {}, [second, "bad"]]) {
    d.o.setFacts({ claim_topics: invalid }); r.next.ops = 0;
    await r.readOperator(d.now); await r.arrange(d.o.facts(), d.now);
    assert.deepEqual(reader.filters.map(f => f.kind), ["transfer"]);
    assert.strictEqual(r.token.reader, reader); assert.strictEqual(r.ledger, ledger); assert.equal(reader.next, next);
  }
  d.o.setFacts({ claim_topics: [second] });
  const reloaded = d.o.again(); await reloaded.start();
  assert.deepEqual(filterOf(reloaded.r.token.reader), [[second]]);
});
