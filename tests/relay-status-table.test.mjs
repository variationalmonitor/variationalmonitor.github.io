// What `lg.status` says (round 8, the review's third pass, scratchpad review5c/p3/hBehind.mjs): from what is so, never
// "live" unless the figures are the facts in force read to the chain reader's last good block. Two defects (a failed
// poll while behind read "live"; the operator's switch off with the chain down was not "off"), then one table: every
// status the ledger can hold against every event of a tick, the status after each the one the state warrants.
import test from "node:test";
import assert from "node:assert/strict";
import * as M from "../relay/ledger.js";
import { sqlStorage } from "./relay-sql.mjs";
import { chain, object, tr, A, DIST, ZERO } from "./relay-audit-kit.mjs";

const R = Array.from({ length: 10 }, (_, i) => A(0x7001 + i)), X = A(0xe8c);
function genesis() { const out = [tr(10, 0, ZERO, DIST, 100000)]; let b = 30; for (let i = 0; i < 10; i++) out.push(tr(b++, 0, DIST, R[i], 100 + i * 10)); return out; }

/** The status the state warrants, from what is so: off, unopened, stopped; then "replaying" while the figures are not
 *  the facts in force or not at the log's cursor; "behind" while the log is short of the reader's last good block (or
 *  the reader has failed past the alert's threshold); else "live". */
function warranted(o) {
  const r = o.r, L = r.ledger, t = r.token;
  if (r.lgSwitch === "off") return "off";
  if (!L) return "unopened";
  if (r.lgc.status === "stopped") return "stopped";
  const inForce = M.factsDigest(r.ledgerCfg(o.facts(), t.key, t.decimals));
  if (r.replay || L.s.facts !== inForce || L.s.cursor !== L.cursor) return "replaying";
  const target = t.reader.next === null || t.reader.next === undefined ? null : t.reader.next - 1;
  const lag = target === null ? 0 : L.cursor === null ? Infinity : target - L.cursor;
  if (!(lag <= 0 || (t.slot > 0 && lag * t.slot <= r.cfg.LEDGER_LAG_S))) return "behind";
  if ((t.fails || 0) >= r.cfg.ALERT_CHAIN_FAILS) return "behind";
  return "live";
}
const told = (o) => (o.r.ledger && o.r.hub.lg ? o.r.hub.lg.status : o.r.status(Date.now()).ledger.status);

async function rig(t, { cap = null, sql = null, st = undefined } = {}) {
  t.mock.method(console, "log", () => {});
  const w = chain(genesis(), { head: 60 });
  const o = object(w, { launch: { token_block: 10, from_block: 25, supply: 200000 }, env: { LIST_MS: "1", ...(cap ? { LEDGER_CAP: String(cap) } : {}) }, ...(sql ? { sql, st } : {}) });
  await o.start();
  const d = { o, w, now: Date.now() };
  d.tick = async (k = 1) => { for (let i = 0; i < k; i++) { d.now += 5000; await o.step(d.now); } };
  return d;
}
const atHead = async (d) => { for (let i = 0; i < 80 && !(d.o.r.ledger && d.o.r.ledger.s.cursor === d.w.head && told(d.o) === "live"); i++) await d.tick(); assert.equal(told(d.o), "live"); };

test("round 8: one chain poll failing while the ledger is behind the reader (a burst caught up a transfer a tick, or a rebuild half way) keeps \"behind\"", { timeout: 120000 }, async (t) => {
  for (const kind of ["burst", "rebuild"]) {
    const d = await rig(t, { cap: 1 });
    await atHead(d);
    if (kind === "burst") { for (let b = 61; b <= 90; b++) d.w.transfers.push(tr(b, 0, R[b % 10], R[(b + 1) % 10], 1)); d.w.head = 90; }
    else d.o.kv.ledger = "rebuild 1";
    await d.tick(5);
    assert.equal(told(d.o), "behind", `${kind}: catching up`);
    let said = 0;
    for (let i = 0; i < 18; i++) {
      d.w.down = i % 3 === 0 ? new Set([0, 1, 2]) : new Set();
      await d.tick();
      if (told(d.o) === "live" && warranted(d.o) !== "live") said++;
    }
    assert.equal(said, 0, `${kind}: "live" while behind`);
  }
});

test("round 8: the operator's switch off while the chain cannot be read reads \"off\"", { timeout: 120000 }, async (t) => {
  const d = await rig(t);
  await atHead(d);
  d.w.down = new Set([0, 1, 2]);
  d.o.kv.ledger = "off";
  await d.tick(2);
  assert.equal(told(d.o), "off");
  d.o.kv.ledger = "on 2";
  d.w.down = new Set();
  await d.tick(3);
  assert.equal(told(d.o), "live");
});

// ---------- the table ----------
const STATES = {
  async live(t) { const d = await rig(t); await atHead(d); return d; },
  async behind(t) { const d = await rig(t, { cap: 1 }); await atHead(d); for (let b = 61; b <= 90; b++) d.w.transfers.push(tr(b, 0, R[b % 10], R[(b + 1) % 10], 1)); d.w.head = 90; await d.tick(4); return d; },
  async replaying(t) {
    const d = await rig(t); await atHead(d);
    const cu0 = M.Ledger.prototype.catchUp;
    M.Ledger.prototype.catchUp = function (deadline, max, chunks) { return cu0.call(this, deadline, 2, 1); };
    t.after(() => { M.Ledger.prototype.catchUp = cu0; });
    d.o.setFacts({ exchange: [X] }); await d.tick(1); return d;
  },
  async off(t) { const d = await rig(t); await atHead(d); d.o.kv.ledger = "off"; await d.tick(1); return d; },
  async stopped(t) { const d = await rig(t); await atHead(d); d.o.kv.ledger_rows_day = "1"; await d.tick(2); return d; },
  async unopened(t) {
    const st = sqlStorage(); let fail = 1e9;
    const sql = { exec: (...a) => { if (fail > 0 && /lg_/.test(String(a[0]))) throw new Error("SQLITE_BUSY: database is locked"); return st.sql.exec(...a); } };
    const d = await rig(t, { sql, st }); d.unlock = () => { fail = 0; }; return d;
  },
  async rebuilding(t) { const d = await rig(t, { cap: 1 }); await atHead(d); d.o.kv.ledger = "rebuild 1"; await d.tick(3); return d; },
};
const EVENTS = {
  "a good poll": async (d) => { d.w.down = new Set(); await d.tick(); },
  "a failed poll": async (d) => { d.w.down = new Set([0, 1, 2]); await d.tick(); },
  "a cut poll": async (d) => { d.o.r.tickEnd = Date.now() + 50; try { await d.tick(); } finally { d.o.r.tickEnd = undefined; } },
  "a replay step": async (d) => { if (!d.o.r.replay) d.o.setFacts({ exchange: [X] }); await d.tick(); },
  "a swap": async (d) => { if (!d.o.r.replay) d.o.setFacts({ exchange: [X] }); for (let i = 0; i < 60 && d.o.r.replay; i++) await d.tick(); await d.tick(); },
  "the switch off": async (d) => { d.o.kv.ledger = "off"; await d.tick(); },
  "the switch on": async (d) => { d.o.kv.ledger = "on 9"; if (d.unlock) d.unlock(); await d.tick(); },
  "the budget spent": async (d) => { d.o.kv.ledger_rows_day = "1"; await d.tick(); },
  "the budget raised": async (d) => { d.o.kv.ledger_rows_day = "400000000"; await d.tick(); },
  "a rebuild": async (d) => { d.o.kv.ledger = "rebuild 9"; await d.tick(); },
  "the facts changed, a failed poll": async (d) => { d.o.setFacts({ exchange: [X] }); d.w.down = new Set([0, 1, 2]); await d.tick(); },
};

test("round 8, the table: every status the ledger can hold (live, behind, replaying, off, stopped for the budget, unopened, rebuilding) against every event of a tick: the status after each is the one the state warrants, never \"live\" when the figures are not the facts in force read to the reader's last good block", { timeout: 600000 }, async (t) => {
  const bad = [];
  for (const [s, make] of Object.entries(STATES)) {
    for (const [e, act] of Object.entries(EVENTS)) {
      const d = await make(t);
      const before = told(d.o), named = { rebuilding: "behind" }[s] || s;
      if (before !== named) { bad.push(`${s}: the state not reached (told ${before})`); continue; }
      if (before !== warranted(d.o)) { bad.push(`${s}: before any event told ${before}, warranted ${warranted(d.o)}`); continue; }
      await act(d);
      const now = told(d.o), want = warranted(d.o);
      if (now !== want) bad.push(`${s} + ${e}: told ${now}, warranted ${want}`);
      // and a tick on, whatever it was
      await d.tick();
      if (told(d.o) !== warranted(d.o)) bad.push(`${s} + ${e}, a tick on: told ${told(d.o)}, warranted ${warranted(d.o)}`);
    }
  }
  assert.deepEqual(bad, []);
});
