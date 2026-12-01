// Payment cards for Synapse's browser: kept in ~/.synapse/cards.json (readable by you only), the number and the
// security code encrypted with Electron's safeStorage, whose key lives in the macOS Keychain. Only the browser's
// own fill (after you click Fill on a card form) ever decrypts one; agents have no way to list or read them.
import crypto from 'node:crypto';
import fs from 'node:fs';

const brandOf = (n) => /^4/.test(n) ? 'Visa' : /^(5[1-5]|2[2-7])/.test(n) ? 'Mastercard' : /^3[47]/.test(n) ? 'Amex' : /^6(011|5)/.test(n) ? 'Discover' : /^35/.test(n) ? 'JCB' : 'Card';

export function createCards({ file, safeStorage }) {
  const read = () => { try { const d = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(d.cards) ? d.cards : []; } catch { return []; } };
  const write = (cards) => fs.writeFileSync(file, JSON.stringify({ cards }, null, 2), { mode: 0o600 });
  const enc = (t) => safeStorage.encryptString(String(t)).toString('base64');
  const dec = (b) => safeStorage.decryptString(Buffer.from(b, 'base64'));
  const shown = (c) => ({ id: c.id, brand: c.brand, last4: c.last4, name: c.name, month: c.month, year: c.year, nickname: c.nickname || '', hasCvc: !!c.cvc });

  const list = () => read().map(shown);
  // add many at once (an import): the same number replaces the card it matches
  function addMany(items) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('This Mac cannot encrypt right now (is the Keychain locked?).');
    const cards = read();
    let added = 0;
    for (const it of items) {
      const number = String(it.number || '').replace(/\D/g, '');
      if (number.length < 12 || number.length > 19) continue;
      const fingerprint = crypto.createHash('sha256').update(number).digest('hex').slice(0, 16);
      const card = { id: cards.find((c) => c.fingerprint === fingerprint)?.id || crypto.randomBytes(6).toString('hex'), fingerprint, brand: brandOf(number), last4: number.slice(-4),
        name: String(it.name || '').slice(0, 120), month: Number(it.month) || 0, year: Number(it.year) || 0, nickname: String(it.nickname || '').slice(0, 60), num: enc(number), ...(it.cvc ? { cvc: enc(it.cvc) } : {}) };
      const i = cards.findIndex((c) => c.fingerprint === fingerprint);
      if (i >= 0) cards[i] = card; else { cards.push(card); added++; }
    }
    write(cards);
    return added;
  }
  function remove(id) { write(read().filter((c) => c.id !== id)); }
  function secret(id) {
    const c = read().find((x) => x.id === id);
    if (!c) throw new Error('No such card.');
    return { number: dec(c.num), cvc: c.cvc ? dec(c.cvc) : '', name: c.name, month: c.month, year: c.year };
  }
  return { list, addMany, remove, secret };
}
