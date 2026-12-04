// The ledger under the real runtime (spec 49): five of EDGE's blocks through the relay object under `wrangler dev`
// (workerd's own SQLite: ctx.storage.sql, transactionSync, the runtime's row counts) against the same blocks through the
// relay on Node's SQLite stand-in (tests/relay-sql.mjs): the same figures to the base unit, and the runtime counting rows.
// Skipped where `wrangler` is not installed (it needs nothing else: the chain is a stand-in on this machine). The whole of
// day one is relay/e2e/ledger_workerd.mjs, run by hand (AGENTS.md has its numbers).
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Relay, factsOf } from "../relay/worker.js";
import { Rpc } from "../relay/chain.js";
import { sqlStorage } from "./relay-sql.mjs";
import { loadFixture } from "./relay-ledger-fixture.mjs";
import { edgeChain, TOKEN } from "./relay-edge-chain.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
let wrangler = true;
try { execFileSync("wrangler", ["--version"], { stdio: "ignore" }); } catch { wrangler = false; }

test("five blocks on workerd's SQLite and on Node's: the same figures; the runtime counts what it reads and writes", { skip: !wrangler && "wrangler is not installed", timeout: 180000 }, async () => {
  const FIRST = 24777600, LAST = 24777604;
  const run = spawnSync("node", [path.join(HERE, "..", "relay", "e2e", "ledger_workerd.mjs"), "--blocks", `${FIRST}-${LAST}`, "--port", String(9600 + Math.floor(Math.random() * 300)),
    "--work", os.tmpdir()], { encoding: "utf8", timeout: 170000 });
  assert.equal(run.status, 0, run.stderr.slice(-800));
  const w = JSON.parse(run.stdout.trim().split("\n").pop());
  // the same blocks through the relay on Node's SQLite
  const fx = loadFixture(path.join(HERE, "..", "relay", "fixtures", "ledger", "edge.json.gz")), I = fx.inputs, chain = edgeChain(fx), S = chain.serve;
  chain.state.head = LAST + 2;
  const facts = { chain: "ethereum", token: TOKEN, distributor: S(I.distributor), decimals: 18, from_block: FIRST, token_block: FIRST, supply: I.supply, exclude: I.exclude.map(S),
    exchange: I.exchange.map(S), pools: [], vesting: {}, burn: [], names: { [S(I.distributor)]: "Airdrop Contract", [S(I.exchange[0])]: "edgeX Spot Contract" } };
  const store = new Map(), st = sqlStorage();
  const ctx = { storage: { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, JSON.parse(JSON.stringify(v))); }, getAlarm: async () => 1, setAlarm: async () => {},
    deleteAlarm: async () => {}, sql: st.sql, transactionSync: st.transactionSync }, blockConcurrencyWhile: (fn) => fn(), acceptWebSocket() {}, getWebSockets: () => [] };
  const r = new Relay(ctx, { TREASURY: "off", LAUNCH: JSON.stringify(facts) });
  await r.ready;
  r.rpcs.set("ethereum", new Rpc(["https://a.example", "https://b.example"], { fetchImpl: chain.fetchImpl }));
  for (let i = 0; i < 20 && !(r.ledger && r.ledger.cursor === LAST); i++) { await r.arrange(factsOf(r.operator, null), Date.now()); await r.pollChain(); }
  const now = fx.bases[0].as_of_ts, lists = r.ledger.listsExact(now);
  assert.equal(w.view.cursor, LAST);
  assert.deepEqual(w.view.lists, JSON.parse(JSON.stringify(lists)));
  assert.deepEqual(w.view.exact, JSON.parse(JSON.stringify(r.ledger.exact(now))));
  assert.deepEqual(w.view.series, r.ledger.seriesWire(now));
  assert.equal(w.transfers, r.ledger.s.transfers);
  // the runtime's own counts (Cloudflare's billing units) are there, index entries included: at least the table rows
  assert.ok(w.runtime.rows_written >= w.ledger_own.rows_written, `runtime ${w.runtime.rows_written}, the ledger's own ${w.ledger_own.rows_written}`);
  assert.ok(w.runtime.rows_read > 0);
  assert.ok(w.runtime.schema_on_wake && Number.isFinite(w.runtime.schema_on_wake.read));
});
