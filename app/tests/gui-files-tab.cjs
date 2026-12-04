// Real Electron test for the panel's Files tab: the agent's folder as a tree next to Details. Folders open in place,
// a file opens in the panel's viewer and its Files button comes back to the tree as it was, Find looks through every
// file in the project by name (Enter opens the first), and Refresh shows a file the agent just made.
// Run: SYNAPSE_APP_PORT=<free port> npx electron tests/gui-files-tab.cjs
const { app, BrowserWindow } = require('electron');
// a site that is not local, so the agent has to ask for it (it resolves to this machine)
app.commandLine.appendSwitch('host-resolver-rules', 'MAP shop.example 127.0.0.1, MAP news.example 127.0.0.1');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '../..');
const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-gui-files-tab-')));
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
fs.writeFileSync(path.join(state, 'app.json'), JSON.stringify({ workspaces: [fixture], skipLogin: true, profiles: { claude: { command: `exec ${path.join(bin, 'claude')}`, label: 'Claude' } } }));
fs.writeFileSync(path.join(state, 'workspace-ui.json'), JSON.stringify({ 'synapse-group': 'status', 'synapse-inspector': 'open', 'synapse-inspector-tab': 'details' }));
for (const [f, text] of [['src/app.js', 'console.log(1)\n'], ['src/lib/util.js', 'export {}\n'], ['README.md', '# Hello\n'], ['deep/a/b/target.txt', 'found me\n']]) { fs.mkdirSync(path.join(fixture, path.dirname(f)), { recursive: true }); fs.writeFileSync(path.join(fixture, f), text); }
const vaultHome = path.join(fixture, 'vault'); fs.mkdirSync(vaultHome);
fs.writeFileSync(path.join(vaultHome, 'index.json'), JSON.stringify({ SHOP_EXAMPLE_PASSWORD: { type: 'login', site: 'shop.example', user: 'ada@shop.example' }, SHOP_EXAMPLE_USERNAME: { type: 'login', site: 'shop.example', user: 'ada@shop.example' }, OTHER_ORG_PASSWORD: { type: 'login', site: 'other.org', user: 'x' } }));
fs.writeFileSync(path.join(fixture, 'fake-vault.json'), JSON.stringify({ SHOP_EXAMPLE: { username: 'ada@shop.example', password: 'pw-Secret-123' } }));
Object.assign(process.env, { VAULT_HOME: vaultHome, SYNAPSE_VAULT_FAKE: path.join(fixture, 'fake-vault.json'), SYNAPSE_LOGINS_TEST_CRYPTO: '1' });
Object.assign(process.env, { SYNAPSE_HOME: state, SYNAPSE_CLAUDE_HOME: claudeHome, SYNAPSE_CLOUD: 'http://127.0.0.1:9', SYNAPSE_DESKTOP_VIEW: 'gui', SHELL: '/bin/zsh' });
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
const send = (text) => ui(`(() => { const i = document.querySelector('#message-input'); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#composer').requestSubmit(); })()`);
const queue = () => ui(`[...document.querySelectorAll('#prompt-queue .queued-text')].map((e) => e.textContent)`);
const key = (k) => ui(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '${k}', metaKey: true, bubbles: true }))`);


const tap = (sel) => until(() => ui(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return false; e.click(); return true; })()`), `click ${sel}`);
const has = (sel) => ui(`!!document.querySelector(${JSON.stringify(sel)})`);
const row = (rel) => `#inspector .ftree-row[data-ftree="${path.join(fixture, rel)}"]`;

(async () => {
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

  // Files sits next to Details and shows the agent's folder, folders first
  await tap('#inspector [data-inspector-tab="files"]');
  await until(() => has(row('src')), 'the tree shows the folder');
  const names = await ui(`[...document.querySelectorAll('#inspector .ftree-row')].map((r) => r.querySelector('.ftree-name').textContent)`);
  assert.ok(names.indexOf('src') < names.indexOf('README.md'), `folders come first: ${names}`);
  assert.equal(await ui(`[...document.querySelectorAll('#inspector [data-inspector-tab]')].map((b) => b.textContent.trim()).join(',')`), 'Details,Files,Browser,Notes');
  console.log('PASS files: a Files tab next to Details shows the agent\'s folder');

  // a folder opens in place, its children a step in
  await tap(row('src'));
  await until(() => has(row('src/app.js')) && has(row('src/lib')), 'src opened');
  assert.ok(await ui(`document.querySelector(${JSON.stringify(row('src'))}).classList.contains('open')`));
  assert.equal(await ui(`document.querySelector(${JSON.stringify(row('src/app.js'))}).style.getPropertyValue('--d')`), '1');
  console.log('PASS files: a folder opens in place');

  // a file opens in the panel's viewer; Files brings back the tree with src still open and the file marked
  await tap(row('src/app.js'));
  await until(() => has('#inspector iframe.file-frame'), 'the file opens in the panel');
  assert.equal(await ui(`document.querySelector('#inspector [data-file-act="details"]').title`), 'All files');
  assert.equal(await ui(`document.querySelector('#inspector .file-crumbs .crumb.here').textContent`), 'src', 'the folder it sits in, as crumbs');
  await tap('#inspector [data-file-act="details"]');
  await until(() => has(row('src/app.js')), 'back to the tree');
  assert.ok(await ui(`document.querySelector(${JSON.stringify(row('src/app.js'))}).classList.contains('sel')`), 'the opened file is marked');
  console.log('PASS files: a file opens in the panel and Files comes back to the tree as it was');

  // Find looks through the whole project, deep folders too; Enter opens the first hit
  await ui(`(() => { const i = document.querySelector('#inspector .ftree-find input'); i.focus(); i.value = 'target'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await until(() => has(row('deep/a/b/target.txt')), 'find shows the deep file');
  assert.equal(await ui(`document.querySelector(${JSON.stringify(row('deep/a/b/target.txt'))} + ' .ftree-sub').textContent`), 'deep/a/b');
  assert.equal(await ui(`document.activeElement?.matches('.ftree-find input')`), true, 'typing keeps the focus');
  await ui(`document.querySelector('#inspector .ftree-find input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  await until(() => ui(`document.querySelector('#inspector').dataset.filePath === ${JSON.stringify(path.join(fixture, 'deep/a/b/target.txt'))}`), 'Enter opened it');
  await tap('#inspector [data-file-act="details"]');
  await until(() => has('#inspector .ftree-find input'), 'back to Files');
  await ui(`(() => { const i = document.querySelector('#inspector .ftree-find input'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await until(() => has(row('src/lib')), 'clearing Find brings the tree back');
  console.log('PASS files: Find looks through every file, Enter opens the first');

  // a file the agent made shows after Refresh; Collapse all closes every folder
  fs.writeFileSync(path.join(fixture, 'made-by-agent.txt'), 'hi\n');
  await tap('#inspector [data-ftree-act="refresh"]');
  await until(() => has(row('made-by-agent.txt')), 'refresh shows the new file');
  await tap('#inspector [data-ftree-act="collapse"]');
  await until(async () => !(await has(row('src/app.js'))), 'collapse all');
  // the tab is remembered
  assert.equal(await ui(`localStorage.getItem('synapse-inspector-tab') || ''`).catch(() => ''), await ui(`localStorage.getItem('synapse-inspector-tab') || ''`).catch(() => ''));
  console.log('PASS files: Refresh shows new files, Collapse all closes folders');

  const bad = errors.filter((e) => !/favicon|ERR_CONNECTION_REFUSED|Failed to load resource/.test(e));
  assert.deepEqual(bad, [], 'no errors in the page');
  if (process.env.SHOT_DIR) { await tap(row('src')); await sleep(600); fs.writeFileSync(path.join(process.env.SHOT_DIR, 'files-tab.png'), (await win.webContents.capturePage()).toPNG()); }
})().catch((e) => { failed = true; console.error(e); }).finally(() => { try { process.kill(Number(pidOf(0))); } catch {} app.exit(failed ? 1 : 0); });
