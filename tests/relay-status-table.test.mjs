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
function warranted(o, checkAge = false) {
  const r = o.r, L = r.ledger, t = r.token;
  if (r.lgSwitch === "off") return "off";
  if (!L) return "unopened";
  if (r.lgc.status === "stopped") return "stopped";
  const inForce = M.factsDigest(r.ledgerCfg(o.facts(), t.key, t.decimals));
  if (r.replay || L.s.facts !== inForce || L.s.cursor !== L.cursor) return "replaying";
  // (the reader's last good block: the highest it could read at its last poll, round 12)
  const target = t.reader.next === null || t.reader.next === undefined ? null : Math.max(t.reader.next - 1, Number.isFinite(t.reader.safe) ? t.reader.safe : -Infinity);
  const lag = target === null ? 0 : L.cursor === null ? Infinity : target - L.cursor;
  if (!(lag <= 0 || (t.slot > 0 && lag * t.slot <= r.cfg.LEDGER_LAG_S))) return "behind";
  if ((t.fails || 0) >= r.cfg.ALERT_CHAIN_FAILS) return "behind";
  if (checkAge && Date.now() / 1000 - Math.min(L.s.ts, t.reader.head?.ts ?? Infinity) > r.cfg.LEDGER_LAG_S) return "behind";
  return "live";
}
const told = (o) => (o.r.hub.lg ? o.r.hub.lg.status : o.r.status(Date.now()).ledger.status);

// (the alerts' thresholds made short so a table row can cross them: behind and unopened after 1 ms, the reader's
// failures after 2 polls; the launch in sight, so the reader's alert is live; every tick runs the tick's alert pass)
const ENV = { LIST_MS: "1", LEDGER_BEHIND_MS: "1", ALERT_CHAIN_FAILS: "2" };
async function rig(t, { cap = null, sql = null, st = undefined } = {}) {
  t.mock.method(console, "log", () => {});
  const w = chain(genesis(), { head: 60 });
  const o = object(w, { launch: { token_block: 10, from_block: 25, supply: 200000, at: new Date(Date.now() + 3600e3).toISOString() }, env: { ...ENV, ...(cap ? { LEDGER_CAP: String(cap) } : {}) }, ...(sql ? { sql, st } : {}) });
  await o.start();
  const d = { o, w, now: Date.now() };
  d.tick = async (k = 1) => { for (let i = 0; i < k; i++) { d.now += 5000; await d.o.step(d.now); await d.o.r.checkAlerts(d.now); } };
  return d;
}

/** What follows from a status in the same tick (round 9): the note's reason. */
function noteOk(o, status) {
  const r = o.r, note = r.hub.lg ? r.hub.lg.note : null;
  // (no `lg` for readers, a ledger never opened or emptied by a rebuild: no note to give; the operator's status carries a
  // ledger's error)
  if (!r.hub.lg) return status !== "unopened" || (!!r.ledgerErr && r.status(Date.now()).ledger.error === r.ledgerErr);
  if (status === "live") return note === null;
  if (status === "off") return /turned off/.test(note || "");
  if (status === "stopped") return !!note && note === r.lgc.reason;
  if (status === "unopened") return !!note && note === r.ledgerErr;
  if (status === "replaying") return /deriving the figures again|launch facts changed|bringing the figures up/.test(note || "");
  if (status === "behind") return !!note && (r.token.fails >= r.cfg.ALERT_CHAIN_FAILS ? /has not read cleanly/.test(note) : true);
  return false;
}
/** ... and whether the owner is told, each alert that depends on a status, once its threshold has passed: the ledger
 *  behind (polls clean), the reader's failures, the budget's stop, a ledger that does not open. `held`: the statuses
 *  warranted at the two checks of a row (the state has lasted a tick). */
function alertsOk(o, held) {
  const r = o.r, lines = o.sent.join("\n"), out = [];
  if (held.every((x) => x.status === "behind" && x.fails === 0) && !/has been behind the chain/.test(lines)) out.push("behind past its threshold, not told");
  if ((r.token.fails || 0) >= r.cfg.ALERT_CHAIN_FAILS && !/reader has not read cleanly/.test(lines)) out.push("the reader's failures past the threshold, not told");
  if (r.lgc.status === "stopped" && r.lgc.rows_stop && !/ledger stopped at block[^\n]*budget/.test(lines)) out.push("stopped for the budget, not told");
  if (held.every((x) => x.status === "unopened") && !/could not be opened/.test(lines)) out.push("unopened past its threshold, not told");
  return out;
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

test("round 9: behind the reader with every poll clean, the owner is told after LEDGER_BEHIND_MS and the note keeps its reason", { timeout: 120000 }, async (t) => {
  const d = await rig(t, { cap: 1 });
  await atHead(d);
  for (let b = 61; b <= 120; b++) d.w.transfers.push(tr(b, 0, R[b % 10], R[(b + 1) % 10], 1));
  d.w.head = 120;
  await d.tick(6);
  assert.equal(told(d.o), "behind");
  assert.equal(d.o.r.lgc.status, "behind", "the relay's own word: behind (its alert hangs on it)");
  assert.match(d.o.r.hub.lg.note || "", /catching up/);
  assert.ok(d.o.sent.some((x) => /has been behind the chain/.test(x)), "the owner told");
});

test("round 9: a wake where SQLite refuses the ledger: readers are told \"unopened\", not the last \"live\"", { timeout: 120000 }, async (t) => {
  const d = await rig(t);
  await atHead(d);
  await d.o.r.save(d.now);
  const refuse = { exec() { throw new Error("SQLITE_IOERR: disk I/O error"); }, get databaseSize() { return 0; } };
  d.o = d.o.again({ sql: refuse }); await d.o.start();
  for (let i = 0; i < 3; i++) { d.w.head++; d.w.transfers.push(tr(d.w.head, 0, R[0], R[1], 1)); await d.tick(); }
  assert.equal(d.o.r.ledger, null);
  assert.equal(told(d.o), "unopened");
  assert.match(d.o.r.hub.lg.note || "", /SQLITE_IOERR/);
  assert.ok(d.o.sent.some((x) => /could not be opened/.test(x)), "the owner told");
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
  async "unopened after a wake"(t) {
    const d = await rig(t); await atHead(d); await d.o.r.save(d.now);
    let fail = true;
    const refuse = { exec: (...a) => { if (fail) throw new Error("SQLITE_IOERR: disk I/O error"); return d.st.sql.exec(...a); }, get databaseSize() { return 0; } };
    d.st = d.o.st; d.o = d.o.again({ sql: refuse }); await d.o.start(); await d.tick(1); d.unlock = () => { fail = false; }; return d;
  },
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

test("round 8, the table (round 9: with the note's reason and the owner's alerts): every status the ledger can hold (live, behind, replaying, off, stopped for the budget, unopened, unopened after a wake, rebuilding) against every event of a tick: the status after each is the one the state warrants, never \"live\" when the figures are not the facts in force read to the reader's last good block; its note gives the reason; each alert that depends on it is sent once its threshold has passed", { timeout: 600000 }, async (t) => {
  const bad = [];
  for (const [s, make] of Object.entries(STATES)) {
    for (const [e, act] of Object.entries(EVENTS)) {
      const d = await make(t);
      const before = told(d.o), named = { rebuilding: "behind", "unopened after a wake": "unopened" }[s] || s;
      if (before !== named) { bad.push(`${s}: the state not reached (told ${before})`); continue; }
      if (before !== warranted(d.o)) { bad.push(`${s}: before any event told ${before}, warranted ${warranted(d.o)}`); continue; }
      await act(d);
      const now = told(d.o), want = warranted(d.o, e === "a cut poll"), held = [{ status: want, fails: d.o.r.token.fails || 0 }];
      if (now !== want) bad.push(`${s} + ${e}: told ${now}, warranted ${want}`);
      else if (!noteOk(d.o, now)) bad.push(`${s} + ${e}: ${now} with the note ${JSON.stringify(d.o.r.hub.lg && d.o.r.hub.lg.note)}`);
      // and a tick on, whatever it was: the status, its note, and the owner told of what has lasted past its threshold
      await d.tick();
      const later = warranted(d.o);
      held.push({ status: later, fails: d.o.r.token.fails || 0 });
      if (told(d.o) !== later) bad.push(`${s} + ${e}, a tick on: told ${told(d.o)}, warranted ${later}`);
      else if (!noteOk(d.o, later)) bad.push(`${s} + ${e}, a tick on: ${later} with the note ${JSON.stringify(d.o.r.hub.lg && d.o.r.hub.lg.note)}`);
      for (const x of alertsOk(d.o, held)) bad.push(`${s} + ${e}, a tick on: ${x}`);
    }
  }
  assert.deepEqual(bad, []);
});
