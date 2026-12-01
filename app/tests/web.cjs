// Synapse Browser end to end, in its own Electron run with a throwaway profile: a local site with a login form and a
// card form; checks the offer bar, Fill, the save-password question, tabs, sleep, and takes screenshots.
//   electron tests/web.cjs [out-dir]
const { app, BrowserWindow, webContents } = require('electron');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const OUT = process.argv.find((a) => a.startsWith('--out='))?.slice(6) || fs.mkdtempSync(path.join(os.tmpdir(), 'web-test-'));
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'web-data-'));
app.setPath('userData', path.join(DATA, 'ud'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, extra = '') => { results.push([ok, name]); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? `  (${extra})` : ''}`); };

const PAGES = {
  '/login': `<!doctype html><title>Sign in · Test</title><style>body{font:16px system-ui;padding:60px;max-width:420px;margin:auto}input{display:block;width:100%;margin:8px 0 16px;padding:10px}</style>
    <h1>Sign in</h1><form id=f onsubmit="event.preventDefault();document.title='sent'"><label>Email<input id=u name=email type=email autocomplete=username></label><label>Password<input id=p name=password type=password></label><button>Sign in</button></form>`,
  '/pay': `<!doctype html><title>Checkout · Test</title><style>body{font:16px system-ui;padding:60px;max-width:420px;margin:auto}input,select{display:block;width:100%;margin:8px 0 16px;padding:10px}</style>
    <h1>Pay</h1><form><input id=num autocomplete=cc-number placeholder="Card number"><input id=name autocomplete=cc-name placeholder="Name on card"><input id=exp autocomplete=cc-exp placeholder="MM/YY"><input id=cvc autocomplete=cc-csc placeholder="CVC"></form>`,
  '/': `<!doctype html><title>Home · Test</title><body style="font:16px system-ui;padding:60px"><h1>Hello</h1><p>A page.</p>`,
};

process.on('unhandledRejection', (e) => { console.log('ERROR', e?.stack || e); app.exit(2); });
setTimeout(() => { console.log('TIMEOUT'); app.exit(3); }, 60000);
app.whenReady().then(async () => {
  const server = http.createServer((req, res) => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(PAGES[req.url] || PAGES['/']); }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const saved = [];
  const signIns = {
    loginsFor: (url) => (new URL(url).hostname === '127.0.0.1' ? [{ base: 'L1', user: 'me@example.com' }] : []),
    secret: () => ({ username: 'me@example.com', password: 'hunter2' }),
    add: (l) => saved.push(l),
  };
  const cards = { list: () => [{ id: 'C1', brand: 'Visa', last4: '4242', month: 8, year: 2029, name: 'Ada L' }], secret: () => ({ number: '4242424242424242', cvc: '123', name: 'Ada L', month: 8, year: 2029 }) };
  const { createWeb } = await import(path.join(__dirname, '..', 'web.mjs'));
  const web = createWeb({ root: path.join(__dirname, '..'), dataDir: DATA, signIns, cards, settings: () => ({ adblock: process.env.WEB_ADBLOCK === '1', theme: process.env.WEB_THEME || 'system' }) });

  web.open(`${base}/login`);
  await wait(2500);
  const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('web.html'));
  check('window opens', !!win);
  const ui = (js) => win.webContents.executeJavaScript(js);
  const pageWc = () => webContents.getAllWebContents().find((w) => w.getURL().startsWith(base) && w !== win.webContents && w.getURL().includes(lastPath));
  let lastPath = '/login';
  const page = (js) => { win.focus(); pageWc().focus(); return pageWc().executeJavaScript(js); };
  const shot = async (name) => {
    const b = win.getContentBounds();
    await new Promise((r) => require('node:child_process').execFile('/usr/sbin/screencapture', ['-x', '-o', `-R${b.x},${b.y},${b.width},${b.height}`, path.join(OUT, `${name}.png`)], () => r()));
  };
  check('tab listed in sidebar', (await ui(`document.querySelectorAll('#tabs .tab').length`)) === 1);
  check('address shows host', /127\.0\.0\.1/.test(await ui(`document.getElementById('addr').value`)));
  await shot('1-login');

  // login: focus the email field -> the bar offers the saved login -> Fill
  await page(`document.getElementById('u').focus()`);
  await wait(400);
  const offer = await ui(`document.getElementById('offer').textContent`);
  check('login offered', /saved login for 127\.0\.0\.1/.test(offer) && offer.includes('me@example.com'), offer);
  await shot('2-login-offer');
  await ui(`document.querySelector('#offer button.go').click()`);
  await wait(400);
  const filled = await page(`[document.getElementById('u').value, document.getElementById('p').value]`);
  check('login filled', filled[0] === 'me@example.com' && filled[1] === 'hunter2', JSON.stringify(filled));

  // a new password typed and sent -> offer to save it
  await page(`document.getElementById('p').value = 'n3w-secret'; document.querySelector('#f button').click()`);
  await wait(400);
  const ask = await ui(`document.getElementById('offer').textContent`);
  check('save offered for a changed password', /Update the saved password|Save the password/.test(ask), ask);
  await ui(`[...document.querySelectorAll('#offer button')].find((b) => b.textContent.trim() === 'Save').click()`);
  await wait(200);
  check('password saved', saved.length === 1 && saved[0].password === 'n3w-secret' && saved[0].site === '127.0.0.1');

  // a second tab with a card form
  await ui(`window.web.act('new-tab', { url: '${base}/pay' })`);
  lastPath = '/pay';
  await wait(1500);
  check('two tabs', (await ui(`document.querySelectorAll('#tabs .tab').length`)) === 2);
  await page(`document.getElementById('num').focus()`);
  await wait(400);
  const cardOffer = await ui(`document.getElementById('offer').textContent`);
  check('card offered', /Visa •••• 4242/.test(cardOffer), cardOffer);
  await shot('3-card-offer');
  await ui(`document.querySelector('#offer button.go').click()`);
  await wait(400);
  const card = await page(`['num','name','exp','cvc'].map((id) => document.getElementById(id).value)`);
  check('card filled', card.join('|') === '4242424242424242|Ada L|08/29|123', card.join('|'));
  await shot('4-card-filled');

  // the first tab goes to sleep, then wakes when opened
  const ids = await ui(`window.web.state().then((s) => s.tabs.map((t) => t.id))`);
  await ui(`window.web.act('sleep-tab', { tab: '${ids[0]}' })`);
  await wait(300);
  check('tab sleeps', await ui(`window.web.state().then((s) => s.tabs[0].asleep)`));
  await ui(`window.web.act('select-tab', { tab: '${ids[0]}' })`);
  lastPath = '/login';
  await wait(1200);
  check('tab wakes', !(await ui(`window.web.state().then((s) => s.tabs[0].asleep)`)) && !!pageWc());

  // new empty tab: the start screen
  await ui(`window.web.act('new-tab')`);
  await wait(600);
  check('start screen on a new tab', await ui(`document.getElementById('start').classList.contains('on')`));
  await shot('5-start');
  await ui(`window.web.act('sidebar')`);
  await ui(`window.web.act('select-tab', { tab: '${ids[1]}' })`);
  await wait(600);
  await shot('6-collapsed');
  await ui(`window.web.act('sidebar')`);

  const failed = results.filter(([ok]) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed · screenshots in ${OUT}`);
  web.flush();
  server.close();
  app.exit(failed ? 1 : 0);
});
