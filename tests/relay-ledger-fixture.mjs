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
