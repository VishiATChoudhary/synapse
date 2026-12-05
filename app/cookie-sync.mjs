// One set of sign-ins for both browsers: the agents' browser (the panel, agent-browser.mjs) and Synapse Browser
// (web.mjs) keep their cookies in separate sessions, so a site you signed in to in one was signed out in the other,
// and a page popped out of the panel lost its sign-in on the next tab. Every cookie set or removed in one is now
// copied to the other, and at launch each gets the cookies it is missing from the other.
import { session as electronSession } from 'electron';

const keyOf = (c) => `${c.domain}|${c.path}|${c.name}`;
const urlOf = (c) => `${c.secure ? 'https' : 'http'}://${String(c.domain || '').replace(/^\./, '')}${c.path || '/'}`;
function details(c) {
  const d = { url: urlOf(c), name: c.name, value: c.value, path: c.path || '/', secure: !!c.secure, httpOnly: !!c.httpOnly };
  if (c.sameSite && c.sameSite !== 'unspecified') d.sameSite = c.sameSite;
  if (!c.hostOnly && c.domain && !c.name.startsWith('__Host-')) d.domain = c.domain;
  if (!c.session && c.expirationDate) d.expirationDate = c.expirationDate;
  return d;
}

export function syncCookies(partitionA, partitionB) {
  const a = electronSession.fromPartition(partitionA), b = electronSession.fromPartition(partitionB);
  // what this module itself just wrote, so the copy is not copied back (and back again)
  const echo = new Map(); // `${side}|${key}` -> value written, or null for a removal
  const copy = async (to, side, c, removed) => {
    const k = `${side}|${keyOf(c)}`;
    echo.set(k, removed ? null : c.value);
    setTimeout(() => { if (echo.get(k) === (removed ? null : c.value)) echo.delete(k); }, 5000);
    try {
      if (removed) await to.cookies.remove(urlOf(c), c.name);
      else await to.cookies.set(details(c));
    } catch { echo.delete(k); }
  };
  const watch = (from, to, fromSide, toSide) => from.cookies.on('changed', (_e, c, cause, removed) => {
    const k = `${fromSide}|${keyOf(c)}`;
    if (echo.has(k) && echo.get(k) === (removed ? null : c.value)) { echo.delete(k); return; } // our own copy arriving
    if (removed && cause !== 'explicit') return; // an overwrite is followed by the new value; expiry happens on both sides
    copy(to, toSide, c, removed);
  });
  watch(a, b, 'a', 'b');
  watch(b, a, 'b', 'a');
  // at launch: each side gets what it is missing, a few hundred at a time so the app stays responsive
  (async () => {
    const [ca, cb] = await Promise.all([a.cookies.get({}), b.cookies.get({})]).catch(() => [[], []]);
    const inA = new Set(ca.map(keyOf)), inB = new Set(cb.map(keyOf));
    const toB = ca.filter((c) => !inB.has(keyOf(c))), toA = cb.filter((c) => !inA.has(keyOf(c)));
    for (const [list, to, side] of [[toB, b, 'b'], [toA, a, 'a']]) {
      for (let i = 0; i < list.length; i += 200) await Promise.all(list.slice(i, i + 200).map((c) => copy(to, side, c, false)));
    }
  })().catch(() => {});
}
