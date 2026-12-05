// A non-secret fragment selects the isolated rehearsal in this tab. The short-lived access cookie is HttpOnly.
// The operator enters the key in a same-origin form body. Normal reader pages never see or store it.
const KEY = 'vm.rehearsal-mode';
const legacyKey = 'vm.rh';

/** Only a mode marker survives navigation. Remove credentials left by a pre-session tab without using them. */
export function take(loc, store, hist) {
  const u = new URL(loc.href);
  const enter = u.hash === '#rehearsal' || u.hash === '#rehearsal-login';
  const oldLink = /^[A-Za-z0-9_-]{24,128}$/.test(u.searchParams.get('rehearsal') || '');
  let mode = enter || oldLink;
  try {
    mode ||= store?.getItem(KEY) === '1' || !!store?.getItem(legacyKey);
    store?.removeItem(legacyKey);
    if (mode) store?.setItem(KEY, '1');
  } catch { /* storage may be disabled */ }
  if (enter || oldLink) {
    if (enter) u.hash = '';
    if (oldLink) u.searchParams.delete('rehearsal');
    hist.replaceState(hist.state, '', u.pathname + u.search + u.hash);
  }
  return !!mode;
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

// The operator opens /token/var#rehearsal-login. The form is absent on every public reader route.
function showLogin(doc) {
  const dialog = doc.createElement('dialog'), form = doc.createElement('form');
  const label = doc.createElement('label'), input = doc.createElement('input'), submit = doc.createElement('button');
  label.textContent = 'Rehearsal access key ';
  input.type = 'password'; input.name = 'key'; input.required = true; input.maxLength = 128; input.autocomplete = 'off';
  submit.type = 'submit'; submit.textContent = 'Sign in';
  label.append(input); form.append(label, submit);
  // The public site's form-action remains 'none'. Only its existing same-origin fetch policy is used.
  form.method = 'dialog'; form.autocomplete = 'off';
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const body = new URLSearchParams({ key: input.value }); input.value = ''; submit.disabled = true;
    try {
      const response = await fetch('/live/rehearsal/session', { method: 'POST', body, credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
      if (response.status === 204) { location.replace('/token/var#rehearsal'); location.reload(); return; }
    } catch { /* show the same retry for an unavailable session */ }
    submit.disabled = false; input.setCustomValidity('Rehearsal access is unavailable.'); input.reportValidity();
  });
  input.addEventListener('input', () => input.setCustomValidity(''));
  dialog.append(form); doc.body.append(dialog); dialog.showModal();
}

const browser = typeof location !== 'undefined' && typeof history !== 'undefined';
const asking = browser && location.hash === '#rehearsal-login';
const storage = () => { try { return sessionStorage; } catch { return null; } };
export const REHEARSAL = browser && take(location, storage(), history);
if (REHEARSAL && typeof document !== 'undefined') {
  mark(document);
  if (asking) showLogin(document);
}
