// The wallet lookup ($VAR, live state): a wallet's Genesis Distribution in the site's side panel (the `aside.ins` the
// chart panels use, a sheet on a phone), loaded on the first lookup with the panel's stylesheet. It reads one file, the
// one holding addresses that start with the same two hex characters, and shows what the chain shows: the tokens
// received, the part still held (in the original wallet), where the rest went, and the wallet's own
// transfers of them. No label on any wallet. Typing an address never puts it in the page's address; only Copy link makes
// a link that carries it (`?wallet=`). The camera makes a share card (1200 x 675), the share sheet on a phone.

import { peek } from './data.js';
import { GENESIS_DESTINATIONS as WHERE } from './catalog.js';
import { fmt, fmtDate, fmtDay, fmtTime, fmtPoint } from './format.js';
import { colorOf, theme } from './chart.js';
import { h, icon, toast, copyText, download } from './ui.js';
import { renderTable } from './table.js';
import { stylesheet, pathTo } from './route.js';

const KIND = { claim: 'Distributed', exchange: 'Exchange', pool: 'DEX pool', wallet: 'Wallet', returned: 'Returned', contract: 'Contract' };
const GLYPH = {
  close: '<svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M3 3l6 6M9 3 3 9"/></svg>',
  link: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M6.8 9.2a2.5 2.5 0 0 0 3.5 0l2.2-2.2A2.5 2.5 0 0 0 9 3.5l-.8.8"/><path d="M9.2 6.8a2.5 2.5 0 0 0-3.5 0L3.5 9A2.5 2.5 0 0 0 7 12.5l.8-.8"/></svg>',
};
const glyph = name => { const s = h('span', { class: 'ic', 'aria-hidden': 'true' }); s.innerHTML = GLYPH[name]; return s; };
const short = a => `${a.slice(0, 6)}…${a.slice(-4)}`;
const phone = () => window.matchMedia('(max-width: 760px)').matches;
const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
// the lookups kept (10 s, as the relay's edge keeps them), no more than KEEP_MAX: what has expired is dropped as the next
// lookup is made, and the oldest beyond the cap (audit E12: a tab kept every lookup it had made)
const files = new Map(), KEEP_MS = 10000, KEEP_MAX = 32;
function prune(now) {
  for (const [k, v] of files) if (now - v.t >= KEEP_MS) files.delete(k);
  while (files.size > KEEP_MAX) files.delete(files.keys().next().value);
}

let root = null, head = null, body = null, A = null, cur = null, all = false, back = null;

function build() {
  root = h('aside', { class: 'ins ins-wallet', role: 'dialog', 'aria-modal': 'false', 'aria-labelledby': 'insw-t', tabindex: '-1', hidden: true });
  head = {};
  head.title = h('h2', { class: 'card-title', id: 'insw-t' });
  const btn = (cls, label, onclick, kid) => h('button', { class: `icon-btn ins-${cls}`, type: 'button', 'aria-label': label, title: label, onclick }, kid);
  head.cam = btn('cam', 'Share card', () => card(), icon('camera'));
  head.link = btn('link', 'Copy link', () => copyText(linkOf(cur.address)).then(() => toast('Link copied')), glyph('link'));
  head.close = btn('close', 'Close', () => close(), glyph('close'));
  head.when = h('div', { class: 'ins-when' });
  head.card = h('section', { class: 'card ins-card' },
    h('header', { class: 'card-head' }, h('div', { class: 'card-t' }, head.title), h('div', { class: 'card-ctl ins-ctl' }, head.cam, head.link, head.close)), head.when);
  body = h('div', { class: 'ins-body' });
  root.append(h('div', { class: 'ins-grip', 'aria-hidden': 'true' }, h('span')), h('header', { class: 'ins-head' }, head.card), body);
  document.body.append(root);
  root.addEventListener('keydown', e => { if (e.key === 'Escape') { e.preventDefault(); close(); } });
  document.addEventListener('pointerdown', e => {
    if (!root || root.hidden || root.contains(e.target) || (e.target.closest && e.target.closest('.wallet-f, .pop, .toast, .card[data-card="var.top"] tbody'))) return;
    close();
  }, true);
  window.addEventListener('resize', place);
  window.addEventListener('scroll', place, { passive: true });
}

// under the page's stuck header on a wide screen, as the chart panel hangs; a phone's sheet sits at the bottom
function place() {
  if (!root || root.hidden) return;
  if (phone()) { root.style.top = ''; return; }
  const sub = document.getElementById('subhead'), hd = document.getElementById('head'), el = sub && !sub.hidden ? sub : hd;
  root.style.top = `${Math.max(0, Math.round(el ? el.getBoundingClientRect().bottom : 0))}px`;
}

const linkOf = a => `${location.origin}${pathTo('token/var')}?wallet=${a}`;

// one address from the relay's ledger (spec 48: `<relay>/wallet/<address>`, cached at its edge for 10 s): its row in the
// lookup files' own shape, so the panel draws it as before; null for an address it does not hold (404) or none answering.
// Too many lookups (429, relay4 review): { retry: the seconds its Retry-After states }, never kept
async function rowOf(address, at, view) {
  const key = `${at}${address}${view === 'genesis' ? '?view=genesis' : ''}`, now = Date.now();
  prune(now);
  const hit = files.get(key);
  if (hit) return hit.p;
  const p = fetch(key, { cache: 'no-store' }).then(r => {
    // too many lookups (429), or the lookup unavailable for now (503, relay5: the ledger off, not open or unreachable): the
    // same answer, what the panel shows stays and it asks again after the Retry-After; never kept
    if (r.status === 429 || r.status === 503) { files.delete(key); const s = parseInt(r.headers.get('Retry-After'), 10); return { retry: Number.isFinite(s) && s > 0 ? Math.min(s, 120) : 10 }; }
    return r.ok ? r.json().then(d => (d && d.row ? { ...d, rows: { [address.slice(2)]: d.row } } : null)) : null;
  }).catch(() => null);
  files.set(key, { t: now, p });
  prune(now);
  return p;
}
/** How many lookups the tab keeps (tests). */
export const kept = () => files.size;
let again = 0, asked = 0;
/** The answer to the latest lookup only: { f, mine }, or null for a lookup a later one (or the panel closing) has overtaken,
 *  so a reply that arrives late never puts an earlier wallet back in the panel (audit B24). */
export async function latest(address, at, view) {
  const mine = ++asked, f = await rowOf(address, at, view);
  return mine === asked ? { f, mine } : null;
}

// A wallet can have a verified token balance without receiving an allocation. Keep that balance even when payout
// coverage is missing, and do not draw legacy held amounts or destinations from the general ledger response.
export function walletPresentation(answer) {
  if (answer?.view === 'genesis' && Array.isArray(answer.row)) return { f: answer, row: answer.row };
  const book = answer?.genesis;
  if (Array.isArray(book?.row)) return { f: { ...answer, cats: book.cats, kinds: book.kinds }, row: book.row };
  if (!Array.isArray(answer?.row)) return { f: null, row: null };
  const [rank, received, , , , , balance] = answer.row;
  const verifiedReceipt = Number.isSafeInteger(rank) && rank > 0 && Number.isFinite(received) && received >= 0;
  const knownAmount = verifiedReceipt || (rank == null && received === 0);
  return { f: answer, row: [verifiedReceipt ? rank : null, knownAmount ? received : null, null, null, null, [], Number.isFinite(balance) ? balance : null] };
}

/** Open the panel on a wallet (lowercase 0x address); `at`: the folder of lookup files. */
export async function open(app, address, at) {
  A = app;
  await stylesheet('css/inspect.css');
  if (!root) build();
  // one panel at a time: a chart panel that is open closes first
  const other = document.querySelector('aside.ins:not(.ins-wallet):not([hidden]) .ins-close');
  if (other) other.click();
  const opening = root.hidden;
  if (opening) back = document.activeElement;
  root.hidden = false;
  place();
  if (opening && !calm()) root.animate(phone() ? [{ transform: 'translateY(100%)' }, { transform: 'none' }] : [{ transform: 'translateX(24px)', opacity: 0 }, { transform: 'none', opacity: 1 }],
    { duration: phone() ? 240 : 180, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' });
  root.classList.add('is-busy');
  all = false;
  clearTimeout(again);
  // a panel opening heads itself with the address at once, never blank while its row is asked for; one already open keeps
  // what it shows until the new row arrives
  if (opening || !cur) head.title.replaceChildren(h('a', { class: 'addr', href: `${explorerOf()}/address/${address}`, target: '_blank', rel: 'noopener noreferrer', title: address, text: short(address) }));
  const got = await latest(address, at, 'genesis');
  if (!got) return;
  const { f: answer, mine } = got;
  // too many lookups right now: what the panel shows stays, quietly, and it asks again after the seconds stated, unless
  // another lookup or the panel closing has come first
  if (answer?.retry) { again = setTimeout(() => { if (mine === asked && root && !root.hidden) open(app, address, at); }, answer.retry * 1000); return; }
  root.classList.remove('is-busy');
  cur = { address, ...walletPresentation(answer) };
  paint();
  if (opening) root.focus({ preventScroll: true });
}

function close() {
  // a lookup still on its way, or a retry waiting, is dropped with the panel
  asked++; clearTimeout(again);
  if (!root || root.hidden) return;
  const done = () => { root.hidden = true; body.replaceChildren(); };
  if (calm()) done();
  else root.animate(phone() ? [{ transform: 'none' }, { transform: 'translateY(100%)' }] : [{ transform: 'none', opacity: 1 }, { transform: 'translateX(24px)', opacity: 0 }],
    { duration: 160, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' }).onfinish = done;
  if (back && back.isConnected) back.focus({ preventScroll: true });
}

const explorerOf = () => { const e = cur && cur.f && cur.f.explorer; return typeof e === 'string' && /^https:\/\/[a-z0-9.-]+$/.test(e) ? e : 'https://etherscan.io'; };
const priceOf = () => { const v = peek('var_live'); return v && v.market && Number.isFinite(v.market.price) ? v.market.price : null; };
const symbolOf = () => { const v = peek('var_live'); return (v && v.token && v.token.symbol) || (cur.f && cur.f.symbol) || ''; };

// the row as figures: received, held, the split in shares, the movements
function figures() {
  const [rank, received, held, split, n, moves] = cur.row;
  const cats = cur.f.cats || WHERE.map(w => w[0]), kinds = cur.f.kinds || Object.keys(KIND);
  // a part the ledger cannot give yet (a list it needs is absent) is null: nothing is drawn for it, never 0
  const where = Array.isArray(split) ? Object.fromEntries(cats.map((k, i) => [k, (split[i] || 0) / 1000])) : null;
  return { rank, received, held, where, n, moves: (moves || []).map(m => ({ t: m[0], tokens: m[1], kind: kinds[m[2]], to: '0x' + m[3] })) };
}

function paint() {
  const { address, f, row } = cur, ex = explorerOf();
  head.title.replaceChildren(h('a', { class: 'addr', href: `${ex}/address/${address}`, target: '_blank', rel: 'noopener noreferrer', title: address, text: short(address) }));
  const recipient = !!row && row[0] != null;
  // claims unknown (the ledger lacks a launch fact): received and held are null, not 0, and nothing is said of them
  const unknown = !!row && row[0] == null && row[1] == null;
  head.cam.hidden = !recipient || row[2] == null || row[3] == null;
  if (!f) { head.when.textContent = ''; body.replaceChildren(); return; }
  const price = priceOf(), sym = symbolOf();
  const tile = (k, title, v) => h('section', { class: 'card is-stat', 'data-k': k },
    h('header', { class: 'card-head' }, h('div', { class: 'card-t' }, h('h3', { class: 'card-title', text: title }))),
    h('div', { class: 'hl' }, ' ', h('span', { class: 'hl-v' }, fmt(v, 'tokens'), h('span', { class: 'hl-u is-word', text: sym ? ` ${sym}` : '' })),
      h('span', { class: 'hl-sub' }, h('span', { class: 'hl-l', text: price != null ? `${fmt(v * price, 'usd')} at ${fmt(price, 'price')}` : '' }))));
  // no allocation: said in the label style, and the balance it holds now, if any
  if (!recipient) {
    head.when.textContent = unknown ? 'Distribution data unavailable' : 'No Genesis Distribution';
    body.replaceChildren(...(row && row[6] > 0 ? [h('div', { class: 'ins-tiles' }, tile('balance', 'Balance', row[6]))] : []));
    return;
  }
  const x = figures();
  head.when.replaceChildren(h('span', { text: `${fmt(x.rank, 'count')} of ${fmt(f.recipients, 'count')}` }), h('span', { class: 'ins-sep', 'aria-hidden': 'true' }),
    h('span', { text: `As of ${fmtPoint(String(f.as_of).slice(0, 16) + 'Z')}` }));
  const tiles = h('div', { class: 'ins-tiles' }, tile('received', 'Received', x.received), x.held != null ? tile('held', 'Held', x.held) : null);
  if (x.n == null) {
    if (Number.isFinite(row[6])) tiles.append(tile('balance', 'Balance', row[6]));
    body.replaceChildren(tiles);
    return;
  }
  // the wallet's own bar of where its tokens are, with its legend (none while the ledger cannot say)
  const parts = x.where ? WHERE.filter(([k]) => x.where[k] > 0) : [];
  const bar = h('div', { class: 'segbar', role: 'img', 'aria-label': parts.map(([k, l]) => `${l} ${fmt(x.where[k], 'pct')}`).join(', ') },
    parts.map(([k, l, c]) => h('div', { class: 'seg-b', title: `${l}, ${fmt(x.where[k], 'pct')}`, style: { flex: `${x.where[k]} 1 0`, background: colorOf(c) } })));
  const legend = h('div', { class: 'legend' }, parts.map(([k, l, c]) => { const key = h('span', { class: 'lg-key rect' }); key.style.background = colorOf(c); return h('span', { class: 'lg' }, key, h('span', { text: l }), h('span', { class: 'lg-v', text: fmt(x.where[k], 'pct') })); }));
  const sect = (title, ...kids) => h('section', { class: 'card is-fit' }, h('header', { class: 'card-head' }, h('div', { class: 'card-t' }, h('h3', { class: 'card-title', text: title }))), h('div', { class: 'card-body' }, ...kids));
  // its movements of those tokens, newest first: ten, and Show all (as many as the file keeps)
  const list = all ? x.moves : x.moves.slice(0, 10);
  const cols = [
    { label: 'Time, UTC', cell: m => `${fmtDay(new Date(m.t * 1000).toISOString())}, ${fmtTime(new Date(m.t * 1000).toISOString()).replace(' UTC', '')}` },
    { label: 'Tokens', num: true, cell: m => fmt(m.tokens, 'tokens') },
    { label: 'Counterparty', cell: m => (m.kind === 'claim' ? 'Distributed' : h('span', { class: 'tr-to' }, h('span', { text: KIND[m.kind] || m.kind }), ' ',
      h('a', { class: 'addr', href: `${ex}/address/${m.to}`, target: '_blank', rel: 'noopener noreferrer', title: m.to, text: short(m.to) }))) },
  ];
  const t = renderTable({ cols, rows: list, caption: 'Transfers' });
  t.classList.add('tbl-mk');
  const more = x.moves.length > 10 ? h('div', { class: 'pager' }, h('button', { class: 'ctl', type: 'button', 'aria-expanded': String(all), text: all ? 'Show fewer' : 'Show all', onclick: () => { all = !all; paint(); } })) : null;
  body.replaceChildren(tiles, ...(x.where ? [sect('Where its tokens are', h('div', { class: 'segwrap' }, bar), legend)] : []), sect('Transfers', h('div', { class: 'tscroll' }, t), more));
}

// ---------- the share card: 1200 x 675, what a holder would post ----------
function mark() {
  const svg = document.querySelector('svg.mark');
  if (!svg) return Promise.resolve(null);
  const t = theme(), xml = new XMLSerializer().serializeToString(svg).replace(/currentColor/g, t.text);
  return new Promise(res => { const img = new Image(); img.onload = () => res(img); img.onerror = () => res(null); img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`; });
}

async function card() {
  if (!cur || !cur.row || cur.row[2] == null || cur.row[3] == null) return;
  const t = theme(), W = 1200, H = 675, s = 2, x = figures(), sym = symbolOf(), price = priceOf();
  const cv = document.createElement('canvas');
  cv.width = W * s; cv.height = H * s;
  const c = cv.getContext('2d');
  c.scale(s, s);
  c.fillStyle = t.card; c.fillRect(0, 0, W, H);
  c.textBaseline = 'alphabetic';
  const P = 72;
  // the lockup: the mark and the name in one colour, as the page has it
  const img = await mark();
  let lx = P;
  if (img) { c.drawImage(img, P, 54, 34, 34); lx = P + 46; }
  c.fillStyle = t.text; c.font = `600 26px ${t.sans}`; c.fillText('Variational Monitor', lx, 82);
  c.fillStyle = t.text3; c.font = `400 20px ${t.sans}`; c.textAlign = 'right';
  c.fillText(fmtDate(String(cur.f.as_of).slice(0, 10)), W - P, 80);
  c.textAlign = 'left';
  // what it is, then whose
  c.fillStyle = t.text2; c.font = `500 30px ${t.sans}`; c.fillText(`${sym ? '$' + sym : ''} Genesis Distribution`.trim(), P, 176);
  c.fillStyle = t.text; c.font = `500 30px ${t.mono}`; c.fillText(short(cur.address), P, 222);
  // Received and Held, the figures large
  const fig = (label, v, at) => {
    c.fillStyle = t.text3; c.font = `500 22px ${t.sans}`; c.fillText(label, at, 318);
    c.fillStyle = t.text; c.font = `600 76px ${t.sans}`; const txt = fmt(v, 'tokens'); c.fillText(txt, at, 396);
    const w = c.measureText(txt).width;
    c.fillStyle = t.text2; c.font = `500 28px ${t.sans}`; c.fillText(sym, at + w + 12, 396);
    if (price != null) { c.fillStyle = t.text3; c.font = `400 20px ${t.sans}`; c.fillText(`${fmt(v * price, 'usd')} at ${fmt(price, 'price')}`, at, 432); }
  };
  fig('Received', x.received, P);
  fig('Held', x.held, P + 520);
  // the bar of where its tokens are, and its legend
  const parts = WHERE.filter(([k]) => x.where[k] > 0), room = W - 2 * P - 4 * (parts.length - 1);
  let bx = P;
  parts.forEach(([k, , col]) => { const w = room * x.where[k]; c.fillStyle = colorOf(col); c.beginPath(); c.roundRect(bx, 488, Math.max(2, w), 30, 4); c.fill(); bx += w + 4; });
  let gx = P;
  c.font = `500 18px ${t.sans}`;
  parts.forEach(([k, label, col]) => {
    c.fillStyle = colorOf(col); c.beginPath(); c.roundRect(gx, 548, 12, 12, 2); c.fill();
    const txt = `${label} ${fmt(x.where[k], 'pct')}`;
    c.fillStyle = t.text2; c.fillText(txt, gx + 20, 560);
    gx += 20 + c.measureText(txt).width + 28;
  });
  c.fillStyle = t.text3; c.font = `400 20px ${t.mono}`; c.fillText('varmonitor.xyz', P, H - 48);
  c.textAlign = 'right'; c.font = `400 20px ${t.sans}`; c.fillText('by Ponyo', W - P, H - 48); c.textAlign = 'left';
  const name = `varmonitor_${sym || 'token'}_${short(cur.address).replace('…', '-')}.png`;
  cv.toBlob(async b => {
    if (!b) return;
    try {
      if (phone() && typeof File === 'function' && navigator.canShare) {
        const file = new File([b], name, { type: 'image/png' });
        if (navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: `${sym} Genesis Distribution` }); return; }
      }
    } catch (e) { if (e && e.name === 'AbortError') return; }
    download(name, b);
  }, 'image/png');
}
