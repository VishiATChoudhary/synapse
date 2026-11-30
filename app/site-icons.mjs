// Logos for Settings rows (connectors, vault logins, plugins): a site's own icon, or a GitHub owner's picture.
// Fetched here, straight from the site (no third-party favicon service, so the list of sites in your vault goes
// nowhere else), kept on disk as a data URL for a week; a miss is kept a day so a site without one is not asked again.
import fs from 'node:fs';
import path from 'node:path';

const WEEK = 7 * 86400_000, DAY = 86400_000, MAX = 256 * 1024;
const HOST = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const OWNER = /^[a-z0-9](?:[a-z0-9-]{0,38})$/i;

async function get(url, ms = 5000) {
  const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(ms), headers: { 'user-agent': 'Mozilla/5.0 (Macintosh) Synapse', accept: '*/*' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res;
}
async function image(url) {
  const res = await get(url);
  const type = (res.headers.get('content-type') || '').split(';')[0].trim();
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length || buf.length > MAX) throw new Error('no image');
  // some servers send icons as octet-stream; trust the bytes then
  const kind = /^image\//.test(type) ? type
    : buf[0] === 0x89 && buf[1] === 0x50 ? 'image/png' : buf[0] === 0 && buf[1] === 0 && buf[2] === 1 ? 'image/x-icon'
    : buf.subarray(0, 200).toString().includes('<svg') ? 'image/svg+xml' : '';
  if (!kind || kind === 'image/svg+xml' && !/<svg/i.test(buf.toString())) throw new Error('no image');
  return `data:${kind};base64,${buf.toString('base64')}`;
}
// the page's own icon links, the biggest first (apple-touch-icon is usually a clean square), then /favicon.ico
async function fromSite(host) {
  const tries = [];
  try {
    const res = await get(`https://${host}/`);
    const base = res.url, html = (await res.text()).slice(0, 300_000);
    const links = [...html.matchAll(/<link\b[^>]*>/gi)].map((m) => m[0]).filter((t) => /rel\s*=\s*["']?[^"'>]*icon/i.test(t));
    const score = (t) => (/apple-touch/i.test(t) ? 1000 : 0) + (Number(t.match(/sizes\s*=\s*["']?(\d+)/i)?.[1]) || (/\.svg/i.test(t) ? 512 : 16));
    for (const t of links.sort((a, b) => score(b) - score(a))) {
      const href = t.match(/href\s*=\s*["']([^"']+)["']/i)?.[1] || t.match(/href\s*=\s*([^\s>]+)/i)?.[1];
      if (href && !href.startsWith('data:')) try { tries.push(new URL(href.replace(/&amp;/g, '&'), base).href); } catch {}
    }
    tries.push(new URL('/favicon.ico', base).href);
  } catch {}
  tries.push(`https://${host}/favicon.ico`);
  for (const u of [...new Set(tries)].slice(0, 5)) { try { return await image(u); } catch {} }
  return null;
}

export function createSiteIcons(dir) {
  const file = path.join(dir, 'site-icons.json');
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch {}
  let saveTimer = null;
  const save = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => { try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, JSON.stringify(cache)); } catch {} }, 500); };
  const pending = new Map();
  // a few at a time: the plugins list alone asks for dozens at once
  let running = 0; const queue = [];
  const limited = (fn) => new Promise((ok) => { queue.push(() => fn().then(ok, () => ok(null))); pump(); });
  const pump = () => { while (running < 6 && queue.length) { running++; queue.shift()().finally(() => { running--; pump(); }); } };
  async function resolve(key) {
    if (key.startsWith('gh:')) {
      const owner = key.slice(3);
      if (!OWNER.test(owner)) return null;
      try { return await image(`https://github.com/${owner}.png?size=64`); } catch { return null; }
    }
    let host = key.slice(5).toLowerCase().replace(/^www\./, '');
    if (!HOST.test(host)) return null;
    // mcp.linear.app or api.example.com: the service's own site has the logo
    const parts = host.split('.');
    const hosts = [host];
    if (parts.length > 2) hosts.push(parts.slice(-2).join('.'));
    for (const h of hosts) { const got = await fromSite(h); if (got) return got; }
    return null;
  }
  // key: "site:<host>" or "gh:<owner>"; resolves to a data URL or null
  return function icon(key) {
    key = String(key || '');
    if (!/^(site|gh):/.test(key)) return Promise.resolve(null);
    const hit = cache[key];
    if (hit && Date.now() - hit.at < (hit.data ? WEEK : DAY)) return Promise.resolve(hit.data);
    if (!pending.has(key)) pending.set(key, limited(() => resolve(key)).then((data) => { cache[key] = { data, at: Date.now() }; save(); return data; }, () => null).finally(() => pending.delete(key)));
    return pending.get(key);
  };
}
