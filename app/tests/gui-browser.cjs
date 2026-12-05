// Real Electron test for the agent browser: an agent opens a site (you allow it in the panel first), reads the
// page, clicks and types; you watch it in the agent's panel, take over and hand back, pop it out into its own
// window and dock it back next to the agent. Signing in with a vault login (a stand-in vault, not the Keychain):
// you approve, the page gets the password, the agent never does.
// Run: SYNAPSE_APP_PORT=<free port> npx electron tests/gui-browser.cjs
const { app, BrowserWindow } = require('electron');
// a site that is not local, so the agent has to ask for it (it resolves to this machine)
app.commandLine.appendSwitch('host-resolver-rules', 'MAP shop.example 127.0.0.1, MAP news.example 127.0.0.1, MAP pay.example 127.0.0.1');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '../..');
const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-gui-browser-')));
const state = path.join(fixture, 'state'), bin = path.join(fixture, 'bin'), claudeHome = path.join(fixture, 'claude'), ctl = path.join(fixture, 'ctl');
for (const d of [state, bin, ctl, path.join(claudeHome, 'sessions')]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
let slot = 0; for (;; slot++) { try { fs.writeFileSync(path.join(${JSON.stringify(ctl)}, 'slot-' + slot), String(process.pid), { flag: 'wx' }); break; } catch {} }
const file = path.join(${JSON.stringify(path.join(claudeHome, 'sessions'))}, process.pid + '.json');
const control = path.join(${JSON.stringify(ctl)}, 'state-' + slot);
let status = '';
const tick = () => {
  let want = 'busy'; try { want = fs.readFileSync(control, 'utf8').trim() || 'busy'; } catch {}
  if (want !== status) { status = want; fs.writeFileSync(file, JSON.stringify({ sessionId: 'stand-in-' + process.pid, pid: process.pid, cwd: process.cwd(), status, startedAt: Date.now(), updatedAt: Date.now() })); }
  process.stdout.write('agent ' + slot + ' working ' + Date.now() + '\\r\\n');
};
process.stdin.setRawMode?.(true); process.stdin.resume();
process.stdin.on('data', (d) => fs.appendFileSync(path.join(${JSON.stringify(ctl)}, 'typed-' + slot), d.toString()));
tick(); setInterval(tick, 250);
`);
fs.chmodSync(path.join(bin, 'claude'), 0o755);
fs.writeFileSync(path.join(state, 'app.json'), JSON.stringify({ workspaces: [fixture], browserAskSites: true, skipLogin: true, profiles: { claude: { command: `exec ${path.join(bin, 'claude')}`, label: 'Claude' } } }));
fs.writeFileSync(path.join(state, 'workspace-ui.json'), JSON.stringify({ 'synapse-group': 'status' }));
const vaultHome = path.join(fixture, 'vault'); fs.mkdirSync(vaultHome);
fs.writeFileSync(path.join(vaultHome, 'index.json'), JSON.stringify({ SHOP_EXAMPLE_PASSWORD: { type: 'login', site: 'shop.example', user: 'ada@shop.example' }, SHOP_EXAMPLE_USERNAME: { type: 'login', site: 'shop.example', user: 'ada@shop.example' }, OTHER_ORG_PASSWORD: { type: 'login', site: 'other.org', user: 'x' } }));
fs.writeFileSync(path.join(fixture, 'fake-vault.json'), JSON.stringify({ SHOP_EXAMPLE: { username: 'ada@shop.example', password: 'pw-Secret-123' } }));
Object.assign(process.env, { VAULT_HOME: vaultHome, SYNAPSE_VAULT_FAKE: path.join(fixture, 'fake-vault.json'), SYNAPSE_LOGINS_TEST_CRYPTO: '1' });
const home = path.join(fixture, 'home'); fs.mkdirSync(home, { recursive: true });
Object.assign(process.env, { HOME: home, SYNAPSE_HOME: state, SYNAPSE_CLAUDE_HOME: claudeHome, SYNAPSE_CLOUD: 'http://127.0.0.1:9', SYNAPSE_DESKTOP_VIEW: 'gui', SHELL: '/bin/zsh' });
for (const key of Object.keys(process.env)) if (key.startsWith('SYNAPSE_SHOT') || key === 'SYNAPSE_DEBUG' || key === 'SYNAPSE_DEMO') delete process.env[key];
process.chdir(fixture);
app.setPath('userData', path.join(fixture, 'electron'));
let win, gui, failed = false;
const errors = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, label, ms = 30000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (await Promise.resolve().then(check).catch(() => false)) return; await sleep(100); }
  throw new Error(`Timed out: ${label}`);
}
// the GUI frame is looked up on each call (a reload replaces it), and a call to a frame going away gives up
const ui = (code) => { const f = win.webContents.mainFrame.frames.find((x) => x.url.includes('?desktop=1')) || gui; return Promise.race([f.executeJavaScript(code, true), sleep(3000).then(() => { throw new Error('frame did not answer'); })]); };
const native = (code) => win.webContents.executeJavaScript(code, true);
const pidOf = (slot) => fs.readFileSync(path.join(ctl, `slot-${slot}`), 'utf8').trim();
const set = (slot, status) => fs.writeFileSync(path.join(ctl, `state-${slot}`), status);

const typed = () => { try { return fs.readFileSync(path.join(ctl, 'typed-0'), 'utf8'); } catch { return ''; } };
const typedText = typed;
const send = (text) => ui(`(() => { const i = document.querySelector('#message-input'); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#composer').requestSubmit(); })()`);
const queue = () => ui(`[...document.querySelectorAll('#prompt-queue .queued-text')].map((e) => e.textContent)`);
const key = (k) => ui(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '${k}', metaKey: true, bubbles: true }))`);


const site = http.createServer((req, res) => {
  if (req.url.startsWith('/file.txt')) { res.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="report.txt"' }); return res.end('the report'); }
  res.writeHead(200, { 'content-type': 'text/html' });
  if (req.url.startsWith('/closes')) return res.end(`<!doctype html><title>Done</title><p>Signed in, closing</p><script>setTimeout(() => window.close(), 300)</script>`);
  if (req.url.startsWith('/frame')) return res.end(`<!doctype html><p id="fo">frame idle</p><button onclick="document.getElementById('fo').textContent = 'frame paid'">Pay</button><input id="card" placeholder="Card number" oninput="document.getElementById('fo').textContent = 'card ' + this.value">`);
  if (req.url.startsWith('/kit')) return res.end(`<!doctype html><title>Kit</title><style>#menu { display: none } #hov:hover #menu { display: block } .card { cursor: pointer; padding: 6px }</style>
    <p id="out">ready</p><p id="keys">no keys</p>
    <button onclick="document.getElementById('out').textContent = confirm('Delete it?') ? 'deleted' : 'kept'">Delete</button>
    <button onclick="alert('Saved!'); document.getElementById('out').textContent = 'after alert'">Save</button>
    <button onclick="document.getElementById('out').textContent = 'hi ' + prompt('Your name?')">Greet</button>
    <div class="card" onclickx="1" id="card1">Plain card</div>
    <script>document.getElementById('card1').addEventListener('click', () => document.getElementById('out').textContent = 'card clicked')</script>
    <shop-widget></shop-widget>
    <script>customElements.define('shop-widget', class extends HTMLElement { connectedCallback() { const r = this.attachShadow({ mode: 'open' }); r.innerHTML = '<button>Shadow buy</button><span>Shadow text here</span>'; r.querySelector('button').onclick = () => document.getElementById('out').textContent = 'shadow bought'; } });</script>
    <div id="hov">Account<div id="menu"><a href="#settings" onclick="document.getElementById('out').textContent = 'settings opened'">Settings</a></div></div>
    <input id="up" type="file" multiple onchange="document.getElementById('out').textContent = 'files ' + [...this.files].map((f) => f.name).join(',')">
    <button id="upbtn" onclick="document.getElementById('up').click()">Attach</button>
    <a href="/file.txt">Get report</a>
    <a href="/pick" target="_blank">Open picker</a>
    <button onclick="setTimeout(() => { const p = document.createElement('p'); p.textContent = 'Ready now'; document.body.appendChild(p); }, 1200)">Load later</button>
    <input id="kin" placeholder="Keys here" onkeydown="if (event.metaKey || event.shiftKey || event.ctrlKey) document.getElementById('keys').textContent = (event.metaKey ? 'Meta+' : '') + (event.ctrlKey ? 'Control+' : '') + (event.shiftKey ? 'Shift+' : '') + event.key">
    <div id="src" draggable="true" ondragstart="event.dataTransfer.setData('text/plain', 'box')" style="width:60px;height:30px;background:#cde">Box</div>
    <div id="dst" ondragover="event.preventDefault()" ondrop="event.preventDefault(); document.getElementById('out').textContent = 'dropped ' + event.dataTransfer.getData('text/plain')" style="width:120px;height:40px;background:#eee">Drop here</div>
    <iframe src="http://pay.example:${site.address().port}/frame" style="width:300px;height:90px"></iframe>
    <div style="height:2000px">${'filler words '.repeat(800)}</div><p>the needle is here</p>`);
  if (req.url.startsWith('/pick')) return res.end(`<!doctype html><title>Pick</title><p id="out">none</p>
    <label for="size">Size</label><select id="size" onchange="document.getElementById('out').textContent = 'size ' + this.value"><option value="">Choose</option><option value="s">Small</option><option value="l">Large</option></select>
    <button id="color" aria-haspopup="listbox" aria-expanded="false" onclick="const l = document.getElementById('list'); l.hidden = !l.hidden; this.setAttribute('aria-expanded', String(!l.hidden))">Color</button>
    <ul id="list" role="listbox" hidden><li role="option" onclick="document.getElementById('out').textContent = 'color red'; this.parentNode.hidden = true">Red</li><li role="option" onclick="document.getElementById('out').textContent = 'color green'; this.parentNode.hidden = true">Green</li></ul>`);
  if (req.url.startsWith('/login')) return res.end(`<!doctype html><title>Sign in</title><h1 id="h">Sign in</h1>
    <form onsubmit="event.preventDefault(); window.got = { u: this.email.value, p: this.password.value }; document.getElementById('h').textContent = 'Welcome ' + this.email.value"><input type="email" name="email" autocomplete="username"><input type="password" name="password"></form>`);
  res.end(`<!doctype html><title>Test shop</title><h1 id="h">Welcome</h1>
    <button onclick="document.getElementById('h').textContent = 'Clicked'">Buy now</button>
    <form onsubmit="event.preventDefault(); document.getElementById('h').textContent = 'Searched ' + this.q.value"><input name="q" placeholder="Search"></form>`);
});
const act = async (action, args = {}) => {
  const at = JSON.parse(fs.readFileSync(path.join(state, 'agent-browser.json'), 'utf8'));
  const r = await fetch(`http://127.0.0.1:${at.port}/act`, { method: 'POST', headers: { authorization: `Bearer ${at.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ agent: agentKey, action, args }) });
  return r.json();
};
let agentKey;
const views = (w) => w.contentView.children.length;
// click once it is there (the panel redraws now and then)
const tap = (sel) => until(() => ui(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return false; e.click(); return true; })()`), `click ${sel}`);
// SHOT_DIR=<dir>: also save what it looks like
const shot = async (w, name) => { if (process.env.SHOT_DIR) { await sleep(700); fs.writeFileSync(path.join(process.env.SHOT_DIR, `browser-${name}.png`), (await w.webContents.capturePage()).toPNG()); } };

(async () => {
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const url = `http://shop.example:${site.address().port}/`;
  await import(pathToFileURL(path.join(root, 'app/main.mjs')));
  await until(async () => { win = BrowserWindow.getAllWindows()[0]; return win; }, 'app window');
  win.setBounds({ width: 1500, height: 950 }); win.show();
  win.webContents.on('console-message', (e) => { if (e.level === 'error') errors.push(e.message); });
  await until(async () => { gui = win.webContents.mainFrame.frames.find((f) => f.url.includes('?desktop=1')); return gui; }, 'GUI frame');
  await until(() => native(`[...document.querySelectorAll('#launch .launch-item')].some((b) => b.textContent.trim() === 'Claude')`), 'Claude launcher');
  await native(`[...document.querySelectorAll('#launch .launch-item')].find((b) => b.textContent.trim() === 'Claude').click()`);
  await until(() => fs.existsSync(path.join(ctl, 'slot-0')), 'agent started');
  set(0, 'idle');
  await until(() => ui(`!!document.querySelector('#project-list .session-row[data-agent^="desktop-"]') && location.hash.includes('desktop-')`).catch(() => false), 'agent selected', 20000);
  const { listAgents } = await import(pathToFileURL(path.join(root, 'lib.mjs')));
  await until(() => { agentKey = listAgents().find((x) => String(x.pid) === pidOf(0))?.id; return agentKey; }, 'agent id');
  // the app matches its session to the agent's own id (a second or so)
  await until(() => ui(`document.body.dataset.browserAgent`).then((k) => k === agentKey), 'session matched to its agent', 60000);
  assert.ok(fs.existsSync(path.join(state, 'agent-browser.json')), 'the endpoint is written');
  assert.equal(fs.statSync(path.join(state, 'agent-browser.json')).mode & 0o777, 0o600, 'readable by you only');

  // a wrong token is refused
  const at = JSON.parse(fs.readFileSync(path.join(state, 'agent-browser.json'), 'utf8'));
  assert.equal((await fetch(`http://127.0.0.1:${at.port}/act`, { method: 'POST', headers: { authorization: 'Bearer nope' }, body: '{}' })).status, 403);

  // the panel is on Details; an agent opening a page switches it to the Browser tab (on by default)
  await ui(`(() => { const b = document.getElementById('context-toggle'); if (b.getAttribute('aria-expanded') !== 'true') b.click(); })()`);
  await tap('[data-inspector-tab="details"]');
  await until(() => ui(`!!document.querySelector('.watch-section, .inspector-section') && !document.querySelector('.browser-pane')`), 'on Details');
  await act('open', { url: `http://127.0.0.1:${site.address().port}/` }); // local: no question
  await until(() => ui(`!!document.querySelector('.browser-pane')`), 'switched to the Browser tab by itself');
  // turned off in Settings: it stays where it is
  await native(`synapse.settings.set({ showBrowser: false })`);
  await tap('[data-inspector-tab="details"]');
  await until(() => ui(`!document.querySelector('.browser-pane')`), 'back on Details');
  await act('open', { url: `http://127.0.0.1:${site.address().port}/` });
  await sleep(1200);
  assert.equal(await ui(`!!document.querySelector('.browser-pane')`), false, 'stays on Details when turned off');
  await native(`synapse.settings.set({ showBrowser: true })`);
  await tap('[data-inspector-tab="browser"]');
  await until(() => ui(`!!document.querySelector('.browser-pane')`), 'browser tab');

  // the agent opens a site you have not allowed: it waits, the panel asks
  const opening = act('open', { url });
  await until(() => ui(`!!document.querySelector('.browser-ask')`), 'asked to allow the site');
  assert.match(await ui(`document.querySelector('.browser-ask').textContent`), /shop\.example/);
  await shot(win, 'ask');
  await tap('[data-browser-answer="once"]');
  const opened = await opening;
  assert.ok(!opened.error, opened.error);
  assert.equal(opened.value.title, 'Test shop');
  const buy = opened.value.elements.split('\n').find((l) => l.includes('Buy now')), search = opened.value.elements.split('\n').find((l) => l.includes('Search'));
  assert.ok(buy && search, opened.value.elements);

  // you see it: the page sits over the panel's browser area
  await until(() => views(win) === 1, 'page shown in the panel');
  const slot = await ui(`(() => { const r = document.getElementById('browser-slot').getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; })()`);
  const vb = win.contentView.children[0].getBounds();
  assert.ok(Math.abs(vb.width - slot.w) <= 2 && Math.abs(vb.height - slot.h) <= 2, `view ${JSON.stringify(vb)} on slot ${JSON.stringify(slot)}`);
  await until(() => ui(`/Test shop/.test(document.querySelector('.browser-tab.on')?.textContent || '')`), 'its tab in the panel');

  // zoomed in (View > Zoom In), the page still sits exactly on its area, not up and to the left of it and too small
  const where = async () => {
    const f = await win.webContents.executeJavaScript(`(() => { const r = [...document.querySelectorAll('iframe')].find((i) => i.src.includes('?desktop=1')).getBoundingClientRect(); return { x: r.left, y: r.top }; })()`);
    const r = await ui(`(() => { const r = document.getElementById('browser-slot').getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()`);
    const z = win.webContents.getZoomFactor();
    return { x: (f.x + r.x) * z, y: (f.y + r.y) * z, width: r.w * z, height: r.h * z };
  };
  const onSlot = async () => { const want = await where(), got = win.contentView.children[0]?.getBounds(); return got && ['x', 'y', 'width', 'height'].every((k) => Math.abs(got[k] - want[k]) <= 3); };
  const size = win.getBounds(); win.setBounds({ ...size, width: 1800, height: 1100 });
  win.webContents.setZoomFactor(1.25);
  await until(onSlot, 'zoomed in, the page sits on its area');
  win.webContents.setZoomFactor(1);
  await until(onSlot, 'zoom reset, the page sits on its area again');
  win.setBounds(size); await until(onSlot, 'back to its size');
  console.log('PASS zoom: the page follows the window zoom');

  // Allow covers the whole browser: another site opens without asking again
  const other = await act('open', { url: `http://news.example:${site.address().port}/` });
  assert.ok(!other.error, other.error);
  assert.equal(await ui(`!!document.querySelector('.browser-ask')`), false, 'no second question');
  await act('open', { url });

  // drag the panel's left edge: it widens, the page follows, the width is kept; Full size takes the chat's room
  const frameAt = await native(`(() => { const r = document.querySelector('#workspace-frame').getBoundingClientRect(); return { x: r.x, y: r.y }; })()`);
  const grip = await ui(`(() => { const g = document.getElementById('panel-grip'); if (g.hidden) return null; const r = g.getBoundingClientRect(); return { x: r.x, y: r.y + r.height / 2 }; })()`);
  assert.ok(grip, 'the panel has a grip');
  const widthBefore = await ui(`document.getElementById('inspector').getBoundingClientRect().width`);
  const gx = Math.round(frameAt.x + grip.x), gy = Math.round(frameAt.y + grip.y);
  // real mouse input through CDP (sendInputEvent does not reach the GUI's own frame)
  const dbg = win.webContents.debugger; if (!dbg.isAttached()) dbg.attach('1.3');
  const mouse = (type, x) => dbg.sendCommand('Input.dispatchMouseEvent', { type, x, y: gy, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
  await mouse('mousePressed', gx);
  for (let i = 1; i <= 10; i++) { await mouse('mouseMoved', gx - i * 15); await sleep(20); }
  await mouse('mouseReleased', gx - 150);
  dbg.detach();
  await until(async () => (await ui(`document.getElementById('inspector').getBoundingClientRect().width`)) > widthBefore + 120, 'the panel is wider');
  assert.ok(Number(await ui(`localStorage.getItem('synapse-panel-width')`)) > widthBefore + 120, 'the width is kept');
  await until(async () => { const s2 = await ui(`Math.round(document.getElementById('browser-slot').getBoundingClientRect().width)`); return views(win) === 1 && Math.abs(win.contentView.children[0].getBounds().width - s2) <= 2; }, 'the page follows the new width');
  await tap('[data-action="panel-full"]');
  await until(() => ui(`document.getElementById('thread-view').offsetWidth === 0 && document.getElementById('inspector').getBoundingClientRect().width > innerWidth - 400`), 'full size');
  await until(async () => views(win) === 1 && win.contentView.children[0].getBounds().width > 900, 'the page fills it');
  await shot(win, 'full');
  await tap('[data-action="panel-full"]');
  await until(() => ui(`document.getElementById('thread-view').offsetWidth > 0`), 'back to the side');
  await ui(`document.getElementById('panel-grip').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
  await until(() => ui(`!localStorage.getItem('synapse-panel-width')`), 'double-click resets the width');
  // the prompt hook learns which pages the agent has open
  await until(() => { try { return JSON.parse(fs.readFileSync(path.join(state, 'agent-browser-tabs.json'), 'utf8'))[agentKey]?.[0]?.url === url; } catch { return false; } }, 'open pages written for the hook');

  // click and type by number
  const clicked = await act('click', { ref: Number(buy.match(/\[(\d+)\]/)[1]) });
  assert.match(clicked.value.text, /Clicked/);
  const typed = await act('type', { ref: Number(search.match(/\[(\d+)\]/)[1]), text: 'shoes', submit: true });
  assert.match(typed.value.text, /Searched shoes/);
  const picture = await act('screenshot');
  assert.ok(picture.value.image.length > 1000, 'a screenshot');
  await shot(win, 'panel'); if (process.env.SHOT_DIR) fs.writeFileSync(path.join(process.env.SHOT_DIR, 'browser-page.png'), (await win.contentView.children[0].webContents.capturePage()).toPNG());

  // dropdowns: a native one lists its options and is picked with select (a click does not open the system menu);
  // one the page draws is opened and its choice clicked
  const pick = await act('open', { url: `http://shop.example:${site.address().port}/pick` });
  const sizeRef = Number(/\[(\d+)\] select "Size" value="Choose" options: "Choose" \| "Small" \| "Large"/.exec(pick.value.elements)?.[1]);
  assert.ok(sizeRef, `the select and its options in the read: ${pick.value.elements}`);
  assert.match((await act('click', { ref: sizeRef })).value.note, /use action "select"/);
  assert.match((await act('select', { ref: sizeRef, option: 'large' })).value.text, /size l/);
  const colorRef = Number(/\[(\d+)\] button "Color" collapsed/.exec(pick.value.elements)?.[1]);
  assert.ok(colorRef, `the page's dropdown in the read: ${pick.value.elements}`);
  assert.match((await act('select', { ref: colorRef, option: 'Green' })).value.text, /color green/);
  assert.match((await act('select', { ref: sizeRef, option: 'Huge' })).error || '', /No option "Huge"/);
  console.log('PASS dropdowns: native select by option, page-drawn dropdown opened and picked');
  await act('back');

  // everything else a page asks of the agent, on one page
  const kitUrl = `http://shop.example:${site.address().port}/kit`;
  let kit = await act('open', { url: kitUrl });
  const ref = (re, label) => { const m = re.exec(kit.value.elements); assert.ok(m, `${label} in the read: ${kit.value.elements}`); return Number(m[1]); };
  const outText = async () => (await act('read')).value.text;
  // pop-up boxes: answered OK (or cancel when asked), and reported
  let r = await act('click', { ref: ref(/\[(\d+)\] button "Delete"/, 'Delete') });
  assert.match(r.value.text, /deleted/); assert.match(r.value.dialogs.join(), /confirm: "Delete it\?" \(answered OK\)/);
  kit = await act('read');
  r = await act('click', { ref: ref(/\[(\d+)\] button "Delete"/, 'Delete'), dialog: 'dismiss' });
  assert.match(r.value.text, /kept/);
  kit = await act('read');
  r = await act('click', { ref: ref(/\[(\d+)\] button "Save"/, 'Save') });
  assert.match(r.value.text, /after alert/); assert.match(r.value.dialogs.join(), /alert: "Saved!"/);
  kit = await act('read');
  r = await act('click', { ref: ref(/\[(\d+)\] button "Greet"/, 'Greet'), answer: 'Ada' });
  assert.match(r.value.text, /hi Ada/);
  console.log('PASS pop-up boxes: confirm, alert and prompt answered and reported');
  // a div made clickable, a button inside a component's shadow root, an embedded frame from another site
  kit = await act('read');
  r = await act('click', { ref: ref(/\[(\d+)\] clickable "Plain card"/, 'clickable card') });
  assert.match(r.value.text, /card clicked/);
  kit = await act('read');
  assert.equal((await act('find', { text: 'Shadow text here' })).value.found, 1, 'text in a shadow root is found');
  kit = await act('read');
  r = await act('click', { ref: ref(/\[(\d+)\] button "Shadow buy"/, 'shadow button') });
  assert.match(r.value.text, /shadow bought/);
  kit = await act('read');
  assert.match(kit.value.elements, /inside a frame from pay\.example/);
  r = await act('click', { ref: ref(/\[(\d+)\] button "Pay"/, 'frame button') });
  assert.match(r.value.text, /frame paid/);
  kit = await act('read');
  r = await act('type', { ref: ref(/\[(\d+)\] text "Card number"/, 'frame field'), text: '4242' });
  assert.match(r.value.text, /card 4242/);
  console.log('PASS reach: clickable divs, shadow DOM and a cross-site frame');
  // hover opens a menu
  kit = await act('read');
  assert.doesNotMatch(kit.value.elements, /link "Settings"/);
  const hovAt = await win.contentView.children[0].webContents.executeJavaScript(`(() => { const e = document.getElementById('hov'); e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return { x: r.left + 20, y: r.top + 8 }; })()`);
  kit = await act('hover', hovAt);
  assert.match(kit.value.elements, /link "Settings"/);
  console.log('PASS hover: a menu that opens on hover');
  // keys held together
  kit = await act('read');
  await act('click', { ref: ref(/\[(\d+)\] text "Keys here"/, 'keys field') });
  r = await act('press', { key: 'Shift+Tab' });
  assert.match(r.value.text, /Shift\+Tab/);
  kit = await act('read');
  await act('click', { ref: ref(/\[(\d+)\] text "Keys here"/, 'keys field') });
  r = await act('press', { key: 'Meta+a' });
  assert.match(r.value.text, /Meta\+a/);
  assert.match((await act('press', { key: 'Hyper+a' })).error, /Unknown modifier/);
  console.log('PASS keys: Shift+Tab, Meta+A');
  // upload: into the field, through the button that opens it; never a key
  const up1 = path.join(fixture, 'photo.png'), up2 = path.join(fixture, 'notes.txt');
  fs.writeFileSync(up1, 'png'); fs.writeFileSync(up2, 'txt');
  kit = await act('read');
  r = await act('upload', { ref: ref(/\[(\d+)\] file .*upload/, 'file field'), files: [up1, up2] });
  assert.match(r.value.text, /files photo\.png,notes\.txt/);
  kit = await act('read');
  r = await act('upload', { ref: ref(/\[(\d+)\] button "Attach"/, 'attach button'), files: [up2] });
  assert.match(r.value.text, /files notes\.txt/);
  const key = path.join(home, '.ssh', 'id_ed25519'); assert.ok(key.startsWith(fixture + path.sep), 'the test only writes in its fixture'); fs.mkdirSync(path.dirname(key), { recursive: true }); fs.writeFileSync(key, 'secret');
  assert.match((await act('upload', { ref: ref(/\[(\d+)\] button "Attach"/, 'attach button'), files: [key] })).error, /never uploads/);
  console.log('PASS upload: a field and a button, keys refused');
  // a download lands in ~/Downloads/Synapse and is reported
  kit = await act('read');
  r = await act('click', { ref: ref(/\[(\d+)\] link "Get report"/, 'download link') });
  assert.equal(r.value.downloads?.[0]?.state, 'done', JSON.stringify(r.value.downloads));
  assert.equal(fs.readFileSync(r.value.downloads[0].file, 'utf8'), 'the report');
  assert.ok(r.value.downloads[0].file.startsWith(path.join(home, 'Downloads', 'Synapse')));
  assert.equal((await act('downloads')).value.downloads.length, 1);
  console.log('PASS download: saved in Downloads/Synapse and reported');
  // find and wait
  r = await act('find', { text: 'needle' });
  assert.equal(r.value.found, 1); assert.match(r.value.matches[0], /the needle is here/);
  kit = await act('read');
  await act('click', { ref: ref(/\[(\d+)\] button "Load later"/, 'Load later') });
  r = await act('wait', { text: 'Ready now', seconds: 5 });
  assert.equal(r.value.waited, 'done');
  r = await act('wait', { text: 'Never there', seconds: 0.5 });
  assert.match(r.value.waited, /timed out/);
  console.log('PASS find and wait');
  // drag and drop
  kit = await act('read');
  const dragAt = await win.contentView.children[0].webContents.executeJavaScript(`(() => { const a = document.getElementById('src'), b = document.getElementById('dst'); a.scrollIntoView({ block: 'center' }); const p = a.getBoundingClientRect(), q = b.getBoundingClientRect(); return { x: p.left + 20, y: p.top + 10, to_x: q.left + 30, to_y: q.top + 15 }; })()`);
  r = await act('drag', dragAt);
  assert.match(r.value.text, /dropped box/);
  console.log('PASS drag: HTML drag and drop');
  const cardAt = await win.contentView.children[0].webContents.executeJavaScript(`(() => { const e = document.getElementById('card1'); e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return { x: r.left + 20, y: r.top + 8 }; })()`);
  r = await act('click', cardAt);
  assert.match(r.value.text, /card clicked/);
  console.log('PASS click by position');
  // a link to a new window: the agent is on the new tab
  kit = await act('read');
  r = await act('click', { ref: ref(/\[(\d+)\] link "Open picker"/, 'new tab link') });
  assert.match(r.value.note || '', /opened a new tab/); assert.match(r.value.url, /\/pick/);
  await act('close_tab', { tab: r.value.tab });
  console.log('PASS new tab: the agent follows it');
  assert.doesNotMatch(await ui(`document.getElementById('toast').hidden ? '' : document.getElementById('toast').textContent`), /wants to open/, 'no toast for the agent you are looking at');

  // you take over: the agent waits; you hand back
  await until(() => ui(`!!document.querySelector('[data-browser="pause"]')`), 'take over button');
  await tap('[data-browser="pause"]');
  await until(async () => /taken over/.test((await act('read')).error || ''), 'agent waits while you have it');
  await until(() => ui(`!!document.querySelector('[data-browser="resume"]')`), 'hand back button');
  await tap('[data-browser="resume"]');
  await until(async () => !(await act('read')).error, 'agent can use it again');

  // Pop out: the page itself moves into Synapse Browser, your own browser window (web.mjs), and leaves the panel
  await tap('[data-browser="pop"]');
  await until(() => BrowserWindow.getAllWindows().some((w) => w.webContents.getURL().endsWith('web.html')), 'Synapse Browser opened');
  const popped = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('web.html'));
  await until(() => popped.webContents.executeJavaScript(`window.web.state().then((s) => s.url)`).then((u) => /^http:\/\/shop\.example/.test(u || '')), 'it shows the agent\'s page');
  await until(() => views(popped) === 1 && views(win) === 0, 'page moved: in Synapse Browser, gone from the panel');
  console.log('PASS Pop out moves the page into Synapse Browser');
  // the panel says where the page went, with a way back
  await until(() => ui(`!!document.querySelector('.browser-empty [data-browser="dock"]') && /Synapse Browser/.test(document.querySelector('.browser-empty').textContent)`), 'panel shows the page is popped out');
  await shot(win, 'panel-popped');
  console.log('PASS the panel shows the popped-out page and Back to the panel');
  // you browse it in Synapse Browser: address bar, back, forward
  const web = (code) => popped.webContents.executeJavaScript(code);
  const webUrl = () => web(`window.web.state().then((s) => s.url)`);
  const start = await webUrl();
  await web(`window.web.act('go', { text: ${JSON.stringify(url + 'pick')} })`);
  await until(async () => /\/pick$/.test(await webUrl()), 'navigates from the address bar');
  await until(() => web(`window.web.state().then((s) => s.canBack)`), 'can go back');
  await web(`window.web.act('back')`);
  await until(async () => (await webUrl()) === start, 'back');
  await until(() => web(`window.web.state().then((s) => s.canForward)`), 'can go forward');
  await web(`window.web.act('forward')`);
  await until(async () => /\/pick$/.test(await webUrl()), 'forward');
  console.log('PASS navigation in Synapse Browser: address, back, forward');
  // Back to the agent from Synapse Browser: the page goes back into the panel, the window (its only tab) closes
  await until(() => web(`!!document.querySelector('.to-agent.on') && /Back to/.test(document.querySelector('.to-agent.on').textContent)`), 'Back to the agent button');
  await shot(popped, 'popped-window');
  await web(`document.querySelector('.to-agent.on').click()`);
  await until(() => BrowserWindow.getAllWindows().length === 1 && views(win) === 1, 'page back in the panel');
  let back = await act('read');
  assert.ok(!back.error, back.error); assert.match(back.value.url, /\/pick$/);
  console.log('PASS Back to the agent: the page returns to the panel, the agent uses it again');
  // Pop out again; closing Synapse Browser also hands the page back
  await tap('[data-browser="pop"]');
  await until(() => BrowserWindow.getAllWindows().some((w) => w.webContents.getURL().endsWith('web.html')) && views(win) === 0, 'popped again');
  BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('web.html')).close();
  await until(() => BrowserWindow.getAllWindows().length === 1 && views(win) === 1, 'closing Synapse Browser returns the page');
  back = await act('read');
  assert.ok(!back.error, back.error);
  console.log('PASS closing Synapse Browser returns the page to the panel');
  // the Back to the panel button in the panel does the same
  await tap('[data-browser="pop"]');
  await until(() => views(win) === 0 && BrowserWindow.getAllWindows().length === 2, 'popped a third time');
  await tap('.browser-empty [data-browser="dock"]');
  await until(() => BrowserWindow.getAllWindows().length === 1 && views(win) === 1, 'Back to the panel from the panel');
  console.log('PASS Back to the panel from the panel');
  // Settings > Browser > Pop out opens in: a tab group named for the project (default) ...
  const webWins = () => BrowserWindow.getAllWindows().filter((w) => w.webContents.getURL().endsWith('web.html'));
  await tap('[data-browser="pop"]');
  await until(() => webWins().length === 1 && views(win) === 0, 'popped into Synapse Browser');
  const grouped = await webWins()[0].webContents.executeJavaScript(`window.web.state().then((s) => s.tabs.map((t) => t.group))`);
  assert.equal(grouped[0], path.basename(fixture), 'grouped under the project');
  await until(() => webWins()[0].webContents.executeJavaScript(`!!document.querySelector('.grp') && document.querySelector('.grp span').textContent`).then((t) => t === path.basename(fixture)), 'group heading');
  await shot(webWins()[0], 'tab-group');
  // tag the page (and its group) in the agent's chat: @ lists Synapse Browser, sending gives the agent the page
  await ui(`(() => { const i = document.querySelector('#message-input'); i.focus(); i.value = '@tab'; i.setSelectionRange(4, 4); i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await until(() => ui(`[...document.querySelectorAll('#mention-pop [data-mention-pick]')].some((b) => b.dataset.mentionPick.startsWith('tab-'))`), '@ lists the Synapse Browser tab');
  const groupHandle = await ui(`(() => { const i = document.querySelector('#message-input'); i.value = '@tabs'; i.setSelectionRange(5, 5); i.dispatchEvent(new Event('input', { bubbles: true })); return new Promise((r) => setTimeout(() => r([...document.querySelectorAll('#mention-pop [data-mention-pick]')].map((b) => b.dataset.mentionPick).find((h) => h.startsWith('tabs-'))), 400)); })()`);
  assert.ok(groupHandle, 'the tab group is listed');
  await shot(win, 'tag-tab');
  const sentAt = typedText().length;
  await send(`what is on @${groupHandle} ?`);
  await until(() => typedText().slice(sentAt).includes('[Pages from Synapse Browser the user tagged]') && /Pick \(http:\/\/shop\.example/.test(typedText().slice(sentAt)), 'the agent got the tagged pages');
  console.log('PASS tag a Synapse Browser tab group in the chat: the agent gets its pages');
  await tap('.browser-empty [data-browser="dock"]');
  await until(() => webWins().length === 0 && views(win) === 1, 'back');
  console.log('PASS Pop out into a tab group named for the project');
  // ... or a window of its own, next to Synapse Browser
  await native(`synapse.settings.set({ web: { popOut: 'window' } })`);
  await native(`synapse.web.open()`);
  await until(() => webWins().length === 1, 'Synapse Browser open');
  await tap('[data-browser="pop"]');
  await until(() => webWins().length === 2 && views(win) === 0, 'its own window');
  const urls = await Promise.all(webWins().map((w) => w.webContents.executeJavaScript(`window.web.state().then((s) => s.tabs.length === 1 ? s.url : '')`)));
  const own = webWins()[urls.findIndex((u) => /^http:\/\/shop\.example/.test(u))];
  assert.ok(own && urls.filter(Boolean).length === 1, 'the page is in the new window only');
  own.close();
  await until(() => webWins().length === 1 && views(win) === 1, 'closing it brings the page back');
  webWins()[0].close();
  await until(() => webWins().length === 0, 'Synapse Browser closed');
  await native(`synapse.settings.set({ web: { popOut: 'group' } })`);
  console.log('PASS Pop out into its own window (setting)');
  await act('close_tab', { tab: back.value.tab });
  await until(() => views(win) === 0, 'no tabs');
  // Pop out with no page (the agent has no tabs now): Synapse Browser too, never the old per-agent window
  await until(() => ui(`!!document.querySelector('[data-browser="pop"]')`), 'pop button with no tabs');
  await shot(win, 'panel-empty');
  await tap('[data-browser="pop"]');
  await until(() => BrowserWindow.getAllWindows().some((w) => w.webContents.getURL().endsWith('web.html')), 'Synapse Browser opened with no page');
  assert.ok(!BrowserWindow.getAllWindows().some((w) => /browser\.html/.test(w.webContents.getURL())), 'no old browser window');
  console.log('PASS Pop out with no tabs opens Synapse Browser');
  BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('web.html')).close();
  await until(() => BrowserWindow.getAllWindows().length === 1, 'Synapse Browser closed again');
  await act('open', { url });
  await until(() => views(win) === 1, 'the agent opens a page again');

  // a sheet over the GUI hides the page; switching to Details hides it too
  await tap('[data-inspector-tab="details"]');
  await until(() => views(win) === 0, 'hidden on Details');
  await tap('[data-inspector-tab="browser"]');
  await until(() => views(win) === 1, 'back on Browser');

  // always allow: a second agent call to the site does not ask
  const again = await act('new_tab', { url });
  assert.ok(!again.error, again.error);
  assert.equal(await ui(`document.querySelectorAll('.browser-tab').length`), 2);

  // sign in with the vault: the agent asks, you approve, the page gets the password, the agent does not
  await act('open', { url: `${url}login` });
  const listed = await act('logins');
  assert.deepEqual(listed.value.logins, ['ada@shop.example']);
  await until(() => ui(`!!document.getElementById('browser-vault')`), 'vault key button for this site');
  const signing = act('login');
  await until(() => ui(`!!document.querySelector('.browser-ask.login')`), 'asked to approve the sign-in');
  assert.match(await ui(`document.querySelector('.browser-ask.login').textContent`), /ada@shop\.example/);
  await shot(win, 'login-ask');
  await tap('.browser-ask.login [data-browser-answer="once"]');
  const signed = await signing;
  assert.ok(!signed.error, signed.error);
  assert.equal(signed.value.signedInAs, 'ada@shop.example');
  assert.match(signed.value.page.text, /Welcome ada@shop\.example/);
  const page = win.contentView.children[0].webContents;
  assert.deepEqual(await page.executeJavaScript('window.got'), { u: 'ada@shop.example', p: 'pw-Secret-123' }, 'the page got the login');
  assert.ok(!JSON.stringify(signed).includes('pw-Secret-123'), 'the agent never sees the password');
  assert.ok(!JSON.stringify(await act('read')).includes('pw-Secret-123'), 'not in what it reads either');
  await page.executeJavaScript(`document.querySelector('input[name=password]').type = 'text'`); // a show-password switch
  assert.ok(!JSON.stringify(await act('read')).includes('pw-Secret-123'), 'still hidden when the field shows as text');
  // a site with no saved login: told so
  await act('open', { url });
  // allowed once for this agent: a second sign-in does not ask again
  await act('open', { url: `${url}login` });
  const again2 = await act('login');
  assert.ok(!again2.error, again2.error);

  // a page that closes itself (a sign-in popup does): its tab goes away and nothing breaks
  const before = (await act('tabs')).value.tabs.length;
  await act('new_tab', { url: `${url}closes` });
  await until(async () => (await act('tabs')).value.tabs.length === before, 'the closed page left the tabs', 15000);
  await sleep(500);
  assert.ok(!(await act('read')).error, 'the browser still works');
  await until(() => ui(`document.querySelectorAll('.browser-tab').length`).then((n) => n === before), 'the panel lost the tab too');
  console.log('PASS a page that closes itself: its tab goes, nothing crashes');

  // a login added in Settings > Logins: listed with the vault's, signs in the same way, never stored or shown in clear
  await native(`document.querySelector('#desktop-settings')?.click()`);
  await until(() => native(`!!document.querySelector('[data-settings-pane="logins"]')`), 'settings open');
  await native(`document.querySelector('[data-settings-pane="logins"]').click()`);
  await until(() => native(`/Vault/.test(document.querySelector('.login-list')?.textContent || '')`), 'the vault login is listed');
  await native(`(() => { const [s, u, p] = document.querySelectorAll('.login-form input'); s.value = 'https://shop.example/login'; u.value = 'grace@shop.example'; p.value = 'pw-Grace-789'; document.querySelector('.login-form').requestSubmit(); })()`);
  await until(() => native(`/grace@shop\.example/.test(document.querySelector('.login-list').textContent)`), 'saved and listed');
  assert.equal(await native(`document.querySelector('.login-form input[type=password]').value`), '', 'the field is cleared');
  const stored = fs.readFileSync(path.join(state, 'logins.json'), 'utf8');
  assert.ok(stored.includes('shop.example') && !stored.includes('pw-Grace-789'), 'stored encrypted');
  if (process.env.SHOT_DIR) { await sleep(400); const d = win.webContents.debugger; d.attach('1.3'); fs.writeFileSync(path.join(process.env.SHOT_DIR, 'browser-logins.png'), Buffer.from((await d.sendCommand('Page.captureScreenshot', { format: 'png' })).data, 'base64')); d.detach(); }
  await native(`document.querySelector('.set-close').click()`);
  assert.deepEqual((await act('logins')).value.logins.sort(), ['ada@shop.example', 'grace@shop.example']);
  await act('open', { url: `${url}login` });
  const grace = act('login', { user: 'grace@shop.example' });
  await until(() => ui(`/grace@shop\\.example/.test(document.querySelector('.browser-ask.login')?.textContent || '')`), 'asked to approve the Settings login');
  await tap('.browser-ask.login [data-browser-answer="once"]');
  const graced = await grace;
  assert.ok(!graced.error, graced.error);
  assert.deepEqual(await page.executeJavaScript('window.got'), { u: 'grace@shop.example', p: 'pw-Grace-789' }, 'the page got the Settings login');
  assert.ok(!JSON.stringify(graced).includes('pw-Grace-789'), 'the agent never sees it');
  // removed from Settings: gone for the agent too
  await native(`document.querySelector('#desktop-settings').click()`);
  await until(() => native(`!!document.querySelector('[data-settings-pane="logins"]')`), 'settings again');
  await native(`document.querySelector('[data-settings-pane="logins"]').click()`);
  await until(() => native(`[...document.querySelectorAll('.login-row')].some((r) => /grace/.test(r.textContent) && r.querySelector('button'))`), 'its Remove button');
  await native(`[...document.querySelectorAll('.login-row')].find((r) => /grace/.test(r.textContent)).querySelector('button').click()`);
  await until(() => native(`!/grace/.test(document.querySelector('.login-list').textContent)`), 'removed');
  await native(`document.querySelector('.set-close').click()`);
  assert.deepEqual((await act('logins')).value.logins, ['ada@shop.example']);

  assert.doesNotMatch(await ui(`document.getElementById('toast').hidden ? '' : document.getElementById('toast').textContent`), /Could not save/, 'the panel tab is saved');
  assert.deepEqual(errors.filter((e) => !/favicon|ERR_/.test(e)), []);
  console.log('gui-browser: ok');
})().catch((e) => { failed = true; console.error(e); }).finally(() => { site.close(); app.exit(failed ? 1 : 0); });
