import assert from "node:assert/strict";
import test from "node:test";
import { normalizeGenesisWaves } from "../relay/genesis.js";
import { Hub } from "../relay/hub.js";
import { Ledger, MOVES, Replay, ZERO } from "../relay/ledger.js";
import { StreamReader } from "../relay/reader.js";
import { sqlStorage } from "./relay-sql.mjs";

const A = n => "0x" + n.toString(16).padStart(40, "0");
const [dist, wallet, venue, pool, vesting, external, ignored] = [1, 2, 3, 4, 5, 6, 7].map(A);
const start = 1796601600;
const h = n => start + n * 3600;
const cfg = { key: "chain:token", decimals: 0, token_block: 1, flows_from: 3, distributor: dist,
  exclude: [ignored], exchange: [venue], pools: [pool], vesting: { [vesting]: wallet } };
const at = (block, hour, from, to, amount, index = 0) => ({ block, index, ts: h(hour), from, to, amount: BigInt(amount) });
const fixture = [
  at(1, -2, ZERO, dist, 2000), at(2, -1, ZERO, external, 1000),
  at(3, 0, dist, wallet, 100), at(3, 0, dist, ignored, 20, 1),
  at(4, 0.5, external, wallet, 20), at(5, 1, wallet, venue, 70),
  at(6, 1.25, wallet, vesting, 20), at(7, 2, dist, wallet, 100),
  at(8, 2.25, external, venue, 10), at(8, 2.25, venue, wallet, 80, 1),
  at(9, 3, wallet, pool, 100), at(10, 4, dist, wallet, 25),
];

function book(l, from, to, ts = fixture.filter((x) => x.block <= to).at(-1)?.ts, transfers = fixture) {
  l.apply({ from, to, ts, transfers: transfers.filter((e) => e.block >= from && e.block <= to) });
}
const locations = l => Object.fromEntries(l.wire().genesis_distribution.did.rows.map(x => [x.key, x.tokens]));
const series = l => Object.fromEntries(Object.entries(l.seriesWire()).filter(([key]) => key.startsWith("genesis_")));

test("original units reconcile through repeated payments, unrelated inflows, a direct return, and a vesting transfer", () => {
  const l = new Ledger(sqlStorage(), cfg);
  book(l, 1, 10, h(4.5));
  const g = l.wire().genesis_distribution;
  assert.deepEqual(locations(l), { held: 135, exchange: 0, pool: 70, elsewhere: 20 });
  assert.deepEqual([g.genesis.claimed, g.genesis.held, g.genesis.recipients, g.genesis.held_share], [225, 135, 1, 0.6]);
  assert.deepEqual([g.genesis.exited, g.genesis.to_venues_24h, g.genesis.to_venues_share], [0, 120, 120 / 225]);
  assert.equal(g.bands.rows.find((row) => row.recipients).held_share, 0.6);
  assert.equal(g.bands.rows.find((row) => row.recipients).share, 1);
  const row = l.lists().genesis_recipients.rows[0];
  assert.deepEqual([row.tokens, row.held, row.change_24h, row.share], [225, 135, -90, 1]);
  assert.equal(l.walletRow(wallet).row[2], 144, "legacy view still allocates part of the claim to vesting under its proportional rule");
  const { kinds, row: movements, genesis: { distributed_at } } = l.walletRow(wallet, "genesis");
  assert.equal(distributed_at, new Date(start * 1000).toISOString().replace(".000", ""));
  assert.deepEqual(movements.slice(0, 3), [1, 225, 135]);
  assert.deepEqual(movements[5].map((m) => [kinds[m[2]], m[1], m[3]]), [
    ["claim", 25, dist.slice(2)], ["pool", 70, pool.slice(2)], ["returned", 50, venue.slice(2)],
    ["claim", 100, dist.slice(2)], ["contract", 20, vesting.slice(2)], ["exchange", 50, venue.slice(2)], ["claim", 100, dist.slice(2)],
  ]);
  assert.equal(l.walletRow(ignored, "genesis").genesis, null);
  assert.deepEqual(l.audit().bad, []);
  assert.deepEqual(series(l), {
    genesis_hours: [0, 1, 2, 3, 4, 4.5], genesis_held: [100, 50, 130, 110, 135, 135], genesis_released: [100, 100, 200, 200, 225, 225],
  });
  book(l, 11, 11, h(28));
  assert.equal(l.lists().genesis_recipients.rows[0].change_24h, 0, "the 24h edge excludes events at the left endpoint");
  assert.equal(l.wire().genesis_distribution.genesis.to_venues_24h, 0);
  assert.equal(series(l).genesis_hours.at(-1), 28, "verified empty ranges carry the last balance forward");
});

test("confirmed waves are independent across a later payout to the same wallet and a direct return", () => {
  const st = sqlStorage();
  const l = new Ledger(st, cfg);
  book(l, 1, 6);
  const genesis_waves = [{ from_block: 7, label: "Verified follow-up" }];
  l.setLists({ ...cfg, genesis_waves });
  book(l, 7, 10, h(4.5));
  assert.deepEqual(l.wire().genesis_distribution.waves.map(({ index, id, label }) => [index, id, label]),
    [[0, "genesis", "Genesis Distribution"], [1, "genesis-7", "Verified follow-up"]]);
  assert.deepEqual(series(l), {
    genesis_hours: [0, 1, 2, 3, 4, 4.5], genesis_held: [100, 50, 30, 10, 10, 10], genesis_released: [100, 100, 100, 100, 100, 100],
    genesis_hours_1: [0, 1, 2, 2.5], genesis_held_1: [100, 100, 125, 125], genesis_released_1: [100, 100, 125, 125],
  });
  assert.deepEqual(l.walletRow(wallet, "genesis").genesis.waves, ["Genesis Distribution", "Verified follow-up"]);
  l.setLists({ ...cfg, genesis_waves: [{ from_block: 7, label: "Backdated change" }] });
  l.setLists({ ...cfg, genesis_waves: [...genesis_waves, { from_block: 9, label: "Late discovery" }] });
  const restarted = new Ledger(st, cfg);
  assert.deepEqual(restarted.genesis.definitions, genesis_waves);
  assert.deepEqual(series(restarted), series(l));
  const replay = new Replay(st, { ...cfg, genesis_waves });
  assert.equal(replay.step(Infinity, 2), true);
  replay.swap(restarted);
  const restored = new Ledger(st, cfg);
  assert.deepEqual(series(restored), series(l));
  assert.deepEqual(restored.walletRow(wallet, "genesis"), l.walletRow(wallet, "genesis"));
  assert.deepEqual(l.audit().bad, []);
});

test("legacy generations serve their old fields and expose the additions only after a resumable replay", () => {
  const st = sqlStorage(), current = new Ledger(st, cfg);
  book(current, 1, 10, h(4.5));
  const baseline = { figures: current.wire(), table: current.lists(), series: series(current), wallet: current.walletRow(wallet, "genesis") };
  const state = st.db.prepare("SELECT v FROM lg_meta WHERE k = 'state'").get();
  const legacy = JSON.parse(state.v);
  delete legacy.genesis;
  st.db.prepare("UPDATE lg_meta SET v = ? WHERE k = 'state'").run(JSON.stringify(legacy));
  st.db.exec("ALTER TABLE lg_addr DROP COLUMN g; DROP TABLE lg_gdest; DROP TABLE lg_gmove; DROP TABLE lg_gseries; DROP TABLE lg_gvenue");
  const old = new Ledger(st, cfg);
  assert.equal(old.stale, true);
  assert.equal(old.wire().genesis_distribution, null);
  assert.equal(old.lists().genesis_recipients, null);
  assert.deepEqual(old.walletRow(wallet, "genesis").row, [1, 225, null, null, null, [], 135]);
  assert.equal(old.wire().genesis.claimed, baseline.figures.genesis.claimed);
  const building = new Replay(st, cfg);
  assert.equal(building.step(Infinity, 2, 1), false);
  const resumed = new Replay(st, cfg);
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.step(Infinity, 2), true);
  resumed.swap(old);
  const live = new Ledger(st, cfg);
  assert.deepEqual({ figures: live.wire(), table: live.lists(), series: series(live), wallet: live.walletRow(wallet, "genesis") }, baseline);
});

test("unknown source evidence leaves the corresponding numeric values unavailable", () => {
  const partial = new Ledger(sqlStorage(), { ...cfg, token_block: 1 });
  book(partial, 3, 10, h(4.5));
  assert.equal(partial.wire().genesis_distribution.genesis.claimed, 225);
  assert.equal(partial.wire().genesis_distribution.genesis.held, null);
  assert.equal(partial.seriesWire().genesis_held, null);
  assert.deepEqual(partial.walletRow(wallet, "genesis").row, [1, 225, null, null, null, [], null]);
  const unknownPoolList = new Ledger(sqlStorage(), { ...cfg, pools: undefined });
  book(unknownPoolList, 1, 10, h(4.5));
  assert.deepEqual(locations(unknownPoolList), { held: 135, exchange: null, pool: null, elsewhere: null });
  assert.equal(unknownPoolList.wire().genesis_distribution.genesis.to_venues_24h, null);
  assert.equal(unknownPoolList.lists().genesis_recipients.rows[0].where, null);
});

test("the exit threshold uses exact base units and self transfers preserve attribution", () => {
  const l = new Ledger(sqlStorage(), cfg);
  const other = A(10);
  const transfers = [
    at(1, -2, ZERO, dist, 3000), at(3, 0, dist, wallet, 1000), at(3, 0, dist, other, 1000, 1),
    at(4, 1, wallet, wallet, 1000), at(5, 1, wallet, pool, 999), at(6, 1, other, pool, 1000),
  ];
  book(l, 1, 6, h(1), transfers);
  assert.deepEqual(l.lists().genesis_recipients.rows.map(r => [r.held, r.exited]), [[1, false], [0, true]]);
  assert.equal(l.wire().genesis_distribution.genesis.exited, 1);
  assert.equal(l.walletRow(wallet, "genesis").row[4], 2);
});

test("a transfer between recipients can return one wallet's original units and move the other's without double credit", () => {
  const other = A(11), l = new Ledger(sqlStorage(), cfg);
  const transfers = [
    at(1, -2, ZERO, dist, 1000), at(3, 0, dist, wallet, 100), at(3, 0, dist, other, 100, 1),
    at(4, 1, wallet, other, 60), at(5, 2, other, wallet, 80),
  ];
  book(l, 1, 5, h(2), transfers);
  assert.deepEqual(locations(l), { held: 180, exchange: 0, pool: 0, elsewhere: 20 });
  assert.deepEqual(l.lists().genesis_recipients.rows.map((r) => [r.held, r.change_24h]), [[100, 0], [80, -20]]);
  assert.equal(l.walletRow(wallet, "genesis").row[5][0][1], 60);
  assert.equal(l.walletRow(other, "genesis").row[5][0][1], 20);
  assert.deepEqual(l.audit().bad, []);
});

test("a burst of unrelated transfers creates no extra attribution records", () => {
  const st = sqlStorage(), l = new Ledger(st, cfg);
  book(l, 1, 10, h(4.5));
  const counts = () => ["gmove", "gdest", "gseries", "gvenue"].map((t) => st.db.prepare(`SELECT count(*) AS n FROM lg_${t}`).get().n);
  const before = counts();
  const burst = Array.from({ length: 3000 }, (_, i) => at(11 + i, 5, external, A(i + 100), 1));
  book(l, 11, 3010, h(5), burst);
  assert.deepEqual(counts(), before);
  assert.equal(l.walletRow(wallet, "genesis").row[4], 7);
});

test("retention is bounded, histories survive resume, and a rolled-back transfer cannot change a point", () => {
  const st = sqlStorage(), l = new Ledger(st, cfg), hub = new Hub({ epoch: "genesis" }), reader = new StreamReader();
  book(l, 1, 6);
  hub.set("lgs", l.seriesWire());
  reader.frame(hub.greet()[0]);
  const before = series(l);
  st.db.exec("CREATE TRIGGER refuse_genesis BEFORE INSERT ON lg_gmove BEGIN SELECT RAISE(ABORT, 'refused'); END");
  assert.throws(() => book(l, 7, 10, h(4.5)), /refused/);
  assert.deepEqual(series(l), before);
  st.db.exec("DROP TRIGGER refuse_genesis");
  book(l, 7, 10, h(4.5));
  hub.frames();
  hub.set("lgs", l.seriesWire());
  hub.frames().forEach((f) => reader.frame(f));
  assert.deepEqual(reader.state.lgs, l.seriesWire());
  const restart = Hub.restore(hub.save(), {}, true);
  assert.deepEqual(restart.lgs, l.seriesWire());
  book(l, 11, 11, h(1440.5));
  const long = series(l);
  assert.ok(long.genesis_hours.length <= 1442);
  assert.equal(long.genesis_hours.at(-1), 1440.5);
  assert.equal(long.genesis_held.at(-1), 135);
  assert.equal(JSON.parse(hub.state()).lgs.genesis_held.at(-1), 135);
});

test("wave labels and block starts are bounded and validated before the ledger sees them", () => {
  assert.deepEqual(normalizeGenesisWaves([{ from_block: 6, label: " Real follow-up " }], 3), [{ from_block: 6, label: "Real follow-up" }]);
  assert.equal(normalizeGenesisWaves([{ from_block: 3, label: "Earlier" }], 3), null);
  assert.equal(normalizeGenesisWaves([{ from_block: 6, label: "<script>" }], 3), null);
  assert.equal(normalizeGenesisWaves([{ from_block: 6, label: "A" }, { from_block: 6, label: "B" }], 3), null);
});

test("a rollback writer that advanced only the shared ledger forces Genesis replay", () => {
  const st = sqlStorage(), original = new Ledger(st, cfg);
  book(original, 1, 3);
  const proof = { ...original.s.genesis };
  book(original, 4, 5);
  const state = JSON.parse(st.db.prepare("SELECT v FROM lg_meta WHERE k = 'state'").get().v);
  // A previous-version writer updates shared state and preserves the unknown nested Genesis proof.
  state.genesis.cursor = proof.cursor;
  state.genesis.hash = proof.hash;
  st.db.prepare("UPDATE lg_meta SET v = ? WHERE k = 'state'").run(JSON.stringify(state));
  const reopened = new Ledger(st, cfg);
  assert.equal(reopened.stale, true);
  assert.equal(reopened.wire().genesis_distribution, null);
  assert.equal(reopened.lists().genesis_recipients, null);
  assert.deepEqual(reopened.walletRow(wallet, "genesis").row, [1, 100, null, null, null, [], 50]);
  const replay = new Replay(st, cfg);
  assert.equal(replay.step(Infinity, 1), true);
  replay.swap(reopened);
  const rebuilt = new Ledger(st, cfg);
  assert.equal(rebuilt.stale, false);
  assert.equal(rebuilt.wire().genesis_distribution.genesis.held, 50);
});

test("a previous writer's erase clears orphan Genesis rows on reopen and preserves the shared replay log", () => {
  const st = sqlStorage(), original = new Ledger(st, cfg);
  book(original, 1, 5);
  const logRows = () => st.db.prepare("SELECT count(*) AS n FROM lg_log").get().n;
  const saved = logRows();
  for (const name of ["meta", "addr", "pending", "vmin", "burn", "hist", "series", "xfer"]) st.db.exec("DELETE FROM lg_" + name);
  assert.ok(st.db.prepare("SELECT 1 FROM lg_gmove LIMIT 1").get());
  const reopened = new Ledger(st, cfg);
  assert.equal(logRows(), saved);
  assert.equal(st.db.prepare("SELECT 1 FROM lg_gmove LIMIT 1").get(), undefined);
  const replay = new Replay(st, cfg);
  assert.ok(replay.step(Infinity, 1));
  replay.swap(reopened);
  assert.equal(new Ledger(st, cfg).wire().genesis_distribution.genesis.held, 50);
});

test("Genesis wallet reads one address and at most twenty original moves, including on a cold ledger", () => {
  const st = sqlStorage(), l = new Ledger(st, cfg);
  book(l, 1, 10, h(4.5));
  const moves = Array.from({ length: MOVES + 5 }, (_, i) => at(11 + i, 5, wallet, pool, 1));
  book(l, 11, 10 + moves.length, h(5), moves);
  const cold = new Ledger(st, cfg);
  const before = { ...cold.stats };
  const typed = cold.walletRow(wallet, "genesis");
  assert.equal(typed.view, "genesis");
  assert.equal(typed.row[5].length, MOVES);
  assert.equal(cold.stats.statements - before.statements, 2);
  assert.equal(cold.stats.rows_read - before.rows_read, 1 + MOVES);
  const startStats = { ...cold.stats };
  const noAllocation = cold.walletRow(ignored, "genesis");
  assert.deepEqual(noAllocation.row, [null, 0, null, null, null, [], 20]);
  assert.equal(cold.stats.statements - startStats.statements, 1);
});
