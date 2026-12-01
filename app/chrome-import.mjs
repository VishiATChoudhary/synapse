// Bring what Chrome (or another Chromium browser) holds on this Mac into Synapse's browser: passwords, payment cards
// and cookies. Every Chromium browser on macOS encrypts these the same way: AES-128-CBC with a key stretched from a
// passphrase it keeps in the macOS Keychain ("Chrome Safe Storage"). macOS asks you once before handing that
// passphrase to Synapse; after that it is arithmetic. Each database is copied before it is read, so a running Chrome
// never sees its files locked. Nothing is written anywhere by this module: the caller decides where things go
// (passwords into logins.mjs, cards into cards.mjs, cookies into the browser's session), and nothing is logged.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SUPPORT = () => path.join(os.homedir(), 'Library', 'Application Support');
// name, folder under Application Support, Keychain service and account
export const SOURCES = [
  ['Chrome', 'Google/Chrome', 'Chrome Safe Storage', 'Chrome'],
  ['Arc', 'Arc/User Data', 'Arc Safe Storage', 'Arc'],
  ['Brave', 'BraveSoftware/Brave-Browser', 'Brave Safe Storage', 'Brave'],
  ['Edge', 'Microsoft Edge', 'Microsoft Edge Safe Storage', 'Microsoft Edge'],
  ['Dia', 'Dia/User Data', 'Dia Safe Storage', 'Dia'],
  ['Comet', 'Comet', 'Comet Safe Storage', 'Comet'],
  ['Vivaldi', 'Vivaldi', 'Vivaldi Safe Storage', 'Vivaldi'],
  ['Chromium', 'Chromium', 'Chromium Safe Storage', 'Chromium'],
].map(([name, folder, service, account]) => ({ name, folder, service, account }));

const rootOf = (src) => path.join(SUPPORT(), src.folder);

// Every installed browser and its profiles, with the name you gave each one (Local State), and how much is in it.
export function sources() {
  if (process.platform !== 'darwin') return [];
  const out = [];
  for (const src of SOURCES) {
    const root = rootOf(src);
    if (!fs.existsSync(root)) continue;
    let names = {};
    try { names = JSON.parse(fs.readFileSync(path.join(root, 'Local State'), 'utf8'))?.profile?.info_cache || {}; } catch {}
    let dirs = [];
    try { dirs = fs.readdirSync(root).filter((d) => d === 'Default' || /^Profile \d+$/.test(d)); } catch {}
    const profiles = dirs.filter((d) => ['Login Data', 'Web Data', 'Cookies'].some((f) => fs.existsSync(path.join(root, d, f))))
      .map((d) => {
        const info = names[d] || {};
        const label = [info.name, info.user_name].filter(Boolean).join(' · ') || d;
        return { id: d, label, counts: counts(path.join(root, d)) };
      })
      .sort((a, b) => (a.id === 'Default' ? -1 : b.id === 'Default' ? 1 : parseInt(a.id.slice(8)) - parseInt(b.id.slice(8))));
    if (profiles.length) out.push({ name: src.name, profiles });
  }
  return out;
}

// read a live database through a private copy (with its write-ahead log, so recent changes are in it)
function withCopy(file, fn) {
  if (!fs.existsSync(file)) return fn(null);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-import-'));
  try {
    fs.chmodSync(dir, 0o700);
    const copy = path.join(dir, 'db');
    fs.copyFileSync(file, copy);
    for (const ext of ['-wal', '-shm']) if (fs.existsSync(file + ext)) fs.copyFileSync(file + ext, copy + ext);
    const db = new DatabaseSync(copy, { readOnly: true });
    try { return fn(db); } finally { db.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const one = (db, sql) => { try { return db.prepare(sql).get(); } catch { return null; } };
const all = (db, sql) => { try { return db.prepare(sql).all(); } catch { return []; } };

function counts(dir) {
  const n = (file, sql) => { try { return withCopy(path.join(dir, file), (db) => (db ? Number(Object.values(one(db, sql) || { n: 0 })[0]) || 0 : 0)); } catch { return 0; } };
  return {
    passwords: n('Login Data', "SELECT count(*) FROM logins WHERE blacklisted_by_user = 0 AND length(password_value) > 0 AND origin_url LIKE 'http%'"),
    cards: n('Web Data', 'SELECT count(*) FROM credit_cards'),
    cookies: n('Cookies', 'SELECT count(*) FROM cookies'),
  };
}

// ---- the key
function passphrase(src) {
  return new Promise((resolve, reject) => {
    // -w prints only the secret; macOS shows its own "allow access" dialog the first time
    execFile('/usr/bin/security', ['find-generic-password', '-w', '-s', src.service, '-a', src.account], { timeout: 120_000 }, (err, stdout) => {
      if (err) return reject(new Error(`macOS did not hand over ${src.name}'s key. Choose Allow (or Always Allow) when it asks.`));
      resolve(stdout.replace(/\n$/, ''));
    });
  });
}
const stretch = (pass) => crypto.pbkdf2Sync(Buffer.from(pass, 'utf8'), 'saltysalt', 1003, 16, 'sha1');

// "v10" + AES-128-CBC with an IV of sixteen spaces. Newer databases put a SHA-256 of the domain (cookies, version 24
// and up) or of the site (some passwords) in front of the value: `skip` drops those 32 bytes.
function unwrap(blob, key, skip = 0) {
  if (!blob || blob.length < 4) return null;
  const buf = Buffer.from(blob);
  if (buf.subarray(0, 3).toString() !== 'v10') return null;
  try {
    const d = crypto.createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
    const plain = Buffer.concat([d.update(buf.subarray(3)), d.final()]);
    return plain.subarray(skip);
  } catch { return null; }
}

// ---- what is read
const CHROME_EPOCH = 11644473600; // seconds from 1601 (Chrome's clock) to 1970
const fromChromeTime = (us) => { const s = Number(us) / 1e6 - CHROME_EPOCH; return s > 0 ? s : 0; };

function passwords(dir, key) {
  return withCopy(path.join(dir, 'Login Data'), (db) => {
    if (!db) return [];
    const out = [];
    for (const r of all(db, 'SELECT origin_url, username_value, password_value FROM logins WHERE blacklisted_by_user = 0')) {
      let url; try { url = new URL(r.origin_url); } catch { continue; }
      if (!/^https?:$/.test(url.protocol) || !r.password_value?.length) continue;
      const plain = unwrap(r.password_value, key);
      if (!plain) continue;
      // some builds prefix the password with 32 bytes of hash: valid UTF-8 without them is the password
      let pw = plain.toString('utf8');
      if (pw.includes('�') && plain.length > 32) pw = plain.subarray(32).toString('utf8');
      if (!pw || pw.includes('�')) continue;
      out.push({ site: url.hostname.replace(/^www\./, ''), username: r.username_value || '', password: pw });
    }
    return out;
  });
}

function cards(dir, key) {
  return withCopy(path.join(dir, 'Web Data'), (db) => {
    if (!db) return [];
    const cvcs = new Map(all(db, 'SELECT guid, value_encrypted FROM local_stored_cvc').map((r) => [r.guid, r.value_encrypted]));
    const out = [];
    for (const r of all(db, 'SELECT guid, name_on_card, expiration_month, expiration_year, card_number_encrypted, nickname FROM credit_cards')) {
      const num = unwrap(r.card_number_encrypted, key)?.toString('utf8').replace(/\D/g, '');
      if (!num || num.length < 12 || num.length > 19) continue;
      const cvcBlob = cvcs.get(r.guid);
      const cvc = cvcBlob ? unwrap(typeof cvcBlob === 'string' ? Buffer.from(cvcBlob, 'latin1') : cvcBlob, key)?.toString('utf8').replace(/\D/g, '') : '';
      out.push({ name: r.name_on_card || '', number: num, month: Number(r.expiration_month) || 0, year: Number(r.expiration_year) || 0, nickname: r.nickname || '', cvc: cvc && cvc.length <= 4 ? cvc : '' });
    }
    return out;
  });
}

const SAME_SITE = { '-1': 'unspecified', 0: 'no_restriction', 1: 'lax', 2: 'strict' };
function cookies(dir, key) {
  return withCopy(path.join(dir, 'Cookies'), (db) => {
    if (!db) return [];
    const version = Number(one(db, "SELECT value FROM meta WHERE key = 'version'")?.value || 0);
    const now = Date.now() / 1000, out = [];
    for (const r of all(db, 'SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite, has_expires FROM cookies')) {
      const expires = r.has_expires ? fromChromeTime(r.expires_utc) : 0;
      if (r.has_expires && expires && expires < now) continue;
      let value = r.value;
      if (!value && r.encrypted_value?.length) {
        const plain = unwrap(r.encrypted_value, key, version >= 24 ? 32 : 0);
        if (!plain) continue;
        value = plain.toString('utf8');
      }
      if (value == null) continue;
      out.push({ domain: r.host_key, name: r.name, value, path: r.path || '/', secure: !!r.is_secure, httpOnly: !!r.is_httponly, sameSite: SAME_SITE[String(r.samesite)] || 'unspecified', expirationDate: expires || undefined });
    }
    return out;
  });
}

// Read what you asked for from one profile. `what` is any of passwords, cards, cookies.
export async function read(browser, profile, what = {}) {
  const src = SOURCES.find((s) => s.name === browser);
  if (!src) throw new Error(`Unknown browser ${browser}.`);
  if (!/^(Default|Profile \d+)$/.test(profile)) throw new Error('Unknown profile.');
  const dir = path.join(rootOf(src), profile);
  if (!fs.existsSync(dir)) throw new Error(`${browser} has no profile ${profile} on this Mac.`);
  const key = stretch(await passphrase(src));
  return {
    passwords: what.passwords ? passwords(dir, key) : [],
    cards: what.cards ? cards(dir, key) : [],
    cookies: what.cookies ? cookies(dir, key) : [],
  };
}
