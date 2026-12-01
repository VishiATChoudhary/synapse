// Records Synapse Browser's motion as frames (the window's own UI): new tabs, switching, closing, the sidebar,
// the new-tab page. electron tests/web-motion.cjs --out=DIR ; then ffmpeg makes a video of DIR/f%04d.png
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const OUT = process.argv.find((a) => a.startsWith('--out='))?.slice(6);
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'web-motion-'));
app.setPath('userData', path.join(DATA, 'ud'));
setTimeout(() => app.exit(3), 90000);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
app.whenReady().then(async () => {
  const pages = ['Linear', 'GitHub', 'Figma', 'Notion', 'Stripe'];
  const server = http.createServer((q, r) => { r.setHeader('content-type', 'text/html; charset=utf-8'); const n = decodeURIComponent(q.url.slice(1)) || 'Home'; r.end(`<title>${n}</title><body style="margin:0;font:15px system-ui;background:#fff"><div style="padding:60px"><h1 style="font-size:40px">${n}</h1><p>A page.</p></div>`); }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}/`;
  const { createWeb } = await import(path.join(__dirname, '..', 'web.mjs'));
  const web = createWeb({ root: path.join(__dirname, '..'), dataDir: DATA, signIns: { loginsFor: (u) => (u.includes('Stripe') ? [{ base: 'L', user: 'ada@lovelace.dev' }] : []), secret: () => ({ username: 'ada@lovelace.dev', password: 'x' }), add() {} }, cards: { list: () => [] }, settings: () => ({ adblock: false, theme: process.env.WEB_THEME || 'dark' }) });
  web.open(base + pages[0]);
  await wait(1500);
  const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('web.html'));
  win.setSize(1180, 760);
  const ui = (js) => win.webContents.executeJavaScript(js);
  let n = 0, recording = false;
  const rec = async (ms) => { const end = Date.now() + ms; while (Date.now() < end) { const t = Date.now(); const img = await win.webContents.capturePage(); fs.writeFileSync(path.join(OUT, `f${String(n++).padStart(4, '0')}.png`), img.toPNG()); await wait(Math.max(0, 33 - (Date.now() - t))); } };
  await wait(500);
  for (const p of pages.slice(1)) { const r = rec(700); await ui(`window.web.act('new-tab', { url: '${base + p}' })`); await r; }
  const ids = await ui(`window.web.state().then((s) => s.tabs.map((t) => t.id))`);
  for (const id of [ids[0], ids[3], ids[1]]) { const r = rec(600); await ui(`window.web.act('select-tab', { tab: '${id}' })`); await r; }
  { const r = rec(700); await ui(`document.querySelector('.tab[data-id="${ids[2]}"] .x').click()`); await r; }
  { const r = rec(800); await ui(`window.web.act('sidebar')`); await r; }
  { const r = rec(800); await ui(`window.web.act('sidebar')`); await r; }
  { const r = rec(1100); await ui(`window.web.act('new-tab')`); await r; }
  await rec(400);
  console.log('frames', n);
  server.close(); app.exit(0);
});
