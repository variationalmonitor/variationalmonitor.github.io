// Data: the definitions, page by page: each card's title, its definition and its source.
// Generated from the catalog; nothing here is written by hand.

import { CATALOG, PAGES } from './catalog.js';
import { h } from './ui.js';
import { fillInfo } from './publishers.js';
import { pathTo } from './route.js';

export class DataPage {
  /** `chain`: the token's chain once it is named, for the exchanges an info text names (publishers.js) */
  constructor(chain = null) {
    this.el = h('section', { class: 'card span-12 method is-fit', id: 'card-definitions' },
      h('h2', { class: 'card-title', text: 'Definitions' }),
      PAGES.filter(p => CATALOG.some(c => c.tab === p.id)).map(p => h('div', { class: 'method-tab' },
        // the section and the page as two elements: `Omni` quieter, then `Markets`
        h('h3', { class: 'th-group' }, p.section ? [h('span', { class: 'th-sec', text: p.section }), ' '] : null, h('span', { text: p.label })),
        CATALOG.filter(c => c.tab === p.id).map(c => h('a', { class: 'method-row', href: pathTo(c.page ? p.id : `${p.id}?card=${c.id}`) },
          h('span', { class: 'method-t', text: c.title }),
          // This static page cannot check the announcement. Dated terms belong in the verified card.
          h('span', { class: 'method-i', text: fillInfo(c.definition ?? c.info, chain) }),
          h('span', { class: 'method-s', text: c.source }))))));
  }

  // everything comes from the catalog, so the page is whole at once and loads no file
  update() { return Promise.resolve(); }
  flash() {}
  hold() {}
  dispose() {}
}
