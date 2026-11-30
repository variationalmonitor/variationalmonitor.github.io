// Quick search: Cmd K or Ctrl K anywhere, or the Search control (the rail's foot; the top bar on a phone). Finds pages,
// cards by title and every listed market, and jumps there. Text only, no icons: a box, a list, a key hint.

import { PAGES, CATALOG } from './catalog.js';
import { load } from './data.js';
import { h } from './ui.js';

const MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
export const KEY_HINT = MAC ? '⌘K' : 'Ctrl K';
const PER_GROUP = 6;

const norm = s => String(s || '').toLowerCase();
/** How well `text` answers `q`: whole match, then start, then the start of a word, then anywhere; 0 for none. */
function score(text, q) {
  const t = norm(text);
  if (!q || !t) return 0;
  if (t === q) return 100;
  if (t.startsWith(q)) return 60;
  if (t.split(/[\s,./()-]+/).some(w => w.startsWith(q))) return 30;
  return t.includes(q) ? 10 : 0;
}

function pagesIndex() {
  return PAGES.map(p => ({ group: 'Pages', text: p.label, hint: p.section || '', href: `#/${p.id}` }));
}
function cardsIndex() {
  const label = id => (PAGES.find(p => p.id === id) || {}).label || '';
  // a card on Overview that repeats another card's chart (`pointer`) is found at its home
  return CATALOG.filter(c => !c.page && !c.pointer && c.title).map(c => ({ group: 'Cards', text: c.title, hint: label(c.tab), href: `#/${c.tab}?card=${encodeURIComponent(c.id)}` }));
}
async function marketsIndex() {
  const file = await load('markets_latest');
  const page = PAGES.find(p => p.sub === 'market');
  return (file && Array.isArray(file.rows) ? file.rows : []).map(r => ({ group: 'Markets', text: String(r.ticker), hint: String(r.name || ''), href: `#/${page ? page.id : 'omni/markets'}/${encodeURIComponent(r.ticker)}`, alt: r.name }));
}

export class Search {
  constructor() {
    this.input = h('input', { class: 'qs-in', type: 'search', placeholder: 'Search pages, cards and markets', 'aria-label': 'Search', autocomplete: 'off', spellcheck: 'false', 'aria-controls': 'qs-list' });
    this.list = h('div', { class: 'qs-list', id: 'qs-list', role: 'listbox', 'aria-label': 'Results' });
    this.box = h('div', { class: 'qs-box', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Search' },
      h('div', { class: 'qs-top' }, this.input, h('button', { class: 'qs-esc', type: 'button', 'aria-label': 'Close search', text: 'Esc', onclick: () => this.close() })), this.list);
    this.el = h('div', { class: 'qs', hidden: true }, h('div', { class: 'qs-scrim', onclick: () => this.close() }), this.box);
    document.body.append(this.el);
    this.items = []; this.active = 0;
    this.input.addEventListener('input', () => { this.active = 0; this.draw(); });
    this.input.addEventListener('keydown', e => this.key(e));
    document.addEventListener('keydown', e => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && norm(e.key) === 'k') { e.preventDefault(); this.toggle(); }
    });
  }

  /** The visible Search control, text and its key hint. */
  button(cls) {
    return h('button', { class: `qs-btn ${cls || ''}`, type: 'button', 'aria-haspopup': 'dialog', 'aria-keyshortcuts': MAC ? 'Meta+K' : 'Control+K', onclick: () => this.open() },
      h('span', { text: 'Search' }), h('kbd', { class: 'qs-k', text: KEY_HINT }));
  }

  toggle() { if (this.el.hidden) this.open(); else this.close(); }

  async open() {
    if (!this.el.hidden) return;
    this.back = document.activeElement;
    this.el.hidden = false;
    document.documentElement.classList.add('qs-open');
    this.input.value = '';
    this.active = 0;
    this.base = this.base || pagesIndex().concat(cardsIndex());
    this.draw();
    this.input.focus();
    if (!this.markets) { this.markets = await marketsIndex().catch(() => []); if (!this.el.hidden) this.draw(); }
  }

  close() {
    if (this.el.hidden) return;
    this.el.hidden = true;
    document.documentElement.classList.remove('qs-open');
    if (this.back && this.back.focus) this.back.focus({ preventScroll: true });
  }

  results() {
    const q = norm(this.input.value).trim();
    if (!q) return pagesIndex();
    const all = this.base.concat(this.markets || []);
    const scored = all.map(it => ({ it, s: Math.max(score(it.text, q), it.group === 'Markets' ? score(it.alt, q) * 0.8 : score(it.hint, q) * 0.3) })).filter(x => x.s > 0);
    const out = [];
    for (const g of ['Pages', 'Cards', 'Markets']) {
      out.push(...scored.filter(x => x.it.group === g).sort((a, b) => b.s - a.s || a.it.text.localeCompare(b.it.text)).slice(0, PER_GROUP).map(x => x.it));
    }
    return out;
  }

  draw() {
    this.items = this.results();
    this.active = Math.min(this.active, Math.max(0, this.items.length - 1));
    const kids = [];
    let group = null;
    this.items.forEach((it, i) => {
      if (it.group !== group) { group = it.group; kids.push(h('div', { class: 'qs-g', role: 'presentation', text: group })); }
      kids.push(h('a', {
        class: 'qs-i' + (i === this.active ? ' is-on' : ''), href: it.href, role: 'option', id: `qs-o${i}`, 'aria-selected': String(i === this.active),
        onclick: () => this.close(), onmousemove: () => { if (this.active !== i) { this.active = i; this.mark(); } },
      }, h('span', { class: 'qs-t', text: it.text }), it.hint ? h('span', { class: 'qs-h', text: it.hint }) : null));
    });
    if (!this.items.length) kids.push(h('div', { class: 'qs-none', text: 'Nothing found' }));
    this.list.replaceChildren(...kids);
    this.mark();
  }

  mark() {
    this.list.querySelectorAll('.qs-i').forEach((a, i) => { a.classList.toggle('is-on', i === this.active); a.setAttribute('aria-selected', String(i === this.active)); });
    const on = this.list.querySelector('.qs-i.is-on');
    if (on) { this.input.setAttribute('aria-activedescendant', on.id); on.scrollIntoView({ block: 'nearest' }); }
  }

  key(e) {
    if (e.key === 'Escape') { e.preventDefault(); this.close(); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!this.items.length) return;
      this.active = (this.active + (e.key === 'ArrowDown' ? 1 : -1) + this.items.length) % this.items.length;
      this.mark();
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const it = this.items[this.active];
      if (it) { this.close(); location.hash = it.href; }
    }
  }
}
