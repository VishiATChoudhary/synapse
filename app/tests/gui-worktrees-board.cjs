// Real Electron test: worktrees that work. The board shows each worktree's state, a merged idle one to clean up and
// two that change the same file; a new worktree is set up (ignored files copied, node_modules cloned, its own port,
// install and setup script) before it opens; removing one shows what would be lost and keeps its ignored files.
// Run: SYNAPSE_APP_PORT=<free port> ./node_modules/.bin/electron tests/gui-worktrees-board.cjs
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '../..');
const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-gui-wtboard-')));
const state = path.join(fixture, 'state'), home = path.join(fixture, 'home'), remote = path.join(fixture, 'remote.git'), repo = path.join(fixture, 'shop');
for (const d of [state, home]) fs.mkdirSync(d, { recursive: true });
const env = { ...process.env, HOME: home, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env }).trim();
const write = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
git(fixture, 'init', '-q', '--bare', '-b', 'main', remote);
git(fixture, 'clone', '-q', remote, repo);
write(path.join(repo, '.gitignore'), '.env*\nnode_modules/\n');
write(path.join(repo, 'a.js'), 'a\n');
write(path.join(repo, '.synapse/setup.sh'), 'echo "port=$PORT" > setup-ran.txt\n');
write(path.join(repo, '.synapse/worktrees.json'), JSON.stringify({ install: 'echo installed > installed.txt', portFrom: 46100 }));
git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'init'); git(repo, 'push', '-q', 'origin', 'HEAD:main'); git(repo, 'remote', 'set-head', 'origin', 'main');
write(path.join(repo, '.env'), 'DATABASE_URL=postgres://localhost/shop\nAPI_KEY=abc\n');
write(path.join(repo, 'node_modules/left-pad/index.js'), 'module.exports = 1;\n');
// two worktrees that change a.js, and one squash-merged into main
const wt = (name) => path.join(state, 'worktrees', 'shop', name);
for (const n of ['one', 'two', 'old']) git(repo, 'worktree', 'add', '-q', '-b', n, wt(n), 'origin/main');
write(path.join(wt('one'), 'a.js'), 'one\n'); git(wt('one'), 'commit', '-qam', 'one');
write(path.join(wt('two'), 'a.js'), 'two\n');
write(path.join(wt('old'), 'o.txt'), 'o\n'); git(wt('old'), 'add', '-A'); git(wt('old'), 'commit', '-qm', 'old', '--date=2026-01-01T00:00:00');
execFileSync('git', ['-C', wt('old'), 'commit', '--amend', '-q', '--no-edit'], { env: { ...env, GIT_COMMITTER_DATE: '2026-01-01T00:00:00' } });
git(repo, 'merge', '-q', '--squash', 'old'); git(repo, 'commit', '-qm', 'squash old'); git(repo, 'push', '-q', 'origin', 'HEAD:main');

fs.writeFileSync(path.join(state, 'app.json'), JSON.stringify({ workspaces: [repo, wt('one'), wt('two'), wt('old')], skipLogin: true, openWith: 'shell', profiles: { shell: { command: 'cat', label: 'Shell' } } }));
Object.assign(process.env, { HOME: home, SYNAPSE_HOME: state, SYNAPSE_CLOUD: 'http://127.0.0.1:9', SYNAPSE_DESKTOP_VIEW: 'gui', SHELL: '/bin/sh' });
for (const k of Object.keys(process.env)) if (k.startsWith('SYNAPSE_SHOT') || k === 'SYNAPSE_DEBUG' || k === 'SYNAPSE_DEMO') delete process.env[k];
process.chdir(repo);
app.setPath('userData', path.join(fixture, 'electron'));
let win, failed = false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, label, ms = 30000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (await Promise.resolve().then(check).catch(() => false)) return; await sleep(100); }
  throw new Error(`Timed out: ${label}`);
}
const js = (code) => win.webContents.executeJavaScript(code, true);
const ui = (code) => { const f = win.webContents.mainFrame.frames.find((x) => x.url.includes('?desktop=1')); return f.executeJavaScript(code, true); };
const desktop = (action, args) => ui(`parent.postMessage({ type: 'synapse:desktop-call', request: 't' + Math.random(), action: ${JSON.stringify(action)}, args: ${JSON.stringify(args)} }, '*')`);
const shot = async (name) => { if (process.env.WT_SHOTS) { await sleep(500); fs.writeFileSync(path.join(process.env.WT_SHOTS, `${name}.png`), (await win.webContents.capturePage()).toPNG()); } };
const rowText = () => js(`[...document.querySelectorAll('.wt-row:not(.wt-th)')].map((r) => r.textContent.replace(/\\s+/g, ' ').trim())`);

(async () => {
  await import(pathToFileURL(path.join(root, 'app/main.mjs')));
  await until(async () => { win = BrowserWindow.getAllWindows()[0]; return win; }, 'app window');
  win.setBounds({ width: 1500, height: 980 }); win.show();
  await until(() => win.webContents.mainFrame.frames.some((f) => f.url.includes('?desktop=1')), 'GUI frame');
  await until(() => ui(`!!document.querySelector('#new-model')`), 'GUI ready');

  // the board
  await desktop('worktree', { key: repo, board: true });
  await until(async () => (await rowText()).length === 4, 'four worktrees on the board');
  const rows = await rowText();
  assert.match(rows.find((r) => r.startsWith('one')), /clean.*1 not pushed|1 not pushed/);
  assert.match(rows.find((r) => r.startsWith('two')), /1 changed/);
  assert.match(rows.find((r) => r.startsWith('old')), /merged/);
  await until(() => js(`/Clean up 1/.test(document.querySelector('.wt-banner.info')?.textContent || '')`), 'merged idle one offered');
  assert.match(await js(`document.querySelector('.wt-banner.warn').textContent`), /a\.js.*one.*two|a\.js.*two.*one/);
  console.log('PASS board: state per worktree, a merged idle one to clean up, an overlap');
  await shot('board');
  assert.match(await js(`[...document.querySelectorAll('.wt-row')].find((r) => r.textContent.trim().startsWith('old')).querySelector('.wt-chip.merged')?.textContent || ''`), /merged/, 'merged is purple');

  // the sidebar: the project says how many of its worktrees are merged; keep working hides it
  await js(`document.querySelector('#modal-x').click()`);
  await ui(`parent.postMessage({ type: 'synapse:desktop-call', request: 'm1', action: 'worktree-merged', args: { force: true } }, '*')`);
  await until(() => ui(`/1 merged/.test(document.querySelector('.project-merged:not([hidden])')?.textContent || '')`), 'purple merged count in the sidebar', 40000);
  await shot('sidebar-merged');
  await desktop('worktree-keep', { path: wt('old'), keep: true });
  await js(`document.getElementById('workspace-frame').contentWindow.postMessage({ type: 'synapse:merged-changed' }, '*')`);
  await until(() => ui(`!document.querySelector('.project-merged:not([hidden])')`), 'keep working hides it');
  await desktop('worktree-keep', { path: wt('old'), keep: false });
  await js(`document.getElementById('workspace-frame').contentWindow.postMessage({ type: 'synapse:merged-changed' }, '*')`);
  await until(() => ui(`/1 merged/.test(document.querySelector('.project-merged:not([hidden])')?.textContent || '')`), 'merged again after show as merged');
  // work there again: purple goes without waiting for the minute check
  fs.writeFileSync(path.join(wt('old'), 'more.txt'), 'more work\n');
  await until(() => ui(`!document.querySelector('.project-merged:not([hidden])')`), 'an edit in the worktree clears merged', 20000);
  fs.rmSync(path.join(wt('old'), 'more.txt'));
  await js(`document.getElementById('workspace-frame').contentWindow.postMessage({ type: 'synapse:merged-changed' }, '*')`);
  await until(() => ui(`/1 merged/.test(document.querySelector('.project-merged:not([hidden])')?.textContent || '')`), 'merged again once the edit is gone');
  console.log('PASS sidebar: merged count in purple, keep working hides it');

  // ⌘N: the branch picker is there and offers New worktree
  await until(async () => { if (await ui(`!document.getElementById('new-view').hidden`)) return true; await ui(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', metaKey: true, bubbles: true }))`); await sleep(400); return false; }, 'New session screen');
  assert.equal(await ui(`document.getElementById('new-branch').hidden`), false, 'branch picker shown');
  await ui(`document.getElementById('new-branch').click()`);
  await until(() => ui(`[...document.querySelectorAll('.dropdown button, .pop-menu button, [role=menuitem]')].some((b) => /New worktree/.test(b.textContent))`), 'New worktree in the ⌘N picker');
  assert.match(await ui(`[...document.querySelectorAll('.pop-menu button.merged')].map((b) => b.textContent).join()`), /old.*merged into main/, 'the merged worktree is purple in the menu');
  await shot('cmdn-menu');
  // start a session in the merged worktree: its row and the chat box say merged
  await ui(`[...document.querySelectorAll('.pop-menu button')].find((b) => b.textContent.startsWith('old')).click()`);
  await ui(`document.getElementById('new-start').click()`);
  await until(() => ui(`!!document.querySelector('.session-row.merged')`), 'session in a merged worktree is purple', 40000);
  await until(() => ui(`/Merged into main/.test(document.getElementById('changes-chip')?.textContent || '') && !document.getElementById('changes-chip').hidden`), 'chat box says merged', 30000);
  await shot('session-merged');
  const sid = await ui(`document.querySelector('.session-row.merged').dataset.agent`);
  await desktop('close', { id: sid });
  await sleep(1500);
  console.log('PASS ⌘N: New worktree from the branch picker');

  // a new worktree, set up before it opens
  await js(`document.querySelector('#modal-x').click()`);
  await desktop('worktree', { key: repo });
  await until(() => js(`!!document.querySelector('[data-mode="new"]')`), 'new worktree dialog');
  await js(`document.querySelector('[data-mode="new"]').click()`);
  await until(() => js(`document.querySelectorAll('.wt-setup .wt-check').length === 5`), 'setup choices');
  assert.match(await js(`document.querySelector('.wt-setup').textContent`), /\.synapse\/worktrees\.json/);
  await shot('new-worktree');
  await js(`const i = document.querySelector('#modal-body input:not([type=checkbox])'); i.value = 'search'; i.dispatchEvent(new Event('input')); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  const dir = wt('search');
  await until(() => fs.existsSync(path.join(dir, 'setup-ran.txt')), 'setup ran', 60000);
  assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8').includes('API_KEY=abc'), true, '.env copied');
  if (process.platform === 'darwin') assert.ok(fs.existsSync(path.join(dir, 'node_modules/left-pad/index.js')), 'node_modules cloned');
  assert.match(fs.readFileSync(path.join(dir, '.env.local'), 'utf8'), /PORT=461\d\d/);
  assert.match(fs.readFileSync(path.join(dir, '.env.local'), 'utf8'), /DATABASE_URL=postgres:\/\/localhost\/shop_search/);
  assert.equal(fs.readFileSync(path.join(dir, 'installed.txt'), 'utf8').trim(), 'installed');
  await until(() => js(`document.querySelector('#modal').hidden`), 'opens when ready');
  console.log('PASS setup: files copied, node_modules cloned, own port and database, install and setup script, then it opens');

  // removing it shows what would be lost and keeps the ignored files
  await desktop('worktree', { key: repo, board: true });
  await until(async () => (await rowText()).some((r) => r.startsWith('search')), 'new worktree on the board');
  await js(`[...document.querySelectorAll('.wt-row')].find((r) => r.textContent.trim().startsWith('search')).querySelector('.wt-btn:last-child').click()`);
  await until(() => js(`!!document.querySelector('.wt-loss')`), 'loss report');
  const loss = await js(`document.querySelector('.wt-loss').textContent`);
  assert.match(loss, /\.env\.local/); assert.match(loss, /node_modules/);
  await shot('remove');
  await js(`document.querySelector('#modal-body .btn.danger').click()`);
  await until(() => !fs.existsSync(dir), 'removed');
  const removed = fs.readdirSync(path.join(state, 'removed'));
  assert.ok(fs.existsSync(path.join(state, 'removed', removed[0], '.env.local')), 'its .env.local kept');
  console.log('PASS remove: what would be lost shown first, ignored files kept');

  // clean up the merged idle one
  await desktop('worktree', { key: repo, board: true });
  await until(() => js(`!!document.querySelector('.wt-banner.info .btn')`), 'clean up button');
  await js(`document.querySelector('.wt-banner.info .btn').click()`);
  await until(() => !fs.existsSync(wt('old')), 'merged one removed');
  assert.ok(git(repo, 'branch', '--list', 'old'), 'its branch kept');
  console.log('PASS tidy: merged idle worktree removed, branch kept');
})().catch((e) => { failed = true; console.error(e); }).finally(() => { fs.rmSync(fixture, { recursive: true, force: true }); app.exit(failed ? 1 : 0); });
