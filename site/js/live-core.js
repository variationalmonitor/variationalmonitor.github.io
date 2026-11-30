// The live strip's reading of Arbitrum, without the page: addresses, the logs it asks for, how a log is read, and the
// rule that tells a spread pull from a fee sweep. live.js drives it in the browser; tests/live-replay.test.mjs replays
// a sealed day through it. The rule is step 5b of pipeline/onchain/aggregate.py, and pipeline/onchain/livebase.py writes
// the base it carries on from; tests/test_live.py ties the addresses here to pipeline/onchain/common.py.

export const USDC = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';
export const FACTORY = '0x0f820b9afc270d658a9fd7d16b1bdc45b70f074c';
export const ORACLE = '0x84be56470d45b7f6629a66a219a38681f6ba6172';
export const VAULT = '0x74bbbb0e7f0bad6938509dd4b556a39a4db1f2cd';
export const TREASURY = '0x5e91b40467fb8902c46a7b6cb90482363188d645';
export const ROUTER_SETTLE = '0x6df2af891379af92bfdc0a97e9feb12e53a047ba';
export const ROUTER_ONBOARD = '0x41d676e5c1a49bef69da0f17cb672c10184a3311';
export const OWNER = '0x8e4d1ad423e4f37600cda314fd3d99629ceaeabf';
export const REFERRAL_POOL = '0x6c3d445b40a01ce4af942bd0a0a05ca33ee7e7b2';
export const PROVIDERS = [
  '0x5da06c12ae6ee41a5ed61d4dec7bb50f8177d097', '0x5d5e2c6998239f5da55ff719518fec7d1baae184', '0xc47756133753280c37b227c24782984e021c4544',
  '0xdac4938100f09b6759dccdfde73ddeba854ddd63', '0x346ba983f8992424d60a964584fa72e6cb2164b5', '0xbacc0629c31c3d01ddf9c6e3c96c409996f9a3e0',
  '0x0af556530b34cc0f17320dfae0f9b6d8fa30aa58', '0xae2c4950e8b7de9eed802772b4d9d01cbdbb9691', '0xd4a300a9a1a314a758915320084fe19aa7fdfeaa',
  '0x6c3d445b40a01ce4af942bd0a0a05ca33ee7e7b2', '0xe32f967e34a1750ebacdf72b68c08dec5137dd72', '0xe4410a44c8861cfba931a8c485bfc9626625d24a',
  '0xc6cebcbdd3d0e39c2061e825a1b3829bf078da8b', '0x8f4db6876059a3c3cca4294f8e74098699d5e716', '0x5a03f57d8f38941331b29acee828c6d2208dbc8b',
];
// the Variational system addresses, and the fee receivers of step 5b: all of them but the vault, the oracle and the
// referral reward pool
export const SYSTEM = [VAULT, TREASURY, ORACLE, ROUTER_SETTLE, ROUTER_ONBOARD, OWNER, ...PROVIDERS];
export const TARGETS = SYSTEM.filter(a => a !== VAULT && a !== ORACLE && a !== REFERRAL_POOL);
const IN_SYSTEM = new Set(SYSTEM);

export const T_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
export const T_DEPOSITED = '0x6f7c6475a03ea665d7b001b4a434f753ce3aeb4927db94002435b25d7a1f65d0';
export const T_WITHDRAWN = '0x8bb469d5860a7e137df4a637fa11c38b03b3931d2802c0aeecc1542921239dbb';
export const FEE = 100000;   // the $0.10 deposit and withdrawal fee, in micro-USDC

export const pad = a => '0x' + '0'.repeat(24) + a.slice(2).toLowerCase();
const word = t => '0x' + t.slice(-40).toLowerCase();
const hex = n => '0x' + n.toString(16);
const int = h => (h && h.length > 2 ? Number(BigInt(h)) : 0);
/** A log's place in the chain as one number (a block's logs number far fewer than 100,000). */
export const posOf = (block, lidx) => block * 100000 + lidx;

/** Every USDC transfer to a fee receiver in [from, to]. */
export const transferFilter = (from, to) => ({ address: USDC, topics: [T_TRANSFER, null, TARGETS.map(pad)], fromBlock: hex(from), toBlock: hex(to) });
/** One pool's Deposited and Withdrawn events in [from, to]. */
export const poolEventFilter = (pool, from, to) => ({ address: pool, topics: [[T_DEPOSITED, T_WITHDRAWN]], fromBlock: hex(from), toBlock: hex(to) });
/** balanceOf(account) on USDC, as eth_call data. */
export const balanceData = account => '0x70a08231' + pad(account).slice(2);

/** A transfer log as { block, lidx, src, dst, amount }; null for any other log. */
export function readTransfer(log) {
  const t = log.topics || [];
  if (t[0] !== T_TRANSFER || t.length !== 3 || String(log.address).toLowerCase() !== USDC) return null;
  return { block: int(log.blockNumber), lidx: int(log.logIndex), src: word(t[1]), dst: word(t[2]), amount: int(log.data), ts: int(log.blockTimestamp) || null };
}
/** A pool event log as { block, lidx, pool, charge } (charge: the event charges the $0.10 fee); null for any other. */
export function readEvent(log) {
  const t = log.topics || [];
  if ((t[0] !== T_DEPOSITED && t[0] !== T_WITHDRAWN) || t.length < 3) return null;
  const party = word(t[2]);
  return { block: int(log.blockNumber), lidx: int(log.logIndex), pool: String(log.address).toLowerCase(), charge: !IN_SYSTEM.has(party) || (t[0] === T_DEPOSITED && party === ROUTER_ONBOARD) };
}

// Whether an address is a registered settlement pool, asked of the chain itself: one eth_call with no `to` runs this
// code, which for each address appended to it calls poolUuid() on it and then the factory's getPool(uuid), and
// returns one byte per address, 1 when the factory maps that uuid back to the address. It deploys nothing. Assembled
// by hand; tests/live-core.test.mjs reads it back opcode by opcode.
export const VERIFIER = '61008c38036014900460005b818110156100875760148160140261008c01604c39604051639cb93d7a60e01b6000526020600060046000845afa3d60201416600051635af595b460e01b6000526004526020600060246000730f820b9afc270d658a9fd7d16b1bdc45b70f074c5afa3d6020141616906000511416816080015360010161000b565b506080f3';
export const VERIFY_MAX = 800;    // addresses per call (about 7 million gas)
export const verifierCall = addrs => ({ data: '0x' + VERIFIER + addrs.map(a => a.slice(2).toLowerCase()).join('') });
/** The pools among `addrs`, from the verifier's answer. */
export function readVerified(addrs, result) {
  const body = String(result || '').slice(2);
  if (body.length !== addrs.length * 2) throw new Error('verifier answered ' + body.length / 2 + ' bytes for ' + addrs.length + ' addresses');
  return addrs.filter((_, i) => body.slice(2 * i, 2 * i + 2) === '01');
}

/**
 * Step 5b after the base block. A pull of exactly k x $0.10 from a pool with at least k fees not yet swept is a sweep;
 * every other pull from a pool to the treasury is a spread pull. Fees due at the base come from live_state.json; a fee
 * charged after it is looked up only when a pull could be its sweep (`charges`, async: the charge positions of a pool's
 * events in (base, block]).
 */
export class Pulls {
  constructor({ due, isPool, charges, base }) {
    this.due = due;              // Map pool -> fees due at the base block
    this.isPool = isPool;        // pool -> boolean, already answered for every source handed in
    this.charges = charges;      // async (pool, from, to) -> [positions of fee charges]
    this.base = base;            // the base block
    this.swept = new Map();      // pool -> fees swept since the base
    this.seen = new Map();       // pool -> { through, at: [positions] }
  }

  dueAt(pool, pos) {
    const s = this.seen.get(pool);
    let n = 0;
    if (s) for (const q of s.at) if (q < pos) n++;
    return (this.due.get(pool) || 0) + n - (this.swept.get(pool) || 0);
  }

  async load(pool, block) {
    const s = this.seen.get(pool) || { through: this.base, at: [] };
    if (s.through >= block) return;
    const got = await this.charges(pool, s.through + 1, block);
    this.seen.set(pool, { through: block, at: s.at.concat(got) });
  }

  /** 'spread', 'sweep' or null for one transfer, in chain order. */
  async classify(x) {
    if (!(x.amount > 0) || !this.isPool(x.src)) return null;
    if (x.amount % FEE === 0) {
      const k = x.amount / FEE, pos = posOf(x.block, x.lidx);
      let due = this.dueAt(x.src, pos);
      if (k > due) { await this.load(x.src, x.block); due = this.dueAt(x.src, pos); }
      if (k <= due) {
        this.swept.set(x.src, (this.swept.get(x.src) || 0) + k);
        return x.dst === TREASURY ? 'sweep' : null;
      }
    }
    return x.dst === TREASURY ? 'spread' : null;
  }
}

/** Charge positions of a pool's event logs. */
export const chargesOf = logs => logs.map(readEvent).filter(e => e && e.charge).map(e => posOf(e.block, e.lidx)).sort((a, b) => a - b);
