// Which generation of the ledger's derived tables is in force, which is being built and which is garbage (round 6, the
// third review's defect 1 and its class). The rule (relay/ledger.js genRecord()): one record, written only in the
// transaction that makes it true, names the generation in force and the one being built with the facts it is for (its
// cursor in its own state); a table set it does not name is garbage, never opened or resumed, dropped a table a tick.
// First the review's four ways it broke (scratchpad review5c/hB.mjs: a stop, an eviction, a deploy, a give-up, a second
// change), each through the relay object; then a walk of random sequences of those events against a model: after every
// step what readers get (the hub's `lg`, `lgl`, `lgs`, the wallet lookup) is one complete generation, exactly a ledger
// derived from the same log with facts that were in force at some time, never a mix. Offline: the audit kit's chain.
import test from "node:test";
import assert from "node:assert/strict";
import * as M from "../relay/ledger.js";
import { sqlStorage } from "./relay-sql.mjs";
import { chain, object, tr, A, DIST, ZERO } from "./relay-audit-kit.mjs";
import EXCHANGES from "../pipeline/config/exchange_addresses.json" with { type: "json" };

const R = Array.from({ length: 12 }, (_, i) => A(0x7001 + i)), X = A(0xe8c), Y = A(0xe8d), SW = A(0x5ee), PUBX = A(0xabc124);
function transfers() {
  const out = [tr(10, 0, ZERO, DIST, 100000)];
  let b = 30;
  for (let i = 0; i < 12; i++) out.push(tr(b++, 0, DIST, R[i], 100 + i * 10));
  for (let i = 0; i < 12; i++) { out.push(tr(b, 0, R[i], X, 20 + i)); out.push(tr(b++, 1, R[i], R[(i + 1) % 12], 5)); }
  for (let i = 0; i < 12; i++) out.push(tr(b++, 0, R[i], Y, 7));
  out.push(tr(b++, 0, DIST, SW, 300), tr(b++, 0, SW, R[3], 40));
  // (round 7: an address a deploy publishes receives recipients' tokens, so a new bundle changes the figures)
  for (let i = 0; i < 4; i++) out.push(tr(b++, 0, R[i], PUBX, 11 + i));
  return out;
}
const LAUNCH = { token_block: 10, from_block: 25 };
const jsonable = (x) => JSON.parse(JSON.stringify(x, (k, v) => (typeof v === "bigint" ? `${v}n` : v)));
const hubView = (o) => { const { status, note, ...lg } = o.r.hub.lg || {}; return jsonable({ lg: o.r.hub.lg ? lg : null, lgl: o.r.hub.lgl || null, lgs: o.r.hub.lgs || null }); };
const diff = (want, got, max = 4) => {
  const out = [];
  const walk = (a, c, p) => {
    if (out.length >= max) return;
    if (c === null || c === undefined || a === null || a === undefined || typeof c !== "object" || typeof a !== "object") {
      if (JSON.stringify(a ?? null) !== JSON.stringify(c ?? null)) out.push(`${p}: sent ${JSON.stringify(c ?? null).slice(0, 60)}, expected ${JSON.stringify(a ?? null).slice(0, 60)}`);
      return;
    }
    for (const k of new Set([...Object.keys(c), ...Object.keys(a)])) walk(a[k], c[k], `${p}.${k}`);
  };
  walk(want, got, "");
  return out;
};
let pace = { max: 5, chunks: 1 };
const step0 = M.Replay.prototype.step;
/** Replays paced to a few transfers a tick (a large log under the real time bound), so each spans many ticks. */
function paced(t) { M.Replay.prototype.step = function (deadline) { return step0.call(this, deadline, pace.max, pace.chunks); }; t.after(() => { M.Replay.prototype.step = step0; }); }

/** A relay driven tick by tick on its own clock (5 s a tick), its state saved as tickSteps() saves it (every SAVE_MS). */
function driver(o, t0 = 1_800_000_000_000) {
  const d = { o, now: t0 };
  d.tick = async (k = 1) => {
    for (let i = 0; i < k; i++) {
      d.now += 5000;                                                // (the reader's own clock stands still: the kit's rule)
      await d.o.step(d.now);
      if (d.now - d.o.r.lastSave >= d.o.r.cfg.SAVE_MS) await d.o.r.save(d.now);
    }
  };
  d.until = async (cond, max = 400) => { await d.tick(); for (let i = 0; i < max && !cond(d.o.r); i++) await d.tick(); if (!cond(d.o.r)) throw new Error("never reached"); };
  d.settle = async (cond) => { for (let k = 0; k < 6; k++) { await d.until(cond); await d.tick(10); if (cond(d.o.r)) return; } throw new Error("never settled"); };
  d.evict = async () => { d.o = d.o.again(); await d.o.start(); };
  return d;
}
const caught = (head) => (r) => r.ledger && r.ledger.cursor === head && r.ledger.s.cursor === head && !r.replay && r.hub.lg && r.hub.lg.status === "live";
async function truth(launch, list = transfers(), head = 100) {
  const o = object(chain(list, { head }), { launch: { ...LAUNCH, ...launch } }); await o.start();
  const d = driver(o); await d.until(caught(head));
  return hubView(d.o);
}
const hasTable = (st, t) => st.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", t).toArray().length > 0;
const auditBad = (r) => { try { return r.ledger.audit().bad; } catch (e) { return [String(e)]; } };

test("review 3, defect 1: a fact given, taken back (given up) and given again across an eviction: the settled figures are the facts' own", { timeout: 120000 }, async (t) => {
  t.mock.method(console, "log", () => {}); paced(t); pace = { max: 5, chunks: 1 };
  const d = driver(object(chain(transfers()), { launch: { ...LAUNCH } })); await d.o.start(); await d.until(caught(100));
  await d.o.r.save(d.now);
  d.o.setFacts({ exchange: [X] }); await d.tick(3);
  await d.o.r.save(d.now);
  d.o.setFacts({ exchange: [] }); await d.tick(1);
  await d.evict(); await d.tick(2);
  d.o.setFacts({ exchange: [X] }); await d.tick(1);
  await d.settle(caught(100));
  assert.deepEqual(diff(await truth({ exchange: [X] }), hubView(d.o)), []);
  assert.deepEqual(auditBad(d.o.r), []);
});

test("review 3, defect 1: a deploy that changes the published addresses 0 to 4 ticks after a swap, then an eviction: the settled figures are the facts' own", { timeout: 300000 }, async (t) => {
  t.mock.method(console, "log", () => {}); paced(t); pace = { max: 12, chunks: 1 };
  for (const after of [0, 1, 2, 3, 4]) {
    const d = driver(object(chain(transfers()), { launch: { ...LAUNCH } })); await d.o.start(); await d.until(caught(100));
    await d.o.r.save(d.now);
    d.o.setFacts({ exchange: [X] }); await d.tick(3);
    await d.o.r.save(d.now);
    await d.until((r) => !r.replay);
    for (let i = 0; i < after; i++) { d.now += 5000; await d.o.step(d.now); }
    EXCHANGES.exchanges.__review = { addresses: [{ chain: "arbitrum", address: A(0xabc123), source: "https://example.org/x" }] };
    try {
      await d.evict(); await d.tick(1);
      await d.settle(caught(100));
      assert.deepEqual(diff(await truth({ exchange: [X] }), hubView(d.o)), [], `${after} ticks after the swap`);
      assert.deepEqual(auditBad(d.o.r), [], `${after} ticks after the swap`);
    } finally { delete EXCHANGES.exchanges.__review; }
  }
});

test("review 3, defect 1: a second change mid-replay, the day's budget spent, an eviction while stopped, the stop lifted: the settled figures are the facts' own; also one change soon after an earlier swap, and the budget spent before the change", { timeout: 300000 }, async (t) => {
  t.mock.method(console, "log", () => {}); paced(t); pace = { max: 5, chunks: 1 };
  for (const kind of ["second change", "soon after a swap", "one change", "spent before"]) {
    const d = driver(object(chain(transfers()), { launch: { ...LAUNCH } })); await d.o.start(); await d.until(caught(100));
    let final = { exchange: [X] };
    if (kind === "spent before") { d.o.kv.ledger_rows_day = "1"; await d.until((r) => r.lgc.status === "stopped"); }
    if (kind === "second change") { d.o.setFacts({ exchange: [X] }); await d.tick(2); final = { exchange: [X, Y] }; }
    if (kind === "soon after a swap") { d.o.setFacts({ exchange: [Y] }); await d.until((r) => !r.replay && r.ledger.s.cursor === 100); await d.tick(2); final = { exchange: [Y, X] }; }
    d.o.setFacts(final); await d.tick(2);
    d.o.kv.ledger_rows_day = "1";
    // (round 7: the replay is neither refused nor cut; the ledger stops once it has swapped: evicted while stopped)
    await d.until((r) => r.lgc.status === "stopped" && !r.replay);
    assert.equal(d.o.r.ledger.s.facts, M.factsDigest(d.o.r.ledgerCfg(d.o.facts(), d.o.r.token.key, 18)), `${kind}: stopped on the new facts' figures`);
    await d.evict(); await d.tick(2);
    assert.equal(d.o.r.lgc.status, "stopped", `${kind}: still stopped after the eviction`);
    d.o.kv.ledger_rows_day = "400000000";
    await d.tick(1);
    await d.settle(caught(100));
    assert.deepEqual(diff(await truth(final), hubView(d.o)), [], kind);
    assert.deepEqual(auditBad(d.o.r), [], kind);
  }
});

// ---------- the class: random sequences against a model ----------
const FACTSETS = [{ exchange: [], exclude: [] }, { exchange: [X], exclude: [] }, { exchange: [X, Y], exclude: [] }, { exchange: [Y], exclude: [SW] }, { exchange: [], exclude: [SW] }];
const ADDRS = [...R, X, Y, SW, DIST];
function rng(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }

/** A ledger derived from the relay's own log up to `block` with the facts `cfg` from the log's first block: a complete
 *  generation for those facts (the reference). */
function reference(o, cfg, block, ts) {
  const st2 = sqlStorage(), src = o.st.sql, log = o.r.ledger.log;
  M.genRecord(st2.sql);
  const rows = src.exec("SELECT block, idx, frm, too, amount, ts, tx FROM lg_log WHERE block <= ? ORDER BY block, idx", block).toArray();
  for (const r of rows) st2.sql.exec("INSERT INTO lg_log (block, idx, frm, too, amount, ts, tx) VALUES (?,?,?,?,?,?,?)", r.block, r.idx, r.frm, r.too, r.amount, r.ts, r.tx);
  for (const r of src.exec("SELECT a, kind, owner, until FROM lg_kind").toArray()) st2.sql.exec("INSERT INTO lg_kind (a, kind, owner, until) VALUES (?,?,?,?)", r.a, r.kind, r.owner, r.until);
  st2.sql.exec("INSERT INTO lg_logmeta (k, v) VALUES ('log', ?)", JSON.stringify({ first: log.first, first_ts: log.first_ts ?? null, cursor: block, ts, hash: null, n: rows.length }));
  const L = new M.Ledger(st2, { ...cfg });
  L.catchUp(Infinity);
  return L;
}

/** One sequence: `n` events drawn from `seed`, each followed by the checks. Returns the first failure or null. */
async function walk(seed, n, cover) {
  const r = rng(seed), list = transfers();
  const w = chain(list, { head: 100 });
  const d = driver(object(w, { launch: { ...LAUNCH }, env: { LIST_MS: "1" } }));
  await d.o.start();
  await d.until(caught(100));
  const history = new Map();                                        // facts digest -> the ledger configuration then
  const note = () => { const o = d.o, f = o.facts(), cfg = o.r.ledgerCfg(f, o.r.token.key, o.r.token.decimals); history.set(M.factsDigest(cfg), cfg); };
  note();
  let deployed = false, head = 100, nextB = 101;
  const events = [];
  const check = (what) => {
    const o = d.o, r = o.r, L = r.ledger, g = M.genRecord(o.st.sql);
    if (!L) return `${what}: no ledger open`;
    // what readers are told against what is so (round 7): "live" only on the facts in force, complete; "replaying" only
    // with something to derive
    const st = r.hub.lg && r.hub.lg.status, inForce = M.factsDigest(r.ledgerCfg(o.facts(), r.token.key, r.token.decimals));
    if (st === "live" && !(L.s.facts === inForce && !r.replay && L.s.cursor === L.cursor)) return `${what}: "live" on facts not in force or not complete`;
    if (st === "replaying" && !(r.replay || L.stale || L.s.cursor !== L.cursor)) return `${what}: "replaying" with nothing to do`;
    if (L.P !== g.live) return `${what}: the open ledger reads ${L.P}, the record's live generation is ${g.live}`;
    if (r.replay && !(g.build && g.build.P === r.replay.P && g.build.facts === r.replay.facts)) return `${what}: a replay the record does not name`;
    if (!r.hub.lg) return null;
    const cfg = history.get(L.s.facts);
    if (!cfg) return `${what}: the live generation's facts were never in force`;
    const now = o.facts(), ref = reference(o, { ...cfg, supply: now.supply, names: now.names, token_block: now.token_block, holders: cfg.holders }, L.s.cursor, L.s.ts);
    const t0 = ref.s.ts;
    const lgl = ref.lists(t0), want = jsonable({ lg: ref.wire(t0), lgl, lgs: ref.seriesWire(t0) });     // (ranked first, as the relay does)
    const dd = diff(want, hubView(o), 3);
    if (dd.length) return `${what}: readers' figures are not a complete generation of facts once in force (block ${L.s.cursor}): ${dd.join("; ")}`;
    for (const a of ADDRS) {
      const x = JSON.stringify(L.walletRow(a)), y = JSON.stringify(ref.walletRow(a));
      if (x !== y) return `${what}: the wallet lookup for ${a.slice(-4)}: ${x.slice(0, 80)} against ${y.slice(0, 80)}`;
    }
    return null;
  };
  for (let i = 0; i < n; i++) {
    const x = r();
    let what;
    if (x < 0.30) { const f = FACTSETS[Math.floor(r() * FACTSETS.length)]; d.o.setFacts(f); what = `facts ${JSON.stringify(f).replace(/0x0+/g, "")}`; }
    else if (x < 0.42) {
      what = "evicted"; await d.evict();
      // (sometimes the chain polled before the facts are read: the ledger itself must refuse to apply under facts it was
      // not built for, whatever order its caller keeps)
      if (r() < 0.5) { what = "evicted, the chain polled before the facts"; await d.o.r.pollChain(); }
    }
    else if (x < 0.48) { what = "saved, evicted"; await d.o.r.save(d.now); await d.evict(); }
    else if (x < 0.56) { what = "the day's budget spent"; d.o.kv.ledger_rows_day = "1"; }
    else if (x < 0.64) { what = "the budget raised"; d.o.kv.ledger_rows_day = "400000000"; }
    else if (x < 0.69) {
      what = deployed ? "a deploy (published addresses back)" : "a deploy (an address published)";
      if (deployed) delete EXCHANGES.exchanges.__walk; else EXCHANGES.exchanges.__walk = { addresses: [{ chain: "arbitrum", address: PUBX, source: "https://example.org/x" }] };
      deployed = !deployed; await d.evict();
      // (and sometimes a transfer to the address the bundle changed on, polled before the facts are read)
      if (r() < 0.6) {
        list.push(tr(nextB++, 0, R[Math.floor(r() * 12)], PUBX, 3 + Math.floor(r() * 5))); w.head = head = nextB; nextB = head + 1;
        what += ", a transfer to it polled before the facts"; await d.o.r.pollChain();
      }
    }
    else if (x < 0.75) { what = "the chain down"; w.down = new Set([0, 1, 2]); }
    else if (x < 0.81) { what = "the chain back"; w.down = new Set(); }
    else if (x < 0.86) {
      const k = 1 + Math.floor(r() * 3); what = `${k} new blocks`;
      for (let j = 0; j < k; j++) list.push(tr(nextB++, 0, R[Math.floor(r() * 12)], [X, Y, R[0]][Math.floor(r() * 3)], 1 + Math.floor(r() * 9)));
      w.head = head = nextB; nextB = head + 1;
    }
    else if (x < 0.90) {
      // a garbage pass at any moment (after an eviction, before the facts are read; mid-replay): it must never touch a
      // table the record names (round 7: the walk could not see this guard removed)
      what = "a garbage pass";
      const g = M.genRecord(d.o.st.sql), named = g.build ? M.GEN_TABLES(g.build.P).filter((x) => hasTable(d.o.st, x)) : [];
      M.dropGarbage(d.o.ctx.storage);
      const lost = named.filter((x) => !hasTable(d.o.st, x));
      if (lost.length) return `seed ${seed} after ${events.join(", ")}, ${what}: dropped ${lost.join(", ")} of the build the record names`;
    }
    else if (x < 0.94 && M.genRecord(d.o.st.sql).build) {
      // damage the record cannot see (a table of the build lost, or its state naming other facts), then an eviction:
      // the build must be begun again, never resumed over it
      const g = M.genRecord(d.o.st.sql), P = g.build.P;
      if (r() < 0.5) { const ts = M.GEN_TABLES(P).filter((x) => x !== P + "meta" && hasTable(d.o.st, x)); if (ts.length) d.o.st.sql.exec(`DROP TABLE ${ts[Math.floor(r() * ts.length)]}`); what = "a table of the build lost, evicted"; }
      else { const m = hasTable(d.o.st, P + "meta") && d.o.st.sql.exec(`SELECT v FROM ${P}meta WHERE k = 'state'`).toArray()[0]; if (m) d.o.st.sql.exec(`UPDATE ${P}meta SET v = ? WHERE k = 'state'`, m.v.replace(/"facts":"/, '"facts":"x')); what = "the build's state naming other facts, evicted"; }
      await d.evict(); cover.damage++;
    }
    else if (x < 0.97 && d.o.r.replay) { what = r() < 0.5 ? "the day's budget spent during a replay" : "the chain down during a replay"; if (what.includes("budget")) { d.o.kv.ledger_rows_day = "1"; cover.spentDuring++; } else { w.down = new Set([0, 1, 2]); cover.downDuring++; } }
    else { const k = 1 + Math.floor(r() * 3); what = `${k} ticks`; await d.tick(k); }
    if (what.startsWith("facts") && d.o.r.lgc.status === "stopped") cover.spentBefore++;
    if (what.startsWith("a deploy")) cover.deploy++;
    if (d.o.r.lgc.status === "stopped" && !d.o.r.replay && d.o.r.ledger && d.o.r.ledger.s.facts === M.factsDigest(d.o.r.ledgerCfg(d.o.facts(), d.o.r.token.key, 18)) && /budget/.test(d.o.r.lgc.reason || "")) cover.spentAfter++;
    note(); events.push(what);
    let bad = check(what);
    if (bad) return `seed ${seed} after ${events.join(", ")}: ${bad}`;
    await d.tick(1); note();
    bad = check(`${what}, a tick on`);
    if (bad) return `seed ${seed} after ${events.join(", ")}: ${bad}`;
  }
  // settle: the budget raised, the chain back, then every check, the facts now in force live, garbage gone
  d.o.kv.ledger_rows_day = "400000000"; w.down = new Set();
  try { await d.settle(caught(head)); } catch (e) {
    const r = d.o.r;
    return `seed ${seed} after ${events.join(", ")}: never settled (${r.lgc.status}, replay ${!!r.replay}, log ${r.ledger && r.ledger.cursor}, figures ${r.ledger && r.ledger.s.cursor}, head ${head}, hub ${r.hub.lg && r.hub.lg.status}, wait ${JSON.stringify(r.replayWait)}, err ${r.ledgerErr})`;
  }
  await d.tick(12);
  const o = d.o, now = o.r.ledgerCfg(o.facts(), o.r.token.key, o.r.token.decimals);
  if (o.r.ledger.s.facts !== M.factsDigest(now)) return `seed ${seed} after ${events.join(", ")}: settled on facts not in force now`;
  const g = M.genRecord(o.st.sql), other = g.live === "lg_" ? "lgr_" : "lg_";
  const names = ["meta", "addr", "pending", "vmin", "burn", "hist", "series", "xfer"].map((x) => other + x);
  const left = o.st.sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${names.map(() => "?").join(",")})`, ...names).toArray();
  if (g.build || left.length) return `seed ${seed}: settled with ${g.build ? "a build named" : ""} ${left.length} garbage tables left`;
  const bad = auditBad(o.r);
  if (bad.length) return `seed ${seed}: the hourly check fails: ${bad[0]}`;
  const last = check("settled");
  if (deployed) delete EXCHANGES.exchanges.__walk;
  return last;
}

test("generations, the class: 60 random sequences of 24 events (facts given, changed and taken back, evictions with and without a save, the day's budget spent before, during and after a replay and raised, deploys with a new bundle, the chain down during a replay and back, new blocks, garbage passes at any moment, damage to the build), checked after every step against the model", { timeout: 900000 }, async (t) => {
  t.mock.method(console, "log", () => {}); paced(t); pace = { max: 4, chunks: 1 };
  const bad = [], cover = { deploy: 0, spentBefore: 0, spentDuring: 0, spentAfter: 0, downDuring: 0, damage: 0 };
  try { for (let seed = 1; seed <= 60; seed++) { const b = await walk(seed, 24, cover); if (b) bad.push(b); } } finally { delete EXCHANGES.exchanges.__walk; }
  assert.deepEqual(bad.slice(0, 3), []);
  for (const [k, v] of Object.entries(cover)) assert.ok(v > 0, `the walk covered ${k} (${JSON.stringify(cover)})`);
  process.stdout.write(`# generations walk: ${JSON.stringify(cover)}\n`);
});
