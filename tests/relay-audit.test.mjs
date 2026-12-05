import { signIn, cookieOf, privateState } from './rehearsal-session.mjs';
// The outside audit of 5 Dec 2026 (.cache/next/codex-audit.md), the relay's findings: each scenario as the audit states
// it, through the relay object where the fault is the object's, failing on main (7505444) and passing after its fix.
// The stand-in chain and object are tests/relay-audit-kit.mjs; nothing here calls a network.
import test from "node:test";
import assert from "node:assert/strict";
import { chain, object, tr, A, ZERO, DIST, DEAD, ONE } from "./relay-audit-kit.mjs";

const quiet = (t) => t.mock.method(console, "log", () => {});
const R = (n) => A(0x7000 + n);
async function until(o, done, max = 30) { for (let i = 0; i < max && !done(); i++) await o.step(); }

// ---------- B01: what the ledger covered is saved state ----------
test("B01: a token_block given after the ledger read from a later block leaves holders null and tells the operator; a rebuild covers it (3 holders, not 1)", async (t) => {
  quiet(t);
  const w = chain([tr(10, 0, ZERO, R(1), 100), tr(10, 1, ZERO, R(2), 100), tr(22, 0, ZERO, R(3), 100)]);
  const o = object(w, { launch: { from_block: 20 } });
  await o.start();
  await until(o, () => o.r.ledger.cursor === w.head);
  assert.equal(o.r.ledger.cursor, 100);
  assert.equal(o.r.hub.lg.holders, null, "no token_block: holders unknown");
  o.setFacts({ token_block: 10 });
  await o.step();
  assert.equal(o.r.hub.lg.holders, null, "the ledger read from block 20: the two mints at block 10 are not in its balances");
  assert.equal(o.r.hub.lg.burn, null, "nor is a burn total since the token's first block");
  const u = o.r.status(Date.now()).ledger.uncovered;
  assert.deepEqual(u.map((g) => [g.fact, g.value, g.first]), [["token_block", 10, 20]]);
  assert.equal(o.sent.filter((s) => /does not cover the launch facts/.test(s)).length, 1);
  assert.match(o.sent.at(-1), /first block is given as 10, but the ledger read from block 20/);
  await o.step();
  assert.equal(o.sent.filter((s) => /does not cover/.test(s)).length, 1, "told once");
  o.kv.ledger = "rebuild 2026-12-05T10:00Z";
  await o.step();
  await until(o, () => o.r.ledger.cursor === w.head && o.r.lgc.status === "live");
  assert.equal(o.r.ledger.s.first, 10);
  assert.equal(o.r.hub.lg.holders.count, 3);
  assert.equal(o.r.status(Date.now()).ledger.uncovered, null);
});

test("B01: a from_block given before the ledger applied anything counts the claims from it (not null for good)", async (t) => {
  quiet(t);
  const w = chain([tr(10, 0, ZERO, DIST, 100), tr(30, 0, DIST, R(1), 25)]);
  const o = object(w, { launch: { token_block: 10 } });
  await o.start();
  o.setFacts({ from_block: 25 });
  await until(o, () => o.r.ledger.cursor === w.head);
  assert.ok(o.r.hub.lg.genesis, "claims shown");
  assert.equal(o.r.hub.lg.genesis.claimed, 25);
  assert.equal(o.r.ledger.s.flows, 25);
});

test("B01: a from_block given after the ledger applied blocks with no window: the log replayed with it (round 5), the payment before the window no claim; one before the log's first block null, told, and counted by a rebuild", async (t) => {
  quiet(t);
  const w = chain([tr(10, 0, ZERO, DIST, 100), tr(12, 0, DIST, R(9), 5), tr(30, 0, DIST, R(1), 25)]);
  const o = object(w, { launch: { token_block: 10 } });
  await o.start();
  await until(o, () => o.r.ledger.cursor === w.head);
  o.setFacts({ from_block: 25 });
  await o.step();
  await until(o, () => o.r.lgc.status === "live" && o.r.hub.lg.genesis);
  assert.equal(o.r.hub.lg.genesis.claimed, 25, "the payment before the window is no claim");
  assert.equal(o.r.hub.lg.genesis.recipients, 1);
  assert.ok(!o.sent.some((s) => /does not cover/.test(s)), "the log covers it: nothing to tell");
  // a window before the log's first block: what the log never held cannot be replayed
  const w2 = chain([tr(10, 0, ZERO, DIST, 100), tr(12, 0, DIST, R(9), 5), tr(30, 0, DIST, R(1), 25)]);
  const o2 = object(w2, { launch: { from_block: 25 } });
  await o2.start();
  await until(o2, () => o2.r.ledger.cursor === w2.head);
  o2.setFacts({ from_block: 11 });
  await o2.step();
  await until(o2, () => o2.r.lgc.status === "live");
  assert.equal(o2.r.hub.lg.genesis, null, "claims from block 11: the log starts at 25");
  assert.match(o2.sent.find((s) => /does not cover/.test(s)) || "", /claims are to count from block 11, but the ledger read from block 25/);
  o2.kv.ledger = "rebuild 2026-12-05T10:00Z";
  await o2.step();
  await until(o2, () => o2.r.ledger.cursor === w2.head && o2.r.lgc.status === "live");
  assert.equal(o2.r.hub.lg.genesis.claimed, 30, "both payments, read from block 11");
  assert.equal(o2.r.hub.lg.genesis.recipients, 2);
});

// ---------- B02: the distribution's size ----------
test("B02: the distributor funded before the claims window: 100 distributed, 25 claimed is 25%, not 0% of 0", async (t) => {
  quiet(t);
  const w = chain([tr(10, 0, ZERO, DIST, 100), tr(30, 0, DIST, R(1), 25)]);
  const o = object(w, { launch: { token_block: 10, from_block: 25 } });
  await o.start();
  await until(o, () => o.r.ledger.cursor === w.head);
  const g = o.r.hub.lg.genesis;
  assert.equal(g.tokens, 100);
  assert.equal(g.claimed, 25);
  assert.equal(g.share, 0.25);
  assert.equal(o.r.hub.lg.bands.rows.find((b) => b.recipients === 1).share, 0.25);
  assert.equal(o.r.hub.lgs.claimed_share.at(-1), 0.25);
  assert.equal(o.r.hub.lgl.recipients[0].share, 0.25);
});

test("B02: without the balances from the token's first block the distribution's size is unknown: its shares are null, never 0", async (t) => {
  quiet(t);
  const w = chain([tr(10, 0, ZERO, DIST, 100), tr(30, 0, DIST, R(1), 25)]);
  const o = object(w, { launch: { from_block: 25 } });
  await o.start();
  await until(o, () => o.r.ledger.cursor === w.head);
  const g = o.r.hub.lg.genesis;
  assert.equal(g.claimed, 25);
  assert.equal(g.tokens, null);
  assert.equal(g.share, null);
  assert.ok(o.r.hub.lg.bands.rows.every((b) => b.share === null));
  assert.equal(o.r.hub.lgs.claimed_share, null);
  assert.equal(o.r.hub.lgl.recipients[0].share, null);
});

// ---------- B03: the applied boundary's hash is committed with the cursor ----------
test("B03: an eviction after a range was applied, before the object's state was saved: the next range is still checked against the block applied (a replaced block stops the ledger)", async (t) => {
  quiet(t);
  const w = chain([tr(10, 0, ZERO, DIST, 100), tr(30, 0, DIST, R(1), 25), tr(105, 0, DIST, R(2), 5)]);
  const o = object(w, { launch: { token_block: 10, from_block: 25 } });
  await o.start();
  await o.r.save(Date.now());                              // the object's state saved before the ledger applied anything
  await until(o, () => o.r.ledger.cursor === w.head);
  assert.equal(o.r.ledger.cursor, 100);
  // evicted before its next save; block 100 is then replaced (a reorganisation deeper than the blocks held back)
  const o2 = o.again();
  await o2.start();
  w.hashes[100] = "0x" + "ee".repeat(32);
  w.head = 110;
  await o2.step();
  assert.equal(o2.r.lgc.status, "stopped", `the replaced block was noticed (status ${o2.r.lgc.status}, cursor ${o2.r.ledger.cursor})`);
  assert.match(o2.r.lgc.reason, /block 100 was replaced after the ledger applied it/);
  assert.equal(o2.r.ledger.cursor, 100, "nothing applied on top of it");
});

test("B03: a range cut at LEDGER_CAP keeps the hash of the part's last block; after a restart the rest is checked against it", async (t) => {
  quiet(t);
  const w = chain([tr(10, 0, ZERO, DIST, 100), tr(50, 0, DIST, R(1), 1), tr(51, 0, DIST, R(2), 1), tr(52, 0, DIST, R(3), 1), tr(53, 0, DIST, R(4), 1)]);
  const o = object(w, { launch: { token_block: 10, from_block: 25 }, env: { LEDGER_CAP: "2" } });
  await o.start();
  await o.step();
  const at = o.r.ledger.cursor;
  assert.ok(at < w.head, `cut short (at ${at})`);
  assert.deepEqual(o.r.ledger.log.hash, { block: at, hash: "0x" + at.toString(16).padStart(64, "0") }, "the part's own last block and its hash, kept with the log's cursor");
  // a restart (the queue lost), and the part's last block replaced meanwhile
  const o2 = o.again({ env: { LEDGER_CAP: "2" } });
  await o2.start();
  w.hashes[at] = "0x" + "ee".repeat(32);
  await o2.step();
  assert.equal(o2.r.lgc.status, "stopped", `noticed (cursor ${o2.r.ledger.cursor})`);
  assert.equal(o2.r.ledger.cursor, at);
});

// ---------- B04: two votes are two providers agreeing on the same logs ----------
const wrongAmount = (result) => result.map((l) => ({ ...l, data: "0x" + (999n * ONE).toString(16).padStart(64, "0") }));

test("B04: logs an empty-list confirmer supplied are its vote, not the first endpoint's: the confirmer cannot agree with itself", async (t) => {
  quiet(t);
  // e0 leads and answers the reader's logs empty (its log index behind its head); e1, holding the range, sends them with a
  // wrong amount; e2 is honest but a block behind
  const st = { lag: true };
  const w = chain([tr(10, 0, ZERO, DIST, 100), tr(30, 0, DIST, R(1), 25)], {
    lie: (i, m, p, res) => (m !== "eth_getLogs" ? undefined : i === 0 && st.lag ? [] : i === 1 ? wrongAmount(res) : undefined) });
  w.heads = { 0: 100, 1: 100, 2: 99 };
  const o = object(w, { launch: { token_block: 10, from_block: 25 } });
  await o.start();
  for (let k = 0; k < 4; k++) await o.step();
  assert.ok(!(o.r.ledger.cursor >= 30), `the wrong amount was not applied (cursor ${o.r.ledger.cursor}, claimed ${o.r.hub.lg && o.r.hub.lg.genesis && o.r.hub.lg.genesis.claimed})`);
  // e0's index catches up and e2 reaches the head: the two honest answers agree
  st.lag = false; w.heads = null;
  await until(o, () => o.r.ledger.cursor === w.head);
  assert.equal(o.r.hub.lg.genesis.claimed, 25);
});

test("B04: two endpoints with the same block hash but another amount do not agree: the honest two are applied", async (t) => {
  quiet(t);
  const w = chain([tr(10, 0, ZERO, DIST, 100), tr(30, 0, DIST, R(1), 25)], { lie: (i, m, p, res) => (m === "eth_getLogs" && i === 0 ? wrongAmount(res) : undefined) });
  w.heads = { 0: 101, 1: 100, 2: 100 };                   // e0 leads: the reader reads its (wrong) logs first
  const o = object(w, { launch: { token_block: 10, from_block: 25 } });
  await o.start();
  await until(o, () => o.r.ledger.cursor >= 100);
  assert.equal(o.r.hub.lg.genesis.claimed, 25, "the amount two honest endpoints agree on");
  assert.equal(o.r.hub.lg.genesis.tokens, 100);
});

// ---------- B05: one rule for a burn ----------
test("B05: 25 tokens sent to the zero address are a burn in the events and in the ledger's total, list and count", async (t) => {
  quiet(t);
  const w = chain([tr(10, 0, ZERO, R(1), 100), tr(40, 0, R(1), ZERO, 25), tr(41, 0, R(1), DEAD, 5)]);
  const o = object(w, { launch: { token_block: 10, from_block: 25 } });
  await o.start();
  await until(o, () => o.r.ledger.cursor === w.head);
  const ev = o.r.hub.ring.filter((e) => e.kind === "transfer").map((e) => JSON.parse(e.s)[2]);
  assert.deepEqual(ev.filter((e) => e.burn).map((e) => e.tokens), [25, 5], "the events mark both");
  const b = o.r.hub.lg.burn;
  assert.equal(b.tokens, 30, "the ledger counts both");
  assert.equal(b.transfers, 2);
  assert.equal(b.list.length, 2);
  assert.equal(b.share, 0.03);
  assert.equal(o.r.hub.lg.holders.count, 1, "the zero address is never a holder");
});

test("B05: a burn before the claims window counts in the burn, a total since the token's first block", async (t) => {
  quiet(t);
  const w = chain([tr(10, 0, ZERO, R(1), 100), tr(12, 0, R(1), DEAD, 7), tr(40, 0, R(1), DEAD, 3)]);
  const o = object(w, { launch: { token_block: 10, from_block: 25 } });
  await o.start();
  await until(o, () => o.r.ledger.cursor === w.head);
  assert.equal(o.r.hub.lg.burn.tokens, 10);
  assert.equal(o.r.hub.lg.burn.transfers, 2);
});

// ---------- B08: live means read just now ----------
test("B08: after the chain reader has failed ALERT_CHAIN_FAILS polls in a row the ledger's figures are not called live; read again, they are", async (t) => {
  quiet(t);
  const w = chain([tr(10, 0, ZERO, R(1), 100)]);
  const o = object(w, { launch: { token_block: 10, from_block: 25 } });
  await o.start();
  await until(o, () => o.r.ledger.cursor === w.head);
  assert.equal(o.r.hub.lg.status, "live");
  w.down = new Set([0, 1, 2]);
  for (let k = 0; k < 11; k++) await o.step();
  assert.equal(o.r.hub.lg.status, "live", "eleven failed polls: still within the alert's threshold");
  await o.step();
  assert.equal(o.r.token.fails, 12);
  assert.equal(o.r.hub.lg.status, "behind", "twelve: not live");
  assert.match(o.r.hub.lg.note, /chain reader has not read cleanly 12 times in a row/);
  assert.equal(o.r.status(Date.now()).ledger.status, "behind");
  const frame = o.r.hub.frames().join("");
  assert.match(frame, /"status":"behind"/, "and readers are sent it");
  w.down = new Set();
  w.head += 4;
  await o.step();
  assert.equal(o.r.hub.lg.status, "live");
  assert.equal(o.r.hub.lg.note, null);
});

test("B08 (the relay's half of the reset): the operator's reset sends a new epoch whose snapshot carries lg, lgl and lgs null, and closes every socket", async (t) => {
  quiet(t);
  const w = chain([tr(10, 0, ZERO, R(1), 100)]);
  const o = object(w, { launch: { token_block: 10, from_block: 25 } });
  await o.start();
  await until(o, () => o.r.ledger.cursor === w.head);
  assert.ok(o.r.hub.lg);
  const closed = [], epoch = o.r.hub.epoch;
  o.ctx.getWebSockets = () => [{ close: (c) => closed.push(c) }];
  o.kv.reset = "2026-12-05T11:00Z rehearsal over";
  await o.r.readOperator(Date.now());
  assert.deepEqual(closed, [1012]);
  assert.notEqual(o.r.hub.epoch, epoch);
  const snap = JSON.parse(o.r.hub.greet({})[0]);
  assert.equal(snap.lg, null); assert.equal(snap.lgl, null); assert.equal(snap.lgs, null);
  const state = JSON.parse(o.r.hub.state());
  assert.equal(state.lg, null);
});

// ---------- B09: a start that fails is tried again ----------
test("B09: a ledger whose first open fails (a passing SQLite error) is opened on a later tick, and only then counted as open", async (t) => {
  quiet(t);
  const { sqlStorage } = await import("./relay-sql.mjs");
  const st = sqlStorage();
  let fail = 1;
  const sql = { exec: (...a) => { if (fail > 0) { fail--; throw new Error("SQLITE_BUSY: database is locked"); } return st.sql.exec(...a); } };
  const w = chain([tr(10, 0, ZERO, R(1), 100)]);
  const o = object(w, { launch: { token_block: 10, from_block: 25 }, st, sql });
  await o.start();
  assert.equal(o.r.ledger, null, "the first open failed");
  assert.match(o.r.status(Date.now()).ledger.error, /SQLITE_BUSY/);
  assert.equal(o.r.status(Date.now()).ledger.status, "unopened");
  await o.step();
  assert.ok(o.r.ledger, "opened on the next tick");
  await until(o, () => o.r.ledger.cursor === w.head);
  assert.equal(o.r.hub.lg.holders.count, 1);
  assert.equal(o.r.status(Date.now()).ledger.error, null);
});

test("B09: a ledger that cannot be opened for LEDGER_BEHIND_MS is told once, and its return", async (t) => {
  quiet(t);
  const { sqlStorage } = await import("./relay-sql.mjs");
  const st = sqlStorage();
  let broken = true;
  const sql = { exec: (...a) => { if (broken) throw new Error("SQLITE_IOERR"); return st.sql.exec(...a); } };
  const w = chain([tr(10, 0, ZERO, R(1), 100)]);
  const o = object(w, { launch: { token_block: 10, from_block: 25, at: new Date(Date.now() + 3600e3).toISOString() }, st, sql });
  await o.start();
  const t0 = Date.now();
  await o.r.checkAlerts(t0);
  await o.step(t0 + 60e3); await o.r.checkAlerts(t0 + 60e3);
  assert.equal(o.sent.length, 0);
  await o.step(t0 + 601e3); await o.r.checkAlerts(t0 + 601e3);
  assert.equal(o.sent.filter((s) => /ledger could not be opened/.test(s)).length, 1);
  broken = false;
  await o.step(t0 + 660e3); await o.r.checkAlerts(t0 + 660e3);
  assert.ok(o.r.ledger);
  assert.ok(o.sent.some((s) => /ledger is open/.test(s)));
});

// ---------- B15: an accepted rebuild survives a restart ----------
test("B15: a rebuild read from OPS and saved, then an eviction before the ledger's step: the new object rebuilds", async (t) => {
  quiet(t);
  const w = chain([tr(10, 0, ZERO, R(1), 100), tr(40, 0, R(1), R(2), 10)]);
  const o = object(w, { launch: { token_block: 10, from_block: 25 } });
  await o.start();
  await until(o, () => o.r.ledger.cursor === w.head);
  o.kv.ledger = "rebuild 2026-12-05T12:00Z";
  await o.r.readOperator(Date.now());                       // accepted: the switch saved at once
  const o2 = o.again();                                     // evicted before the tick reached the ledger
  await o2.start();
  await o2.step();
  assert.ok(o2.sent.some((s) => /being rebuilt from block 10/.test(s)), `rebuilt (${o2.sent.join(" | ")})`);
  await until(o2, () => o2.r.ledger.cursor === w.head && o2.r.lgc.status === "live");
  assert.equal(o2.r.hub.lg.holders.count, 2);
  // done once: a third object does not rebuild again
  const o3 = o2.again();
  await o3.start();
  await o3.step();
  assert.ok(!o3.sent.some((s) => /being rebuilt/.test(s)), "not again");
});

test("B15: a rebuild accepted while the token is not followed yet waits for it instead of being dropped", async (t) => {
  quiet(t);
  const w = chain([tr(10, 0, ZERO, R(1), 100)]);
  const o = object(w, { launch: { token_block: 10, from_block: 25 } });
  await o.start();
  await until(o, () => o.r.ledger.cursor === w.head);
  o.kv.ledger = "rebuild 2026-12-05T12:00Z";
  const tok = o.r.token;
  o.r.token = null;                                         // (decimals not read yet after a restart, say)
  await o.r.readOperator(Date.now());
  await o.r.rebuildLedger(o.facts(), Date.now());
  o.r.token = tok;
  await o.step();
  assert.ok(o.sent.some((s) => /being rebuilt/.test(s)), "rebuilt once the token is followed");
});

// ---------- B18: a forwarder is an exchange's deposit address from its forwarding on, pending or not ----------
test("B18: an address that forwarded to a published exchange before any recipient sent it tokens: a later 99 from a recipient counts as sent to an exchange", async () => {
  const { Ledger } = await import("../relay/ledger.js");
  const { sqlStorage } = await import("./relay-sql.mjs");
  const PUB = A(0xbbb), DEP = A(0xdd1), Rc = R(1), X = A(0x99), st = sqlStorage();
  const L = new Ledger(st, { key: "t", decimals: 18, distributor: DIST, flows_from: 20, published: [PUB], exclude: [], exchange: [], pools: [], vesting: {}, burn: [] });
  L.setKinds({ [DEP]: { kind: "wallet" }, [PUB]: { kind: "wallet" }, [Rc]: { kind: "wallet" }, [X]: { kind: "wallet" } });
  const T = (b, f, to, n) => ({ block: b, index: 0, ts: 1774900000 + b * 12, from: f, to, amount: BigInt(n) * ONE, tx: null });
  L.apply({ from: 10, to: 10, transfers: [T(10, ZERO, DIST, 1000), T(10, ZERO, X, 50)] });
  L.apply({ from: 11, to: 30, transfers: [T(25, DIST, Rc, 100), T(26, X, DEP, 50), T(27, DEP, PUB, 50)] });   // DEP forwards; nothing pending at it
  L.apply({ from: 31, to: 40, transfers: [T(35, Rc, DEP, 99)] });
  const x = L.exact();
  assert.equal(x.did.find((r) => r.key === "exchange").tokens, 99);
  assert.equal(x.did.find((r) => r.key === "elsewhere").tokens, 0);
  assert.equal(st.db.prepare("SELECT dep FROM lg_addr WHERE a = ?").get(DEP).dep, 1);
});

// ---------- B19: a learned deposit address is an exchange's in every ranking ----------
test("B19: the largest wallets leave out a learned deposit address: 1 of 1,000 is 0.1%, not 9.9% with its 98", async () => {
  const { Ledger } = await import("../relay/ledger.js");
  const { sqlStorage } = await import("./relay-sql.mjs");
  const PUB = A(0xbbb), DEP = A(0xdd1), W = R(5), Rc = R(1), st = sqlStorage();
  const L = new Ledger(st, { key: "t", decimals: 18, distributor: DIST, flows_from: 20, supply: 1000, published: [PUB], exclude: [], exchange: [], pools: [], vesting: {}, burn: [] });
  L.setKinds({ [DEP]: { kind: "wallet" }, [W]: { kind: "wallet" }, [Rc]: { kind: "wallet" }, [DIST]: { kind: "contract" }, [PUB]: { kind: "wallet" } });
  const T = (b, f, to, n) => ({ block: b, index: 0, ts: 1774900000 + b * 12, from: f, to, amount: BigInt(n) * ONE, tx: null });
  L.apply({ from: 10, to: 10, transfers: [T(10, ZERO, DIST, 900), T(10, ZERO, W, 1)] });
  // a recipient's 99 to DEP, pending there; DEP forwards 1 to an exchange: learned, holding 98
  L.apply({ from: 11, to: 30, transfers: [T(22, DIST, Rc, 99), T(25, Rc, DEP, 99), T(26, DEP, PUB, 1)] });
  assert.equal(st.db.prepare("SELECT dep FROM lg_addr WHERE a = ?").get(DEP).dep, 1);
  L.listsExact(L.s.ts);
  assert.equal(L.walletsNow.share, 0.001);
});

// ---------- B20: each UTC day's burns from every burn ----------
test("B20: 101 burns of one token in a day: the list carries the latest 100, the day's figure is 101 (and every day from the first covered)", async () => {
  const { Ledger } = await import("../relay/ledger.js");
  const { sqlStorage } = await import("./relay-sql.mjs");
  const st = sqlStorage(), H = R(3), day0 = 20545 * 86400;                    // 2026-04-02 00:00 UTC
  const L = new Ledger(st, { key: "t", decimals: 18, distributor: DIST, flows_from: 5, supply: 1000, exclude: [], exchange: [], pools: [], vesting: {}, burn: [] });
  L.apply({ from: 1, to: 9, transfers: [{ block: 1, index: 0, ts: day0 - 86400 - 5, from: ZERO, to: H, amount: 500n * ONE, tx: null }] });
  const burns = Array.from({ length: 101 }, (_, j) => ({ block: 10 + j, index: 0, ts: day0 + 60 + j * 60, from: H, to: DEAD, amount: ONE, tx: "0x" + j.toString(16) }));
  L.apply({ from: 10, to: 110, ts: day0 + 60 + 100 * 60, transfers: burns });
  const b = L.wire().burn;
  assert.equal(b.list.length, 100);
  assert.equal(b.tokens, 101);
  assert.deepEqual(b.days, { from: "2026-03-31", tokens: [0, 0, 101] });
  assert.equal(b.last_24h, 101);
  // after a restart, the same from storage
  assert.deepEqual(new Ledger(st, { key: "t", decimals: 18, distributor: DIST, flows_from: 5, supply: 1000, exclude: [], exchange: [], pools: [], vesting: {}, burn: [] }).wire().burn.days, b.days);
});

// ---------- B21 (the relay's half): an unobserved net buying is null, an observed zero 0 ----------
test("B21: a venue that reports sides configured but no minute observed: net buying, buys, sells and their start are null, not 0", async (t) => {
  quiet(t);
  const w = chain([]);
  const o = object(w, { launch: { venues: [{ venue: "bybit", symbol: "VARUSDT" }] } });
  await o.r.ready;
  const now = Date.now();
  o.r.market.add("bybit", "bybit", "VARUSDT", "USDT", { sides: true, now });
  const n = o.r.net24(now, null);
  assert.deepEqual([n.net_24h, n.buy_24h, n.sell_24h, n.net_from], [null, null, null, null]);
  assert.ok(Array.isArray(n.sides), "the coverage label as before");
  // a minute observed with no taker volume either way: an observed 0
  o.r.hub.bars.push({ start: Math.floor(now / 60e3) * 60e3 - 60e3, o: 1, h: 1, l: 1, c: 1, v: 0, closed: true, buy: 0, sell: 0, net: 0 });
  const m = o.r.net24(now, null);
  assert.deepEqual([m.net_24h, m.buy_24h, m.sell_24h], [0, 0, 0]);
  assert.ok(Number.isFinite(m.net_from));
});

// ---------- B25: an unavailable wallet lookup is not a nonexistent wallet ----------
test("B25: the object's 503 (or no answer) reaches the reader as 503, no-store, never a cached 404; a real 404 stays a 404", async (t) => {
  const worker = (await import("../relay/worker.js")).default;
  const puts = [], store = new Map();
  globalThis.caches = { default: { match: async (req) => store.get(req.url), put: async (req, res) => { puts.push([req.url, res.status]); store.set(req.url, res.clone()); } } };
  t.after(() => { delete globalThis.caches; });
  const ctx = { waitUntil: (p) => p };
  const envWith = (fetch) => ({ OPS: { get: async () => null }, RELAY: { idFromName: (n) => n, get: () => ({ fetch }) } });
  const a = "0x" + "ab".repeat(20);
  let r = await worker.fetch(new Request(`https://varmonitor.xyz/live/wallet/${a}`), envWith(async () => new Response("upstream busy", { status: 503 })), ctx);
  assert.equal(r.status, 503);
  assert.equal(r.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(puts, [], "nothing cached");
  r = await worker.fetch(new Request(`https://varmonitor.xyz/live/wallet/${a}`), envWith(async () => { throw new Error("object unreachable"); }), ctx);
  assert.equal(r.status, 503);
  r = await worker.fetch(new Request(`https://varmonitor.xyz/live/wallet/${a}`), envWith(async () => new Response("Not found", { status: 404 })), ctx);
  assert.equal(r.status, 404);
  assert.equal(r.headers.get("Cache-Control"), "public, max-age=60");
});

// ---------- B34: a check that could not run is not a pass ----------
test("B34: the hourly check with the distributor's balance unreadable records the scan's result and the chain check as unavailable, not ok", async (t) => {
  quiet(t);
  const w = chain([tr(10, 0, ZERO, DIST, 100), tr(30, 0, DIST, R(1), 25)], { lie: (i, m) => (m === "eth_call" ? { error: { code: -32000, message: "header not found" } } : undefined) });
  const o = object(w, { launch: { token_block: 10, from_block: 25 } });
  await o.start();
  await until(o, () => o.r.ledger.cursor === w.head);
  await o.r.auditLedger(Date.now());
  const a = o.r.status(Date.now()).ledger.audit;
  assert.equal(a.ok, null, "not verified");
  assert.equal(a.complete, false);
  assert.equal(a.checks.scan, "ok");
  assert.match(a.checks.distributor, /^unavailable: /);
  // three hours in a row unverified: told once
  await o.r.auditLedger(Date.now() + 3600e3); await o.r.auditLedger(Date.now() + 7200e3);
  assert.equal(o.sent.filter((s) => /could not verify the distributor/.test(s)).length, 1);
});

// ---------- B06 (the relay's half): the first trade and the launch price, kept by the relay ----------
test("B06: the first bar with turnover from a minute before `at` is the first trade; the first five-minute bucket's close the launch price; a restart keeps both, a reset clears them", async (t) => {
  quiet(t);
  const w = chain([]), at = Date.parse("2026-12-10T12:00:00Z");
  const o = object(w, { launch: { at: new Date(at).toISOString() } });
  await o.r.ready;
  o.r.hub.set("launch", { at: new Date(at).toISOString() });
  const bar = (min, v, c) => ({ start: at + min * 60e3, o: c, h: c, l: c, c, v, closed: true, ref: "bybit", close_kind: "exchange", source_ts: at + (min + 1) * 60e3, volume_evidence: v > 0 ? "positive" : "zero" });
  assert.equal(o.r.hub.first, null, "nothing before it has happened");
  o.r.noteFirst(bar(-1, 0, 1.0));                          // a minute before `at`, no turnover: not a trade
  assert.equal(o.r.hub.first, null);
  o.r.noteFirst(bar(2, 500, 1.10));                        // the first trade at 12:02
  assert.deepEqual(o.r.hub.first, { trade: "2026-12-10T12:02:00Z", launch_price: null, launch_price_at: null });
  o.r.noteFirst(bar(3, 900, 1.20));
  o.r.noteFirst(bar(4, 700, 1.25));                        // 12:04 closes the 12:00-12:05 bucket
  assert.deepEqual(o.r.hub.first, { trade: "2026-12-10T12:02:00Z", launch_price: 1.25, launch_price_at: "2026-12-10T12:05:00Z" });
  o.r.noteFirst(bar(5, 900, 2.0));
  assert.equal(o.r.hub.first.launch_price, 1.25, "never changed after");
  assert.match(o.r.hub.state(), /"first":\{"trade":"2026-12-10T12:02:00Z","launch_price":1.25/, "in state.json (so the hourly file keeps it)");
  // evicted: the new object has them from storage before any bar
  const o2 = o.again();
  await o2.r.ready;
  assert.deepEqual(o2.r.hub.first, o.r.hub.first);
  o2.r.noteFirst(bar(30, 100, 9));
  assert.equal(o2.r.hub.first.trade, "2026-12-10T12:02:00Z");
  o2.kv.reset = "2026-12-10T13:00Z rehearsal over";
  await o2.r.readOperator(Date.now());
  assert.equal(o2.r.hub.first, null, "the operator's reset starts them again");
  assert.equal(o2.store.get("first"), undefined);
});

// ---------- B17 (the relay's half): the latest claims as the ledger files them ----------
test("B17: lgl.claims lists the latest claims newest first; a payment to an address excluded (from the start or late) is none", async (t) => {
  quiet(t);
  const X = A(0x5eeb);
  const w = chain([tr(10, 0, ZERO, DIST, 100), tr(30, 0, DIST, R(1), 25), tr(31, 0, DIST, X, 15), tr(32, 0, DIST, R(2), 8)]);
  const o = object(w, { launch: { token_block: 10, from_block: 25, exclude: [] } });
  await o.start();
  await until(o, () => o.r.ledger.cursor === w.head);
  assert.deepEqual(o.r.hub.lgl.claims.map((c) => [c.address, c.tokens]), [[R(2), 8], [X, 15], [R(1), 25]]);
  assert.match(o.r.hub.lgl.claims[0].tx, /^0x/);
  assert.equal(o.r.hub.lgl.claims[0].ts, new Date((1774900000 + 32 * 12) * 1000).toISOString().slice(0, 19) + "Z");
  o.setFacts({ exclude: [X] });                            // the sweep address named late
  await o.step();
  assert.deepEqual(o.r.hub.lgl.claims.map((c) => c.address), [R(2), R(1)]);
  const e = object(chain(w.transfers), { launch: { token_block: 10, from_block: 25, exclude: [X] } });
  await e.start();
  await until(e, () => e.r.ledger.cursor === 100);
  assert.deepEqual(e.r.hub.lgl.claims, o.r.hub.lgl.claims, "the same as a run that had it from the first block");
  const n = object(chain(w.transfers), { launch: { token_block: 10, from_block: 25, exclude: undefined } });
  await n.start();
  await until(n, () => n.r.ledger.cursor === 100);
  assert.equal(n.r.hub.lgl.claims, null, "claims unknown without `exclude`");
});

// ======== round 2 ========
const { Ledger: LedgerR2, Replay: ReplayR2 } = await import("../relay/ledger.js");
const { sqlStorage: sqlR2 } = await import("./relay-sql.mjs");
const ledgerR2 = (more = {}) => { const st = sqlR2(); return { st, L: new LedgerR2(st, { key: "t", decimals: 18, distributor: DIST, flows_from: 20, supply: 1000, published: [], exclude: [], exchange: [], pools: [], vesting: {}, burn: [], ...more }) }; };
const TT = (b, f, to, n, i = 0) => ({ block: b, index: i, ts: TS0R2 + b * 12, from: f, to, amount: BigInt(n) * ONE, tx: null });
const TS0R2 = 1774900800;                                  // 2026-03-30 20:00 UTC: blocks 0..299 in one hour

// ---------- B37: a transfer to oneself is no join and no leave ----------
test("B37: the only holder sends its ten tokens to itself: holders stay 1, joined and left do not move (before and inside the window)", () => {
  const { L } = ledgerR2();
  const H = R(4);
  L.apply({ from: 1, to: 5, ts: TS0R2 + 60, transfers: [TT(1, ZERO, H, 10)] });
  const j0 = L.s.joined, l0 = L.s.left;
  L.apply({ from: 6, to: 10, ts: TS0R2 + 120, transfers: [TT(8, H, H, 10)] });                  // before flows_from
  L.apply({ from: 11, to: 30, ts: TS0R2 + 360, transfers: [TT(25, H, H, 10)] });                // inside the window
  assert.equal(L.exact().holders.count, 1);
  assert.deepEqual([L.s.joined - j0, L.s.left - l0], [0, 0]);
  assert.equal(L.exact().holders.bands.reduce((a, x) => a + x.holders, 0), 1);
});

// ---------- round 2, item 6: "behind" clears on the first clean poll, whatever it reads ----------
for (const [name, recover] of [
  ["(i) new logs", (w) => { w.transfers.push(tr(w.head + 2, 0, R(1), R(6), 1)); w.head += 4; }],
  ["(ii) an empty range", (w) => { w.head += 4; }],
  ["(iii) no range at all: the reader is at the head", () => {}],
]) {
  test(`item 6: twelve failed chain polls, then a clean one with ${name}: "live" again on that poll`, async (t) => {
    quiet(t);
    const w = chain([tr(10, 0, ZERO, R(1), 100)]);
    const o = object(w, { launch: { token_block: 10, from_block: 25 } });
    await o.start();
    await until(o, () => o.r.ledger.cursor === w.head);
    w.down = new Set([0, 1, 2]);
    for (let k = 0; k < 12; k++) await o.step();
    assert.equal(o.r.hub.lg.status, "behind");
    w.down = new Set();
    recover(w);
    await o.step();
    assert.equal(o.r.token.fails, 0);
    assert.equal(o.r.hub.lg.status, "live", `after one clean poll (cursor ${o.r.ledger.cursor}, head ${w.head})`);
    assert.equal(o.r.ledger.cursor, w.head);
  });
}

test("item 6, the mechanism: a head that no endpoint moves for STUCK_MS on the reader's clock makes every poll a failed one, and from the twelfth the ledger is behind; a moving head clears it", async (t) => {
  quiet(t);
  const w = chain([tr(10, 0, ZERO, R(1), 100)]);
  const o = object(w, { launch: { token_block: 10, from_block: 25 } });
  await o.start();
  await until(o, () => o.r.ledger.cursor === w.head);
  let k = 0;
  for (; k < 30 && o.r.hub.lg.status === "live"; k++) { o.clock += 5000; await o.step(); }
  assert.equal(o.r.hub.lg.status, "behind");
  assert.ok(k >= 12 + 12, `not before a minute and twelve polls (${k})`);
  assert.match(o.r.token.err, /no endpoint's head has moved past block 100/);
  w.head += 4; o.clock += 5000;
  await o.step();
  assert.equal(o.r.hub.lg.status, "live");
});

// ---------- B38: equal claims ranked by the documented tie-break, in SQL, before the limit ----------
test("B38: 160 equal claims: the largest recipients are the 100 lowest addresses (ties by address, ascending)", () => {
  const { L } = ledgerR2({ flows_from: 5 });
  const who = Array.from({ length: 160 }, (_, j) => A(0x10000 + j));
  L.apply({ from: 1, to: 4, ts: TS0R2, transfers: [TT(1, ZERO, DIST, 1000)] });
  L.apply({ from: 5, to: 6, ts: TS0R2 + 72, transfers: who.map((a, j) => TT(6, DIST, a, 1, j)) });
  const got = L.listsExact(L.s.ts).recipients.map((r) => r.address);
  assert.equal(got.length, 100);
  assert.deepEqual(got, who.slice(0, 100));
});

// ---------- S07: readers send nothing; a message closes the socket ----------
test("S07: an application message from a reader closes its socket (1003) and counts it out once", async (t) => {
  quiet(t);
  const o = object(chain([]), {});
  await o.r.ready;
  const closed = [], ws = { close: (c) => closed.push(c) };
  o.r.readers = 3;
  o.r.webSocketMessage(ws, "hello");
  assert.deepEqual(closed, [1003]);
  assert.equal(o.r.readers, 2);
  o.r.webSocketClose(ws, 1003);
  assert.equal(o.r.readers, 2, "its close is not counted again");
});

// ---------- S08: public status names the endpoint, a category and a code, never the provider's text ----------
test("S08: an endpoint's error text (a keyed provider echoing its key) never reaches src; its host, category and code do", async (t) => {
  quiet(t);
  const SECRET = "sk_live_SECRET123";
  const w = chain([tr(10, 0, ZERO, R(1), 100)], { lie: (i, m) => (i === 0 && m === "eth_getLogs" ? { error: { code: -32000, message: `quota exceeded for https://keyed.example/v2/${SECRET}` } } : undefined) });
  const w2 = chain([tr(10, 0, ZERO, R(1), 100)]);
  const thrower = async (u, init) => { if (new URL(u).origin === "https://e1.example") throw new Error(`connect ECONNREFUSED https://user:${SECRET}@e1.example`); return w.fetchImpl(u, init); };
  const o = object({ ...w, rpc: () => new (w.rpc().constructor)(["https://e0.example", "https://e1.example", "https://e2.example"], { fetchImpl: thrower, timeoutMs: 2000 }) },
    { launch: { token_block: 10, from_block: 25 } });
  await o.start();
  for (let k = 0; k < 3; k++) await o.step();
  const text = JSON.stringify(o.r.status(Date.now())) + JSON.stringify(o.r.hub.src) + o.r.hub.state();
  assert.ok(!text.includes(SECRET), "no provider text in the public status");
  const by = o.r.status(Date.now()).endpoints.by.arbitrum;
  assert.ok(by["e0.example"].other >= 1 || by["e0.example"].error >= 1, JSON.stringify(by));
  const errs = Object.values(o.r.rpcs.get("arbitrum").stats).filter((v) => typeof v === "string").join(" ");
  assert.ok(!errs.includes(SECRET), errs);
  void w2;
});

// ---------- S06: the wallet limiter's table of callers is bounded ----------
test("S06: callers refused by the isolate's ceiling leave no entry; the table never passes its bound however many callers come", async () => {
  const { walletLimit, forgetWalletLimits, walletCallers, WALLET_LIMITS } = await import("../relay/worker.js");
  forgetWalletLimits();
  const t0 = 1_800_000_000_000;
  for (let i = 0; i < WALLET_LIMITS.forward_per_s; i++) assert.equal(walletLimit(`198.51.100.${i}`, t0), 0);
  for (let i = 0; i < 3000; i++) assert.ok(walletLimit(`10.${i >> 8}.${i & 255}.9`, t0 + 10) > 0, "past the ceiling");
  assert.equal(walletCallers(), WALLET_LIMITS.forward_per_s, "the refused made no entry");
  // a crowd over many seconds, each admitted once: the table stays within its bound
  forgetWalletLimits();
  let most = 0;
  for (let s = 0; s < 600; s++) { for (let i = 0; i < 20; i++) walletLimit(`2001:db8:${s}:${i}::1`, t0 + s * 1000); most = Math.max(most, walletCallers()); }
  assert.ok(most <= WALLET_LIMITS.callers_max, `${most} entries`);
  forgetWalletLimits();
});

// ---------- S03: rehearsal access ends with its secret ----------
test("S03: the Worker's cached secret expires a minute after its last successful read, KV failing or not", async (t) => {
  const { default: worker, forgetSecret } = await import("../relay/worker.js");
  forgetSecret();
  const SECRET = "Zq3v9-wE_7kR2mP8xL4nT6yB";
  let now = 1_800_000_000_000, broken = false;
  t.mock.method(Date, "now", () => now);
  const env = { OPS: { get: async (k) => { if (broken) throw new Error("KV unavailable"); return k === "rehearsal" ? SECRET : null; } },
    RELAY: { idFromName: (n) => n, get: () => ({ fetch: async () => new Response('{"t":"snap"}') }) } };
  const Cookie = cookieOf(await signIn(env, SECRET));
  const go = () => worker.fetch(new Request(privateState, { headers: { Cookie } }), env, { waitUntil() {} });
  assert.equal((await go()).status, 200);
  broken = true;
  now += 30e3; assert.equal((await go()).status, 200, "within the minute of its last read");
  now += 31e3; assert.equal((await go()).status, 404, "a minute past its last successful read: gone, though KV could not say");
  now += 120e3; assert.equal((await go()).status, 404);
  broken = false; now += 11e3;
  assert.equal((await go()).status, 200, "read again once KV answers");
  forgetSecret();
});

test("S03: the rehearsal object closes its readers' sockets when the secret changes, and sleeps when it cannot read it for a minute", async (t) => {
  quiet(t);
  const store = new Map(), socks = [], kv = { rehearsal: "Zq3v9-wE_7kR2mP8xL4nT6yB", rehearsal_launch: "{}" };
  let broken = false;
  const sock = () => { const s = { closed: null, send() {}, close(c, w) { this.closed = [c, w]; } }; socks.push(s); return s; };
  const ctx = { id: { name: "rehearsal" }, storage: { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, JSON.parse(JSON.stringify(v))); }, getAlarm: async () => 1,
    setAlarm: async () => {}, deleteAlarm: async () => {} }, blockConcurrencyWhile: (fn) => fn(), acceptWebSocket() {}, getWebSockets: () => socks.filter((s) => !s.closed) };
  const { Relay } = await import("../relay/worker.js");
  const r = new Relay(ctx, { TREASURY: "off", OPS: { get: async (k) => { if (broken) throw new Error("KV unavailable"); return k in kv ? kv[k] : null; } } });
  await r.ready;
  const t0 = Date.now();
  await r.readOperator(t0);
  const a = sock();
  await r.readOperator(t0 + 60e3);
  assert.equal(a.closed, null, "the same secret: nothing closed");
  kv.rehearsal = "Nw4x8-qR_2tY7uI1oP3aS5dF";                  // rotated
  await r.readOperator(t0 + 120e3);
  assert.deepEqual(a.closed, [4001, "rehearsal key changed"]);
  assert.equal(r.dormant, false);
  assert.ok(!JSON.stringify([...store.values()]).includes(kv.rehearsal), "the secret itself is never saved");
  broken = true;
  await r.readOperator(t0 + 150e3);
  assert.equal(r.dormant, false, "half a minute unread: carries on");
  await r.readOperator(t0 + 181e3);
  assert.equal(r.dormant, true, "a minute past its last successful read: asleep");
});

// ---------- E02: the claims in order without moving the whole tail ----------
test("E02: the claims in order (sorted blocks) agree with a sorted array through 20,000 random inserts and removals; no block outgrows 2 x B", async () => {
  const { Ordered } = await import("../relay/ledger.js");
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const o = new Ordered([], 16), ref = [];
  for (let k = 0; k < 20000; k++) {
    const x = BigInt(rnd(500));
    if (rnd(3) && ref.length) { const v = ref[rnd(ref.length)]; assert.equal(o.remove(v), true); ref.splice(ref.indexOf(v), 1); }
    else { o.insert(x); let i = 0; while (i < ref.length && ref[i] < x) i++; ref.splice(i, 0, x); }
    if (k % 997 === 0) {
      assert.equal(o.length, ref.length);
      for (let i = 0; i < ref.length; i += 37) assert.equal(o.at(i), ref[i]);
      for (const y of [0n, 250n, 499n, 600n]) assert.equal(o.atMost(y), ref.filter((v) => v <= y).length);
      assert.ok(o.blocks.every((b) => b.length > 0 && b.length <= 32));
    }
  }
  assert.equal(o.remove(10000n), false);
});

// ---------- E03: the ring evicts without moving every entry ----------
test("E03: a ring that evicts for a long time (past several compactions) still resumes, snapshots and saves exactly what it holds", async () => {
  const { Hub } = await import("../relay/hub.js");
  const h = new Hub({ ringMax: 5000, ringBytes: 1e9 });
  const ev = (b) => ["transfer", { block: b, index: 0, ts: "2026-03-31T18:00:00Z", from: "0x1", to: "0x2", tokens: 1, tx: "0x3" }];
  for (let i = 0; i < 40000; i += 500) { h.events(Array.from({ length: 500 }, (_, j) => ev(i + j))); h.frames(); }
  assert.equal(h.ringLength, 5000);
  assert.equal(h.ring[0].seq, 35001);
  assert.equal(h.cover.chain, 35000, "covered from the first block held");
  const r = h.greet({ epoch: h.epoch, seq: "39000" });
  assert.equal(JSON.parse(r[0]).t, "resume");
  assert.deepEqual(r.slice(1, -1).flatMap((f) => JSON.parse(f).ev.map((e) => e[0])), Array.from({ length: 1000 }, (_, j) => 39001 + j));
  assert.equal(h.greet({ epoch: h.epoch, seq: "30000" })[0].includes('"t":"snap"'), true, "a seq no longer held: a snapshot");
  assert.equal(JSON.parse(h.state()).events.length, 100);
  const saved = h.save(1000);
  assert.deepEqual([saved.ring.length, saved.ring[0][0], saved.cover.chain], [1000, 39001, 39000]);
  assert.ok(h.buf.length - h.head === 5000 && h.buf.length < 2 * 5000 + 4096, `the array given back (${h.buf.length})`);
});

// ---------- E05: a late exclusion removes its pending rows by key ----------
test("E05: an address named in `exclude` late leaves exactly the pending rows a run with it from the first block has", () => {
  const PUB = A(0xbbb), X = A(0x5eeb), D1 = A(0xd01), D2 = A(0xd02);
  const run = (exclude) => {
    const { L, st } = ledgerR2({ published: [PUB], exclude });
    L.setKinds({ [D1]: { kind: "wallet" }, [D2]: { kind: "wallet" }, [X]: { kind: "wallet" }, [R(1)]: { kind: "wallet" } });
    L.apply({ from: 1, to: 19, ts: TS0R2, transfers: [TT(1, ZERO, DIST, 1000)] });
    L.apply({ from: 20, to: 40, ts: TS0R2 + 480, transfers: [TT(21, DIST, X, 50), TT(22, DIST, R(1), 30), TT(23, X, D1, 10), TT(24, X, D2, 5), TT(25, R(1), D1, 7), TT(26, X, D1, 1, 1)] });
    return { L, st };
  };
  const late = run([]), lists = { exclude: [X], exchange: [], pools: [], vesting: {}, burn: [] };
  // round 5: the log replayed with the new list, swapped
  assert.deepEqual(late.L.setLists(lists), { replay: true });
  const rp = new ReplayR2(late.st, { ...late.L.cfg, ...lists }); rp.step(Infinity); rp.swap(late.L);
  late.L = new LedgerR2(late.st, { ...late.L.cfg, ...lists });
  const early = run([X]);
  const rows = ({ L, st }) => st.db.prepare(`SELECT dest, sender, amount FROM ${L.P}pending ORDER BY dest, sender, amount`).all().map((r) => ({ ...r }));
  assert.deepEqual(rows(late), rows(early));
  assert.deepEqual(rows(late).map((r) => r.sender), [R(1)]);
  assert.deepEqual(late.L.exact(), early.L.exact());
});

// ---------- round 2, item 3: names from outside never reach an inherited property; a symbol has a bounded shape ----------
test("item 3: a venue or chain named like an inherited property (constructor, toString, __proto__) is no venue or chain; a symbol outside its shape is refused", async (t) => {
  quiet(t);
  const { factsOf, SYMBOL } = await import("../relay/worker.js");
  const f = factsOf({ venues: [{ venue: "constructor", symbol: "X" }, { venue: "toString", symbol: "Y" }, { venue: "__proto__", symbol: "Z" }, { venue: "hasOwnProperty", symbol: "W" },
    { venue: "bybit", symbol: "VAR USDT" }, { venue: "bybit", symbol: "<b>VAR</b>" }, { venue: "bybit", symbol: "V".repeat(41) }, { venue: "bybit", symbol: "" }, { venue: "bybit", symbol: "--" },
    { venue: "bybit", symbol: "VARUSDT" }, { venue: "okx", symbol: "VAR-USDT" }, { venue: "gate", symbol: "VAR_USDT" }, { venue: "upbit", symbol: "KRW-VAR" },
    { venue: "hyperliquid", symbol: "@107" }, { venue: "hyperliquid", symbol: "VAR/USDC" }, { venue: "kucoin", symbol: "VAR-USDT" }, { venue: "coinbase", symbol: "VAR-USD" }] }, null);
  assert.deepEqual(f.venues.map((v) => `${v.venue} ${v.symbol}`), ["bybit VARUSDT", "okx VAR-USDT", "gate VAR_USDT", "upbit KRW-VAR", "hyperliquid @107", "hyperliquid VAR/USDC",
    "kucoin VAR-USDT", "coinbase VAR-USD"]);
  assert.ok(SYMBOL instanceof RegExp);
  // a token on a chain named like an inherited property: no reader, nothing thrown
  for (const chainName of ["constructor", "toString", "__proto__"]) {
    const o = object(chain([]), { launch: { chain: chainName, venues: [{ venue: "constructor", symbol: "X" }] } });
    await o.start();
    assert.equal(o.r.token, null, chainName);
    assert.equal(o.r.links.size, 0);
  }
});

// ---------- round 3, defect 2: rule (b) learns a forwarder only for a recipient's tokens ----------
test("round 3, defect 2: a pool, the largest wallet or the distributor paying an exchange's address once is no deposit address; a bare forwarder becomes one when a recipient sends to it", () => {
  const PUB = A(0xbbb), POOL = A(0x9001), W = A(0x7001), R1 = A(0x7002), F = A(0x7003);
  const run = (steps) => {
    const { L, st } = ledgerR2({ published: [PUB], pools: [POOL], flows_from: 5 });
    L.setKinds({ [POOL]: { kind: "pool" }, [PUB]: { kind: "wallet" }, [W]: { kind: "wallet" }, [R1]: { kind: "wallet" }, [F]: { kind: "wallet" }, [DIST]: { kind: "contract" } });
    let b = 5;
    for (const s of steps) { L.apply({ from: b, to: b + 9, ts: TS0R2 + (b + 9) * 12, transfers: s }); b += 10; }
    L.listsExact(L.s.ts);
    const did = Object.fromEntries(L.exact().did.map((r) => [r.key, r.tokens]));
    return { did, share: L.walletsNow.share, dep: (a) => st.db.prepare("SELECT dep FROM lg_addr WHERE a = ?").get(a).dep };
  };
  const p = run([[TT(5, ZERO, DIST, 500), TT(5, ZERO, POOL, 200, 1)], [TT(16, DIST, R1, 100), TT(18, POOL, PUB, 5)], [TT(25, R1, POOL, 60)]]);
  assert.deepEqual([p.did.pool, p.did.exchange], [60, 0], "a pool that paid an exchange's address stays a pool");
  const w = run([[TT(5, ZERO, DIST, 500), TT(5, ZERO, W, 300, 1)], [TT(16, DIST, R1, 100), TT(18, W, PUB, 1)]]);
  assert.equal(w.share, 0.299 + 0.1, "the largest wallet still counts among the wallets (299 and the recipient's 100 of 1,000)");
  const d = run([[TT(5, ZERO, DIST, 500)], [TT(16, DIST, R1, 100), TT(17, DIST, PUB, 50)], [TT(25, R1, DIST, 10)]]);
  assert.deepEqual([d.did.exchange, d.did.elsewhere, d.dep(DIST)], [0, 10, 0], "the distributor paying an exchange's address is no forwarder");
  const f = run([[TT(5, ZERO, DIST, 500), TT(5, ZERO, F, 50, 1)], [TT(16, DIST, R1, 100), TT(18, F, PUB, 5)], [TT(25, R1, F, 40)]]);
  assert.deepEqual([f.did.exchange, f.dep(F)], [40, 1], "a bare forwarder: a recipient's 40 to it is the exchange's, and it is learned then");
});

// ---------- round 3, defect 8: the reference reader keeps every state field, `first` included ----------
test("round 3, defect 8: relay/reader.js takes `first` from a snapshot and from a d frame", async () => {
  const { Hub } = await import("../relay/hub.js");
  const { StreamReader } = await import("../relay/reader.js");
  const hub = new Hub(), r = new StreamReader();
  hub.set("first", { trade: "2026-12-10T12:02:00Z", launch_price: null, launch_price_at: null });
  for (const f of hub.greet({})) r.frame(f);
  assert.deepEqual(r.state.first, { trade: "2026-12-10T12:02:00Z", launch_price: null, launch_price_at: null });
  hub.set("first", { trade: "2026-12-10T12:02:00Z", launch_price: 1.25, launch_price_at: "2026-12-10T12:05:00Z" });
  for (const f of hub.frames()) r.frame(f);
  assert.equal(r.state.first.launch_price, 1.25);
  // the class: the reader takes every field the hub sends
  const { STATE } = await import("../relay/hub.js"), { FIELDS } = await import("../relay/reader.js");
  assert.deepEqual(FIELDS, STATE);
});

// ---------- round 3, defect 6: the day's rows are carried once, after the erase ----------
test("round 3, defect 6: a rebuild whose erase is refused four times carries the day's rows once, not five times", async (t) => {
  quiet(t);
  const { sqlStorage } = await import("./relay-sql.mjs");
  const transfers = [tr(10, 0, ZERO, DIST, 1000)];
  for (let k = 0; k < 40; k++) transfers.push(tr(30 + k, 0, DIST, R(k), 5));
  const st = sqlStorage();
  let refuse = 0;
  const sql = { exec: (q, ...a) => { if (refuse > 0 && /^DELETE FROM lg_meta/.test(q)) { refuse--; throw new Error("storage refused the write"); } return st.sql.exec(q, ...a); } };
  const o = object(chain(transfers), { launch: { token_block: 10, from_block: 25 }, st, sql });
  await o.start();
  await until(o, () => o.r.ledger.cursor === 100);
  const day = new Date().toISOString().slice(0, 10), truly = o.r.ledger.rowsToday(day);
  o.kv.ledger = "rebuild 2026-12-05T12:00Z";
  refuse = 4;
  for (let k = 0; k < 4; k++) { await o.step(); assert.ok(o.r.lgc.rebuild, `tick ${k + 1}: still pending`); }
  assert.equal(o.r.lgc.rows_carry ? o.r.lgc.rows_carry.written : 0, 0, "nothing carried while the erase is refused");
  await o.step();
  assert.equal(o.r.lgc.rebuild, null, "started");
  assert.equal(o.r.lgc.rows_carry.written, truly, "the day's rows, once");
});

// ======== round 4 ========
// ---------- 3: an alert whose message did not go is not told ----------
test("round 4, 3 (round 6's rule): three alerts due in a tick out of time, the watch slow: the one handed to the watch is told (it delivers it), the two never handed over are not, and each is sent on a later tick; each delivered once", async (t) => {
  quiet(t);
  const o = object(chain([]), {});
  await o.r.ready;
  let slow = true;
  const delivered = [];
  o.r.env.WATCH = { send: (x) => (slow ? new Promise((ok) => setTimeout(() => { delivered.push(x); ok(true); }, 800)) : (delivered.push(x), Promise.resolve(true))) };
  const now = Date.now();
  for (const k of ["venue:bybit", "venue:okx", "venue:gate"]) o.r.alerts.open[k] = { since: now - 400e3, told: false };
  o.r.tickEnd = Date.now() - 1;                                        // the tick out of time: each send gets its 500 ms
  for (const k of ["venue:bybit", "venue:okx", "venue:gate"]) await o.r.trouble(k, true, now, 300e3, () => `${k} down`, () => `${k} back`);
  o.r.tickEnd = undefined;
  assert.deepEqual(Object.values(o.r.alerts.open).map((x) => x.told), [true, false, false], "told only what was handed to the watch");
  assert.equal(o.r.alerts.win.n, 1, "the hour's count counts the one handed over");
  await new Promise((ok) => setTimeout(ok, 400));                      // the slow watch delivers it
  slow = false;
  for (const k of ["venue:bybit", "venue:okx", "venue:gate"]) await o.r.trouble(k, true, now + 5e3, 300e3, () => `${k} down`, () => `${k} back`);
  assert.deepEqual(delivered, ["venue:bybit down", "venue:okx down", "venue:gate down"]);
  assert.deepEqual(Object.values(o.r.alerts.open).map((x) => x.told), [true, true, true]);
});

// ---------- round 4, 1: a docs check cut short is neither "not VAR" nor forgotten ----------
async function docsRig(t, { docs, rpc }) {
  const { Relay } = await import("../relay/worker.js");
  const { CHAINS } = await import("../relay/chain.js");
  const real = globalThis.fetch, alive = setInterval(() => {}, 1000);       // (AbortSignal.timeout's timer holds no event loop)
  t.after(() => { globalThis.fetch = real; clearInterval(alive); });
  const TOK = A(0x7a4), abi = (s) => "0x" + (32).toString(16).padStart(64, "0") + s.length.toString(16).padStart(64, "0") + Buffer.from(s).toString("hex").padEnd(64, "0");
  const answer = (chain, body, has) => [].concat(body).map(({ id, method, params }) => {
    const mine = has && String((params[0] && params[0].to) || params[0]).toLowerCase() === TOK;
    if (method === "eth_getCode") return { id, result: mine ? "0x6080" : "0x" };
    if (method === "eth_call") return { id, result: !mine ? "0x" : params[0].data === "0x313ce567" ? "0x" + (18).toString(16).padStart(64, "0") : abi("VAR") };
    return { id, error: { code: -32601, message: "no" } };
  });
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("docs.example")) return new Response(docs(TOK));
    const m = u.match(/https:\/\/(\w+)\.rpc\.example(\/b)?/);
    if (m) return rpc(m[1], m[2] ? "b" : "a", init, () => new Response(JSON.stringify(answer(m[1], JSON.parse(init.body), m[1] === docs.chain))));
    throw new Error(`unexpected ${u}`);
  };
  const store = new Map();
  const ctx = { storage: { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, JSON.parse(JSON.stringify(v))); }, getAlarm: async () => 1, setAlarm: async () => {}, deleteAlarm: async () => {} },
    blockConcurrencyWhile: (fn) => fn(), acceptWebSocket() {}, getWebSockets: () => [] };
  const r = new Relay(ctx, { TREASURY: "off", DOCS_URL: "https://docs.example/llms-full.txt", LAUNCH: JSON.stringify({ at: new Date(Date.now() + 3600e3).toISOString() }),
    CHAIN_RPC: JSON.stringify(Object.fromEntries(Object.keys(CHAINS).map((k) => [k, [`https://${k}.rpc.example`, `https://${k}.rpc.example/b`]]))) });
  await r.ready;
  return { r, TOK };
}
const hang = (init) => new Promise((_, no) => init.signal && init.signal.addEventListener("abort", () => no(init.signal.reason)));
const late = (ms, init, make) => new Promise((ok, no) => { const x = setTimeout(() => ok(make()), ms); init.signal && init.signal.addEventListener("abort", () => { clearTimeout(x); no(init.signal.reason); }); });

test("round 4, 1: the token's chain's first endpoint hanging: the second answers within the same bound and the token is found that round", async (t) => {
  quiet(t);
  const docs = (tok) => `# $VAR\n\nThe token: [${tok}](https://basescan.org/token/${tok})\n\n# Next\n`; docs.chain = "base";
  const { r, TOK } = await docsRig(t, { docs, rpc: (chain, ep, init, ok) => (chain === "base" && ep === "a" ? hang(init) : ok()) });
  await r.tick(Date.now());
  assert.equal(r.found && r.found.token, TOK);
});

test("round 4, 1: six chains at 320 ms each with no explorer link: the bound cuts the check; nothing recorded as not VAR; the next round finishes it", async (t) => {
  quiet(t);
  const docs = (tok) => `# $VAR\n\nContract address: ${tok}\n\n# Next\n`; docs.chain = "hyperevm";
  const { r, TOK } = await docsRig(t, { docs, rpc: (chain, ep, init, ok) => late(320, init, ok) });
  const t0 = Date.now();
  await r.tick(t0);
  assert.equal(r.found, null);
  assert.ok(!r.seen.some((s) => s.address === TOK), "not recorded as not a VAR ERC-20");
  assert.ok(r.checked[TOK] && r.checked[TOK].done && r.checked[TOK].done.length > 0, "the chains it finished kept");
  r.next = {}; r.docsMeta.read_at = 0;
  await r.tick(t0 + 61e3);
  assert.equal(r.found && r.found.token, TOK, "found a minute later, not an hour");
});

// ---------- round 4, 6: the hourly code check resumes where its bound cut it ----------
test("round 4, 6: 400 candidates in batches slower than the check's bound: what was read is kept, the check resumes next tick and finishes", async (t) => {
  quiet(t);
  const W = (i) => A(0x50000 + i), N = 450, transfers = [tr(10, 0, ZERO, DIST, 1e6)];
  for (let k = 1; k <= N; k++) transfers.push(tr(10 + k, 0, DIST, W(k), 1 + (k % 7)));
  let slow = false, deployed = false, batches = 0;
  const w = chain(transfers, { head: 10 + N + 5, lie: (i, m, p, res) => (m === "eth_getCode" && deployed && [W(6), W(13), W(20)].includes(String(p[0]).toLowerCase()) ? "0x6080" : undefined) });
  const fetch0 = w.fetchImpl;
  const alive = setInterval(() => {}, 1000); t.after(() => clearInterval(alive));
  w.fetchImpl = async (u, init) => (slow && init.body.includes("eth_getCode") ? (batches++, late(700, init, () => fetch0(u, init))) : fetch0(u, init));
  const o = object(w, { launch: { token_block: 10, from_block: 10, supply: 1e6 }, env: { CODE_WAIT_MS: "1500" } });
  await o.start();
  await until(o, () => o.r.ledger.cursor === 10 + N + 5, 60);
  slow = true; deployed = true;
  const t0 = Date.now();
  for (let k = 0; k < 4 && o.r.ledger.rows("SELECT kind FROM lg_addr WHERE a = ?", W(20))[0].kind !== "contract"; k++) {
    o.r.tickEnd = Date.now() + 1500;
    await o.r.recheckWallets(t0 + k * 5000);
    o.r.tickEnd = undefined;
  }
  assert.deepEqual([W(6), W(13), W(20)].map((a) => o.r.ledger.rows("SELECT kind FROM lg_addr WHERE a = ?", a)[0].kind), ["contract", "contract", "contract"]);
  assert.ok(batches <= 6, `each candidate read once (${batches} batches for 400)`);
});

// ---------- round 4, 5: the rehearsal secret in three more orders ----------
test("round 4, 5: requests during the Worker's KV read wait for it; the old secret through an isolate's copy after a rotation is refused by the object; an object asleep between alarms still sleeps on an unreadable secret", async (t) => {
  quiet(t);
  const { default: worker, Relay, forgetSecret } = await import("../relay/worker.js");
  const S1 = "Zq3v9-wE_7kR2mP8xL4nT6yB", S2 = "Nw4x8-qR_2tY7uI1oP3aS5dF";
  const kv = { rehearsal: S1, rehearsal_launch: "{}" }, store = new Map(), flags = { broken: false };
  const ctx = { id: { name: "rehearsal" }, storage: { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, JSON.parse(JSON.stringify(v))); }, getAlarm: async () => 1, setAlarm: async () => {}, deleteAlarm: async () => {} },
    blockConcurrencyWhile: (fn) => fn(), acceptWebSocket() {}, getWebSockets: () => [] };
  const objEnv = { TREASURY: "off", OPS: { get: async (k) => { if (flags.broken) throw new Error("KV unavailable"); return k in kv ? kv[k] : null; } } };
  let obj = new Relay(ctx, objEnv); await obj.ready;
  const wenv = { OPS: { get: async (k) => { await new Promise((r) => setTimeout(r, 40)); return k in kv ? kv[k] : null; } }, RELAY: { idFromName: (n) => n, get: () => ({ fetch: (req) => obj.fetch(req) }) } };
  forgetSecret();
  const Cookie = cookieOf(await signIn(wenv, S1));
  forgetSecret();
  const get = () => worker.fetch(new Request(privateState, { headers: { Cookie } }), wenv, { waitUntil() {} });
  assert.deepEqual((await Promise.all([get(), get(), get()])).map((r) => r.status), [200, 200, 200], "(a) during the read: all answered");
  // (b) rotated: the object reads its keys (closing the sockets opened with S1); the Worker's copy still says S1 for a
  // minute, and a new request with S1 reaches the object
  await obj.readOperator(Date.now());
  kv.rehearsal = S2;
  await obj.readOperator(Date.now());
  assert.equal((await get()).status, 404, "(b) the old secret refused by the object");
  // (c) asleep between alarms: a new instance each wake, on what was saved
  forgetSecret();
  kv.rehearsal = S2;
  const t0 = Date.now();
  await obj.readOperator(t0); await obj.save(t0);
  flags.broken = true;
  for (let m = 1; m <= 3 && !obj.dormant; m++) { obj = new Relay(ctx, objEnv); await obj.ready; obj.next = {}; await obj.readOperator(t0 + m * 30e3); await obj.save(t0 + m * 30e3); }
  assert.equal(obj.dormant, true, "(c) a minute and more unread across wakes: asleep");
  forgetSecret();
});
