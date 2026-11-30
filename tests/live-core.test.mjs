// live-core.js: the fee-sweep rule on small cases, how logs are read, and the pool verifier's bytecode run on a small
// interpreter of the opcodes it uses, against a stub factory and stub pools.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../site/js/live-core.js';

const P = '0x' + 'a1'.repeat(20), Q = '0x' + 'b2'.repeat(20), USER = '0x' + 'c3'.repeat(20);
const word = n => '0x' + BigInt(n).toString(16).padStart(64, '0');
const x = (block, lidx, src, amount, dst = L.TREASURY) => ({ block, lidx, src, dst, amount });

function pulls({ due = {}, pools = [P, Q], charges = {} } = {}) {
  const asked = [];
  const p = new L.Pulls({
    due: new Map(Object.entries(due)), isPool: a => pools.includes(a), base: 100,
    charges: async (pool, from, to) => { asked.push([pool, from, to]); return (charges[pool] || []).filter(([b]) => b >= from && b <= to).map(([b, l]) => L.posOf(b, l)); },
  });
  return { p, asked };
}

test('a pull of k x $0.10 is a sweep only while k fees are due', async () => {
  const { p } = pulls({ due: { [P]: 2 } });
  assert.equal(await p.classify(x(101, 1, P, 100000)), 'sweep');      // 1 of 2
  assert.equal(await p.classify(x(101, 2, P, 200000)), 'spread');     // 2 > 1 left, no fee charged since
  assert.equal(await p.classify(x(102, 1, P, 100000)), 'sweep');      // the last one
  assert.equal(await p.classify(x(102, 2, P, 100000)), 'spread');     // none left
  assert.equal(await p.classify(x(102, 3, P, 123456)), 'spread');     // not a whole number of $0.10
});

test('a fee charged after the base is looked up only when a pull needs it, and only before the pull', async () => {
  const { p, asked } = pulls({ charges: { [P]: [[105, 3], [107, 9]] } });
  assert.equal(await p.classify(x(104, 1, P, 100000)), 'spread');     // no fee charged yet
  assert.deepEqual(asked, [[P, 101, 104]]);
  assert.equal(await p.classify(x(107, 2, P, 200000)), 'spread');     // the second charge comes after this pull
  assert.equal(await p.classify(x(108, 1, P, 100000)), 'sweep');      // ...and is due by now
  assert.equal(await p.classify(x(108, 2, P, 100000)), 'sweep');      // and the first one too
  assert.equal(await p.classify(x(109, 1, P, 100000)), 'spread');     // then nothing is due
  const { p: q, asked: none } = pulls({ due: { [Q]: 1 } });
  assert.equal(await q.classify(x(101, 1, Q, 100000)), 'sweep');
  assert.deepEqual(none, []);                                          // covered by the base: nothing asked
});

test('a sweep to another fee receiver settles fees but is no treasury pull; sources that are not pools are left out', async () => {
  const { p } = pulls({ due: { [P]: 1 } });
  assert.equal(await p.classify(x(101, 1, P, 100000, L.PROVIDERS[0])), null);
  assert.equal(await p.classify(x(101, 2, P, 100000)), 'spread');
  assert.equal(await p.classify(x(101, 3, USER, 500000)), null);
  assert.equal(await p.classify(x(101, 4, P, 0)), null);
  assert.equal(await p.classify(x(101, 5, P, 999, L.PROVIDERS[0])), null);
});

test('logs are read as the indexer reads them', () => {
  const t = L.readTransfer({ address: L.USDC.toUpperCase().replace('0X', '0x'), topics: [L.T_TRANSFER, L.pad(P), L.pad(L.TREASURY)], data: word(31230), blockNumber: '0x1f84d55e', logIndex: '0x6b', blockTimestamp: '0x6b0d34d4' });
  assert.deepEqual(t, { block: 0x1f84d55e, lidx: 0x6b, src: P, dst: L.TREASURY, amount: 31230, ts: 0x6b0d34d4 });
  assert.equal(L.readTransfer({ address: '0x' + '0'.repeat(40), topics: [L.T_TRANSFER, L.pad(P), L.pad(Q)], data: word(1), blockNumber: '0x1', logIndex: '0x1' }), null);
  const ev = (t0, party) => L.readEvent({ address: P, topics: [t0, word(0), L.pad(party)], data: word(5), blockNumber: '0x10', logIndex: '0x2' });
  assert.equal(ev(L.T_DEPOSITED, USER).charge, true);                 // a user's deposit
  assert.equal(ev(L.T_WITHDRAWN, USER).charge, true);                 // a user's withdrawal
  assert.equal(ev(L.T_DEPOSITED, L.ROUTER_ONBOARD).charge, true);     // the first deposit through the onboarding router
  assert.equal(ev(L.T_WITHDRAWN, L.ROUTER_ONBOARD).charge, false);
  assert.equal(ev(L.T_DEPOSITED, L.ROUTER_SETTLE).charge, false);     // settlement with OLP
  assert.deepEqual(L.chargesOf([{ address: P, topics: [L.T_DEPOSITED, word(0), L.pad(USER)], data: word(1), blockNumber: '0x10', logIndex: '0x2' }]), [L.posOf(16, 2)]);
  assert.deepEqual(L.TARGETS.includes(L.VAULT) || L.TARGETS.includes(L.ORACLE) || L.TARGETS.includes(L.REFERRAL_POOL), false);
  assert.equal(L.TARGETS.length, L.SYSTEM.length - 3);
});

// ---------- the verifier, run ----------
// The opcodes it uses, with 256-bit words; STATICCALL goes to `world(address, calldata)` -> null (no code) or bytes.
function run(codeHex, world) {
  const code = Buffer.from(codeHex, 'hex');
  const M = 2n ** 256n;
  let pc = 0, ret = Buffer.alloc(0), mem = Buffer.alloc(4096);
  const st = [];
  const pop = () => { if (!st.length) throw new Error('stack underflow at ' + pc); return st.pop(); };
  const readWord = o => BigInt('0x' + mem.subarray(o, o + 32).toString('hex'));
  const writeWord = (o, v) => { Buffer.from(v.toString(16).padStart(64, '0'), 'hex').copy(mem, o); };
  for (let steps = 0; steps < 1e6; steps++) {
    const op = code[pc];
    if (op >= 0x60 && op <= 0x7f) { const n = op - 0x5f; st.push(BigInt('0x' + code.subarray(pc + 1, pc + 1 + n).toString('hex'))); pc += 1 + n; continue; }
    if (op >= 0x80 && op <= 0x8f) { st.push(st[st.length - 1 - (op - 0x80)]); pc++; continue; }
    if (op >= 0x90 && op <= 0x9f) { const k = op - 0x8f, a = st.length - 1; [st[a], st[a - k]] = [st[a - k], st[a]]; pc++; continue; }
    switch (op) {
      case 0x01: { const a = pop(), b = pop(); st.push((a + b) % M); break; }
      case 0x02: { const a = pop(), b = pop(); st.push((a * b) % M); break; }
      case 0x03: { const a = pop(), b = pop(); st.push((a - b + M) % M); break; }
      case 0x04: { const a = pop(), b = pop(); st.push(b === 0n ? 0n : a / b); break; }
      case 0x10: { const a = pop(), b = pop(); st.push(a < b ? 1n : 0n); break; }
      case 0x14: { const a = pop(), b = pop(); st.push(a === b ? 1n : 0n); break; }
      case 0x15: st.push(pop() === 0n ? 1n : 0n); break;
      case 0x16: { const a = pop(), b = pop(); st.push(a & b); break; }
      case 0x1b: { const s = pop(), v = pop(); st.push(s >= 256n ? 0n : (v << s) % M); break; }
      case 0x38: st.push(BigInt(code.length)); break;
      case 0x39: { const d = Number(pop()), o = Number(pop()), n = Number(pop()); const src = Buffer.alloc(n); code.copy(src, 0, o, o + n); src.copy(mem, d); break; }
      case 0x3d: st.push(BigInt(ret.length)); break;
      case 0x50: pop(); break;
      case 0x51: st.push(readWord(Number(pop()))); break;
      case 0x52: { const o = Number(pop()), v = pop(); writeWord(o, v); break; }
      case 0x53: { const o = Number(pop()), v = pop(); mem[o] = Number(v & 0xffn); break; }
      case 0x56: { pc = Number(pop()); assert.equal(code[pc], 0x5b, 'jump to a JUMPDEST'); continue; }
      case 0x57: { const d = Number(pop()), c = pop(); if (c !== 0n) { pc = d; assert.equal(code[pc], 0x5b); continue; } break; }
      case 0x5a: st.push(1000000n); break;
      case 0x5b: break;
      case 0xf3: { const o = Number(pop()), n = Number(pop()); return mem.subarray(o, o + n).toString('hex'); }
      case 0xfa: {
        pop(); const to = pop(), ao = Number(pop()), an = Number(pop()), ro = Number(pop()), rn = Number(pop());
        const out = world('0x' + to.toString(16).padStart(40, '0'), mem.subarray(ao, ao + an).toString('hex'));
        ret = out == null ? Buffer.alloc(0) : Buffer.from(out, 'hex');
        ret.copy(mem, ro, 0, Math.min(rn, ret.length));
        st.push(out == null ? 1n : 1n);   // a call to an address without code succeeds with no data
        break;
      }
      default: throw new Error('opcode 0x' + op.toString(16) + ' at ' + pc + ' is not one the verifier should use');
    }
    pc++;
  }
  throw new Error('did not stop');
}

test('the verifier says 1 exactly for the addresses the factory maps back from their poolUuid', () => {
  const pools = { [P]: 7n, [Q]: 9n };                     // registered pools and their uuids
  const FAKE = '0x' + 'd4'.repeat(20);                     // a contract answering poolUuid() with a registered pool's uuid
  const OTHER = '0x' + 'e5'.repeat(20);                    // a contract whose uuid the factory maps elsewhere
  const world = (to, data) => {
    if (data === '9cb93d7a') {
      if (pools[to] != null) return pools[to].toString(16).padStart(64, '0');
      if (to === FAKE) return (7n).toString(16).padStart(64, '0');
      if (to === OTHER) return (5n).toString(16).padStart(64, '0');
      return null;                                         // a wallet: no code, no data
    }
    if (to === L.FACTORY && data.startsWith('5af595b4')) {
      const uuid = BigInt('0x' + data.slice(8));
      const hit = Object.entries(pools).find(([, u]) => u === uuid);
      return (hit ? hit[0].slice(2) : '0'.repeat(40)).padStart(64, '0');
    }
    return null;
  };
  const addrs = [P, USER, FAKE, Q, OTHER, L.TREASURY];
  const call = L.verifierCall(addrs).data.slice(2);
  const out = run(call, world);
  assert.equal(out, '010000010000');
  assert.deepEqual(L.readVerified(addrs, '0x' + out), [P, Q]);
  assert.throws(() => L.readVerified(addrs, '0x0100'));
  assert.equal(run(L.VERIFIER, world), '');               // no address: an empty answer
});
