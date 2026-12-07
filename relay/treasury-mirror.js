// The rehearsal reads the live object's completed Treasury range through the existing role binding.
export const TREASURY_MIRROR_PATH = "/internal/treasury";
const LIMIT = 4096;
const EPOCH = /^[0-9a-f]{12}$/;
const HASH = /^0x[0-9a-f]{64}$/i;
const ADDRESS = /^0x[0-9a-f]{40}$/i;
const safe = n => Number.isSafeInteger(n) && n >= 0;
const kindOf = k => k === "tin" || k === "tout";

export function treasurySlice(hub, cursor, scope, healthy, epoch, after, expectedHash, nextCheck = null) {
  const h = hub.heads.treasury, floor = hub.cover.treasury;
  const a = cursor?.anchor;
  if (!scope || !h?.processed || h.chain !== scope.chain || h.n !== cursor?.next - 1 ||
      h.n !== a?.block || !HASH.test(a.hash || "") || !safe(floor)) return null;
  const priorHash = epoch === hub.epoch && safe(after) ? (after === a.block ? a.hash : cursor.anchors?.find(([n]) => n === after)?.[1]) : null;
  const previous = priorHash === expectedHash && HASH.test(priorHash) ? { block: after, hash: priorHash } : null;
  const requested = previous ? Math.max(floor, after + 1) : floor;
  const { from, rows } = requested > h.n ? { from: requested, rows: [] } : hub.treasuryTail(requested, h.n, LIMIT);
  return { v: 1, epoch: hub.epoch, scope, floor: from > requested ? from : floor, from, previous, head: h,
    hash: a.hash, healthy: cursor.health?.up ?? (healthy === true), check: cursor.health || null,
    nextCheck: Number.isSafeInteger(nextCheck) ? nextCheck : null, rows: rows.map(r => JSON.parse(r.s).slice(1)) };
}

export function validateTreasurySlice(p, scope, now) {
  const h = p?.head;
  if (p?.v !== 1 || !EPOCH.test(p.epoch) || !scope || !Object.keys(scope).every(k => p.scope?.[k] === scope[k]) ||
      !safe(p.floor) || !safe(p.from) || p.from < p.floor || !safe(h?.n) || p.from > h.n + 1 ||
      h.chain !== scope.chain || h.processed !== true || !safe(h.ts) || h.ts <= 0 || h.ts * 1000 > now + 1000 ||
      !HASH.test(p.hash) || typeof p.healthy !== "boolean" || !Array.isArray(p.rows) || p.rows.length > LIMIT) return false;
  const previous = p.previous;
  if (previous !== null && (!safe(previous?.block) || previous.block >= p.from || !HASH.test(previous.hash))) return false;
  const check = p.check;
  if (check != null && (!safe(check.at) || check.at < h.ts * 1000 || check.at > now + 1000 || !safe(check.fails) ||
      typeof check.up !== "boolean" || check.up !== p.healthy || (check.up !== (check.fails === 0)))) return false;
  const ids = new Set();
  let lastBlock = 0, lastIndex = 0, lastTime = 0;
  for (const tuple of p.rows) {
    if (!Array.isArray(tuple) || tuple.length !== 2) return false;
    const [kind, r] = tuple, ts = Date.parse(r?.ts) / 1000, units = Math.round(r?.usd * 1e6);
    if (!kindOf(kind) || !safe(r?.block) || r.block < p.from || r.block > h.n || !safe(r.index) ||
        !safe(ts) || ts <= 0 || ts > h.ts || !HASH.test(r.tx) || typeof r.usd !== "number" || !safe(units) || r.usd !== units / 1e6 ||
        (kind === "tin" ? !safe(r.n) || r.n === 0 : !ADDRESS.test(r.to)) ||
        r.block < lastBlock || ts < lastTime || (r.block === lastBlock && (r.index < lastIndex || ts !== lastTime)) ||
        (r.block === h.n && ts !== h.ts)) return false;
    const id = kind === "tin" ? `${kind}:${r.tx.toLowerCase()}` : `${kind}:${r.block}:${r.index}`;
    if (ids.has(id)) return false;
    ids.add(id);
    lastBlock = r.block; lastIndex = r.index; lastTime = ts;
  }
  return true;
}
