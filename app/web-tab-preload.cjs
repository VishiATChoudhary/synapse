// Runs in every page (and frame) of Synapse Browser, isolated from the page's own scripts. It never reads a saved
// secret on its own: it tells the browser which kind of field you are in (a login, a card) so the bar over the page
// can offer what fits, fills one in when you press Fill there, and mentions a sign-in form you sent so the browser
// can offer to save it.
const { ipcRenderer } = require('electron');

const visible = (e) => { const r = e.getBoundingClientRect(); if (r.width < 2 || r.height < 2) return false; const s = getComputedStyle(e); return s.visibility !== 'hidden' && s.display !== 'none' && !e.disabled; };
const words = (e) => [e.name, e.id, e.getAttribute('autocomplete'), e.getAttribute('placeholder'), e.getAttribute('aria-label'), e.getAttribute('data-elements-stable-field-name')].filter(Boolean).join(' ').toLowerCase();
const isText = (e) => e instanceof HTMLInputElement && ['text', 'email', 'tel', ''].includes((e.getAttribute('type') || '').toLowerCase());
const CARD = /\bcc-number\b|card.?number|cardnumber|\bccnum|credit.?card|\bpan\b/;
const CARD_ANY = /\bcc-|card|cvc|cvv|csc|expir|exp-?date|security.?code/;
const USER = /user|email|e-mail|login|account|identifier|phone/;

const scope = (e) => e.form || e.closest('form') || document;
const passwordsIn = (root) => [...root.querySelectorAll('input[type=password]')].filter(visible);
function usernameFor(pw) {
  const root = scope(pw);
  const inputs = [...root.querySelectorAll('input')].filter((e) => visible(e) && isText(e));
  const before = inputs.filter((e) => e.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING);
  return before.reverse().find((e) => /username|email/.test(e.getAttribute('autocomplete') || '') || USER.test(words(e))) || before[0] || null;
}
function kindOf(e) {
  if (!(e instanceof HTMLInputElement) && !(e instanceof HTMLSelectElement)) return null;
  const w = words(e), type = (e.getAttribute('type') || '').toLowerCase();
  if (CARD.test(w) || (/cc-/.test(e.getAttribute('autocomplete') || ''))) return 'card';
  if (type === 'password') return /\bcc-csc|cvc|cvv/.test(w) ? 'card' : 'login';
  if (isText(e)) {
    if (/username|webauthn/.test(e.getAttribute('autocomplete') || '')) return 'login';
    if (USER.test(w) && (passwordsIn(scope(e)).length || /login|signin|sign-in|auth|account/.test(location.href.toLowerCase()))) return 'login';
  }
  return null;
}

document.addEventListener('focusin', (ev) => {
  const e = ev.target, kind = kindOf(e);
  if (kind) ipcRenderer.send('web:field', { kind });
}, true);

// ---- filling
const setValue = (e, v) => {
  if (!e) return;
  e.focus();
  if (e instanceof HTMLSelectElement) {
    const want = String(v), opt = [...e.options].find((o) => o.value === want || o.value === want.padStart(2, '0') || o.text.trim() === want || o.text.trim() === want.padStart(2, '0') || (want.length === 4 && (o.value === want.slice(2) || o.text.trim() === want.slice(2))));
    if (opt) e.value = opt.value;
  } else {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(e, v);
    e.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: String(v) }));
  }
  e.dispatchEvent(new Event('change', { bubbles: true }));
  e.blur?.();
};
function fillLogin({ username, password }) {
  const active = document.activeElement;
  const pw = (active?.type === 'password' ? active : null) || passwordsIn(active ? scope(active) : document)[0] || passwordsIn(document)[0] || null;
  let user = pw ? usernameFor(pw) : null;
  if (!user && active && isText(active)) user = active; // a username-first page (Google, Microsoft): only that field
  if (user && username) setValue(user, username);
  if (pw && password) setValue(pw, password);
}
function fillCard(c) {
  const fields = [...document.querySelectorAll('input, select')].filter((e) => visible(e) && CARD_ANY.test(words(e) + ' ' + (e.getAttribute('autocomplete') || '')));
  const pick = (re) => fields.find((e) => re.test(e.getAttribute('autocomplete') || '') ) || fields.find((e) => re.test(words(e)));
  const mm = String(c.month || '').padStart(2, '0'), yyyy = String(c.year || ''), yy = yyyy.slice(-2);
  setValue(pick(/cc-number|card.?number|cardnumber|ccnum/), c.number);
  const name = pick(/cc-name|name.?on.?card|card.?holder|cardname|holder/); if (name && c.name) setValue(name, c.name);
  const exp = pick(/cc-exp(?!-)|exp-?date|expiry(?!.?(month|year))|expiration(?!.?(month|year))|\bmm.?\/.?yy/);
  if (exp && c.month) {
    const hint = `${exp.getAttribute('placeholder') || ''} ${exp.getAttribute('maxlength') || ''}`;
    setValue(exp, /yyyy|7/.test(hint.toLowerCase()) ? `${mm}/${yyyy}` : `${mm}/${yy}`);
  } else if (c.month) {
    const m = pick(/cc-exp-month|exp.?month|month|\bmm\b/), y = pick(/cc-exp-year|exp.?year|year|\byy/);
    if (m) setValue(m, m instanceof HTMLSelectElement ? String(c.month) : mm);
    if (y) setValue(y, y instanceof HTMLSelectElement || (y.getAttribute('maxlength') || '4') === '4' ? yyyy : yy);
  }
  const cvc = pick(/cc-csc|cvc|cvv|csc|security.?code/); if (cvc && c.cvc) setValue(cvc, c.cvc);
}
ipcRenderer.on('web:fill', (_e, msg) => {
  if (msg?.kind === 'login') fillLogin(msg);
  else if (msg?.kind === 'card') fillCard(msg);
});

// ---- a sign-in sent: offer to save it (once per page and login)
let lastSent = '';
function sent(root) {
  const pw = passwordsIn(root).find((e) => e.value && !/new-password/.test(e.getAttribute('autocomplete') || '') ) || passwordsIn(root).find((e) => e.value);
  if (!pw || /\bcc-csc|cvc|cvv/.test(words(pw))) return;
  const user = usernameFor(pw)?.value || '';
  const key = `${user}\u0000${pw.value}`;
  if (key === lastSent) return;
  lastSent = key;
  ipcRenderer.send('web:submitted', { username: user, password: pw.value });
}
document.addEventListener('submit', (ev) => sent(ev.target instanceof HTMLFormElement ? ev.target : document), true);
document.addEventListener('click', (ev) => {
  const b = ev.target instanceof Element ? ev.target.closest('button, input[type=submit], [role=button]') : null;
  if (b) setTimeout(() => sent(scope(b)), 0);
}, true);
document.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && ev.target instanceof HTMLInputElement && ev.target.type === 'password') sent(scope(ev.target)); }, true);
