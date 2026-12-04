// The dress rehearsal on the relay (relay3; AGENTS.md "The dress rehearsal on Cloudflare"): the page reads a second
// relay object, behind a secret path, in place of the real one. Imported first by app.js, so the secret is out of the
// address before anything reads the address or builds a link from it.
//
// Entered only when the address carries `?rehearsal=<secret>` (24 to 128 of A-Z a-z 0-9 _ -, the relay's own shape):
// the secret is kept for the tab (sessionStorage) and taken out of the address bar at once (history.replaceState), so it
// is never in a link, a copied link, a share card or a link preview (those are built per page at build time). Any other
// value of the parameter is left alone, exactly as the site treats an address parameter it does not know, so a reader
// without the secret cannot tell the feature exists. The tab leaves the mode when it is closed.

const KEY = 'vm.rh';
const SHAPE = /^[A-Za-z0-9_-]{24,128}$/;

/** The rehearsal's secret for this tab, or null: from the address (then kept and taken out of it) or from the tab's
 *  storage. `loc`, `store` and `hist` are the browser's location, sessionStorage and history (tests pass their own). */
export function take(loc, store, hist) {
  let held = null;
  try {
    const u = new URL(loc.href), v = u.searchParams.get('rehearsal');
    if (v !== null && SHAPE.test(v)) {
      held = v;
      try { store.setItem(KEY, v); } catch { /* storage refused: this page only */ }
      u.searchParams.delete('rehearsal');
      hist.replaceState(hist.state, '', u.pathname + u.search + u.hash);
    }
  } catch { /* no address to read */ }
  if (held) return held;
  try { const s = store.getItem(KEY); return s && SHAPE.test(s) ? s : null; } catch { return null; }
}

/** The page's marks while in the mode: not indexed or followed, no referrer. */
export function mark(doc) {
  const set = (name, content) => {
    let m = doc.querySelector(`meta[name="${name}"]`);
    if (!m) { m = doc.createElement('meta'); m.setAttribute('name', name); doc.head.appendChild(m); }
    m.setAttribute('content', content);
  };
  set('robots', 'noindex, nofollow');
  set('referrer', 'no-referrer');
}

const browser = typeof location !== 'undefined' && typeof history !== 'undefined';
const storage = () => { try { return sessionStorage; } catch { return null; } };
export const SECRET = browser ? take(location, storage(), history) : null;
/** The secret the tab holds now (read again when the relay says the rehearsal's key changed: close code 4001). */
export const secretNow = () => (browser ? take(location, storage(), history) : null);
if (SECRET && typeof document !== 'undefined') mark(document);
