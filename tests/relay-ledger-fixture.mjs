// The ledger's agreement fixture (relay/e2e/ledger_fixture.py) read back: its transfers as the ledger takes them (base
// units, exact from the reader's float amounts; addresses expanded from their short form), cut into the ranges a chain
// reader would hand over (whole blocks, at most `cap` transfers each).
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

export const expand = (k) => "0x" + k.slice(0, 6) + "0".repeat(28) + k.slice(6);

/** A float's exact binary value times 10^decimals, to the nearest integer (what the reader's float amount is in base
 *  units; the chain's own integer differs from it only below the float's precision). */
export function units(x, decimals = 18) {
  if (x === 0) return 0n;
  const v = new DataView(new ArrayBuffer(8));
  v.setFloat64(0, x);
  const hi = v.getUint32(0), lo = v.getUint32(4), exp = (hi >>> 20) & 0x7ff;
  let mant = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo), e;
  if (exp === 0) e = -1074; else { mant |= 1n << 52n; e = exp - 1075; }
  const num = mant * 10n ** BigInt(decimals);
  const n = e >= 0 ? num << BigInt(e) : (num + (1n << BigInt(-e - 1))) >> BigInt(-e);
  return hi >>> 31 ? -n : n;
}

export function loadFixture(path) {
  const doc = JSON.parse(gunzipSync(readFileSync(path)).toString());
  const t = doc.transfers, addrs = t.addrs.map(expand), out = [];
  let b = 0, s = 0;
  for (let i = 0; i < t.b.length; i++) {
    b += t.b[i]; s += t.s[i];
    out.push({ block: b, index: t.i[i], ts: s, from: addrs[t.f[i]], to: addrs[t.t[i]], amount: units(t.v[i], doc.inputs.decimals), tx: null });
  }
  return { ...doc, list: out };
}

/** The transfers up to block `upTo`, from position `i`, as ranges of whole blocks of at most `cap` transfers. */
export function* ranges(list, i, upTo, cap = 3000, first = null) {
  let from = first ?? (i < list.length ? list[i].block : upTo);
  while (i < list.length && list[i].block <= upTo) {
    let j = i;
    while (j < list.length && list[j].block <= upTo && j - i < cap) j++;
    // whole blocks: back off to the last block boundary unless one block alone is larger than the cap
    if (j < list.length && list[j].block <= upTo && list[j].block === list[j - 1].block) {
      let k = j;
      while (k > i && list[k - 1].block === list[j].block) k--;
      if (k > i) j = k;
      else while (j < list.length && list[j].block === list[i].block) j++;
    }
    const to = j < list.length && list[j].block <= upTo ? list[j].block - 1 : upTo;
    yield { from, to, transfers: list.slice(i, j), next: j };
    from = to + 1; i = j;
  }
  if (from <= upTo) yield { from, to: upTo, transfers: [], next: i };
}

/** Every figure of the ledger at `base` against the reader's: [] when they agree. Counts, addresses and labels exactly;
 *  tokens to a thousandth of a token; shares to 1e-12 (the hourly series' to 1e-6, as the reader's base already rounds
 *  them). */
export function disagreements(L, base, st, canon = (a) => a) {
  const now = base.as_of_ts, lists = L.listsExact(now);
  return compareView({ cursor: L.cursor, lists, exact: L.exact(now), series: L.seriesWire(now), learned: st.db.prepare("SELECT a FROM lg_addr WHERE dep = 1").all().map((r) => r.a) }, base, canon);
}

/** The same comparison on a view of the figures ({cursor, exact, lists, series, learned}, as the relay object's local
 *  debug door gives them under wrangler dev). */
export function compareView(view, base, canon = (a) => a) {
  const L = { cursor: view.cursor }, lists = view.lists, x = view.exact, R = base, bad = [];
  for (const r of [...lists.recipients, ...lists.holders]) r.address = canon(r.address);
  const near = (a, b, what) => { if (!(Math.abs(a - b) <= 0.001 + 1e-12 * Math.abs(b))) bad.push(`${what}: relay ${a}, reader ${b}`); };
  const same = (a, b, what) => { if (a !== b) bad.push(`${what}: relay ${a}, reader ${b}`); };
  const ratio = (a, b, what, tol = 1e-12) => { if (!(a === b || Math.abs(a - b) <= tol)) bad.push(`${what}: relay ${a}, reader ${b}`); };
  same(L.cursor, base.block, "block");
  for (const k of ["tokens", "claimed", "held", "median", "to_venues_24h"]) near(x.genesis[k], R.genesis[k], `genesis.${k}`);
  for (const k of ["recipients", "exited"]) same(x.genesis[k], R.genesis[k], `genesis.${k}`);
  for (const k of ["share", "held_share", "exited_share", "to_venues_share"]) ratio(x.genesis[k], R.genesis[k], `genesis.${k}`);
  x.did.forEach((r, j) => { same(r.key, R.did.rows[j].key, "did key"); near(r.tokens, R.did.rows[j].tokens, `did.${r.key}`); ratio(r.share, R.did.rows[j].share, `did.${r.key} share`); });
  x.bands.forEach((r, j) => {
    const b = R.bands.rows[j];
    same(r.label, b.label, "band label"); same(r.recipients, b.recipients, `${r.label} recipients`); near(r.tokens, b.tokens, `${r.label} tokens`);
    ratio(r.share, b.share, `${r.label} share`); ratio(r.held_share, b.held_share, `${r.label} still held`);
  });
  for (const k of ["count", "change_24h", "since_launch", "at_launch"]) same(x.holders[k], R.holders[k], `holders.${k}`);
  x.holders.bands.forEach((r, j) => {
    const b = R.holders.bands[j];
    same(r.label, b.label, "holder band label"); same(r.holders, b.holders, `${r.label} holders`); near(r.tokens, b.tokens, `${r.label} tokens`);
  });
  for (const k of ["tokens", "last_24h", "per_hour", "per_day"]) near(x.burn[k], R.burn[k], `burn.${k}`);
  same(x.burn.transfers, R.burn.transfers, "burns"); same(JSON.stringify(x.burn.from), JSON.stringify(R.burn.from), "burners");
  // the 100 largest wallets' share of supply, and its change over seven days once the series is that long
  ratio(x.holders.wallets_top.share, R.holders.wallets_top.share, "wallets_top.share");
  if (R.holders.wallets_top.change_7d === null) same(x.holders.wallets_top.change_7d, null, "wallets_top.change_7d");
  else ratio(x.holders.wallets_top.change_7d, R.holders.wallets_top.change_7d, "wallets_top.change_7d");
  // the largest recipients: the same addresses at each claim size, and each one's figures
  const top = new Map(R.top.map((r) => [r.address, r]));
  same(lists.recipients.length, R.top.length, "largest recipients");
  lists.recipients.forEach((r, j) => {
    near(r.tokens, R.top[j].tokens, `largest recipient ${j + 1}'s claim`);
    const b = top.get(r.address);
    if (!b) return bad.push(`largest recipient ${j + 1}: ${r.address} is not in the reader's list`);
    for (const k of ["held", "held_24h", "claimed_24h", "change_24h"]) near(r[k], b[k], `${r.address} ${k}`);
    ratio(r.share, b.share, `${r.address} share`);
    same(r.exited, b.exited, `${r.address} exited`);
    for (const k of Object.keys(b.where)) ratio(r.where[k], b.where[k], `${r.address} where.${k}`, 1e-9);
  });
  const hol = new Map(R.holders.top.map((r) => [r.address, r]));
  same(lists.holders.length, R.holders.top.length, "largest holders");
  lists.holders.forEach((r, j) => {
    near(r.balance, R.holders.top[j].balance, `largest holder ${j + 1}'s balance`);
    const b = hol.get(r.address);
    if (!b) return bad.push(`largest holder ${j + 1}: ${r.address} is not in the reader's list`);
    near(r.change_7d, b.change_7d, `${r.address} change_7d`);
    ratio(r.share, b.share, `${r.address} share`);
    same(r.what, b.what, `${r.address} what`);
  });
  // the hourly series
  const ser = view.series;
  same(JSON.stringify(ser.ts), JSON.stringify(R.hourly.ts), "hours");
  // (joined and left: the reader counts a holder sending all it holds to itself as one leave and one join; the ledger,
  // since the audit's B37, as neither: the reader's less those, when the caller gives them, `selfMoves()`)
  const fix = R.self || {}, less = (k) => R.hourly[k].map((v, j) => v - (fix[R.hourly.ts[j]] || 0));
  same(JSON.stringify(ser.holders), JSON.stringify(R.hourly.holders), "hourly holders");
  for (const k of ["joined", "left"]) same(JSON.stringify(ser[k]), JSON.stringify(less(k)), `hourly ${k}`);
  for (const k of ["claimed_share", "held_share"]) ser[k].forEach((v, j) => ratio(v, R.hourly[k][j], `hourly ${k} ${ser.ts[j]}`, 1e-6));
  // rule (b): the deposit addresses learned. The reader learns a forwarder only when recipients' tokens are pending at it
  // (its `frm in pending`); spec 42's rule, which the ledger applies since the audit's B18, makes every address that
  // forwards into a published address an exchange's from that transfer on: every address the reader learned, and
  // exactly the forwarders the fixture's own transfers name (`forwarders()`), when the caller gives them
  const learned = view.learned.map(canon).sort();
  if (R.forwarders) {
    same(JSON.stringify(learned), JSON.stringify([...R.forwarders].sort()), "deposit addresses learned (every forwarder)");
    const have = new Set(learned), miss = R.deposit_learned.filter((a) => !have.has(a));
    same(miss.length, 0, "deposit addresses the reader learned and the relay did not");
  } else same(JSON.stringify(learned), JSON.stringify([...R.deposit_learned].sort()), "deposit addresses learned");
  return bad;
}

/** The hours (as the base's hourly `ts` writes them) in which a holder sent all it held, to a millionth of a token, to
 *  itself inside the flows' window, and how many times: the reader's joined and left each count one there, the ledger
 *  none (B37). Replayed from the fixture's own balances from the token's first block. */
export function selfMoves(fx, upTo, decimals = 18) {
  const bal = new Map(), one = 10n ** BigInt(decimals), holder = (b) => b * 1000000n > one, out = {};
  for (const t of fx.list) {
    if (t.block > upTo) break;
    if (t.from === t.to) {
      const b = bal.get(t.from) || 0n;
      if (t.block >= fx.inputs.flows_from && holder(b) && !holder(b - t.amount)) {
        const h = new Date(Math.floor(t.ts / 3600) * 3600e3).toISOString().slice(0, 13) + ":00Z";
        out[h] = (out[h] || 0) + 1;
      }
      continue;
    }
    bal.set(t.from, (bal.get(t.from) || 0n) - t.amount); bal.set(t.to, (bal.get(t.to) || 0n) + t.amount);
  }
  return out;
}

/** Spec 42 rule (b) over the fixture's own transfers to block `upTo`: every address that sent tokens, inside the flows'
 *  window, to an address an exchange publishes, other than an exchange's own address, a published one, the zero address
 *  and the burn addresses (the ledger's learn() condition). */
export function forwarders(fx, upTo) {
  const I = fx.inputs, pub = new Set(I.published), ex = new Set(I.exchange || []);
  const skip = new Set(["0x0000000000000000000000000000000000000000", "0x000000000000000000000000000000000000dead", ...(I.burn || [])]);
  const out = new Set();
  for (const t of fx.list) {
    if (t.block > upTo) break;
    if (t.block < I.flows_from || t.amount <= 0n || !pub.has(t.to) || pub.has(t.from) || ex.has(t.from) || skip.has(t.from)) continue;
    out.add(t.from);
  }
  return [...out];
}

export function edgeConfig(I) {
  return { key: "edge", decimals: I.decimals, distributor: I.distributor, exclude: I.exclude, exchange: I.exchange, published: I.published,
    pools: I.pools, vesting: I.vesting, burn: I.burn, flows_from: I.flows_from, supply: I.supply,
    // edgeX's own names for its two contracts (its tokenomics page), as the reader gives them
    names: { [I.distributor]: "Airdrop Contract", [I.exchange[0]]: "edgeX Spot Contract" } };
}

/** What the reader knew each address to be, as the chain lookups would have told the ledger: the largest-wallets
 *  candidates' code (no code or a delegation: a wallet) and the largest holders' kinds. */
export function edgeKinds(I) {
  const k = {};
  for (const [a, w] of Object.entries(I.wallet)) k[a] = { kind: w ? "wallet" : "contract" };
  for (const [a, kind] of Object.entries(I.kind)) k[a] = { kind };
  return k;
}

