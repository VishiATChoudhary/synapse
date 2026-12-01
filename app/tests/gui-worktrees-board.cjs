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
write(path.join(repo, '.synapse/worktrees.json'), JSON.stringify({ install: 'echo installed > installed.txt', portFrom: 46100, cloneModules: true, runInstall: true, runScript: true }));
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
// the merged one carries a real project's weight: a node_modules of 150,000 files (removing it with git worktree remove
// took longer than the app waited, and the clean up failed with "spawnSync git ETIMEDOUT")
for (let i = 0; i < 600; i++) { const d = path.join(wt('old'), 'node_modules', `p${i}`); fs.mkdirSync(d, { recursive: true }); for (let j = 0; j < 250; j++) fs.writeFileSync(path.join(d, `f${j}.js`), 'x'); }
for (const b of ['claude/inv-1425-staging-latency', 'codex/agent-onboarding-staging-with-a-really-long-name-that-goes-on', 'codex/composio-staging']) git(repo, 'update-ref', `refs/remotes/origin/${b}`, 'HEAD');
git(repo, 'merge', '-q', '--squash', 'old'); git(repo, 'commit', '-qm', 'squash old'); git(repo, 'push', '-q', 'origin', 'HEAD:main');

fs.writeFileSync(path.join(state, 'app.json'), JSON.stringify({ workspaces: [repo, wt('one'), wt('two'), wt('old')], skipLogin: true, openWith: 'shell', profiles: { shell: { command: 'cat', label: 'Shell' } } }));
Object.assign(process.env, { SYNAPSE_GC_FINISHED_IDLE: '0', HOME: home, SYNAPSE_HOME: state, SYNAPSE_CLOUD: 'http://127.0.0.1:9', SYNAPSE_DESKTOP_VIEW: 'gui', SHELL: '/bin/sh' });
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

  // the worktree menu opens at once even while a slow merged check runs (it used to wait for it)
  await js(`document.querySelector('#modal-x')?.click()`);
  // the last check is old (as after a minute), and the next one is slow (many projects, a fetch each)
  process.env.SYNAPSE_TEST_SLOW_MERGED = '8000'; process.env.SYNAPSE_TEST_MERGED_TTL = '1';
  await sleep(50);
  await until(async () => { if (await ui(`!document.getElementById('new-view').hidden`)) return true; await ui(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', metaKey: true, bubbles: true }))`); await sleep(400); return false; }, 'New session screen');
  const tm = Date.now();
  await ui(`document.getElementById('new-branch').click()`);
  await until(() => ui(`!!document.querySelector('.pop-menu')`), 'menu opens during a slow check', 3000);
  assert.ok(Date.now() - tm < 1500, `menu took ${Date.now() - tm} ms`);
  const menuTook = Date.now() - tm;
  await ui(`document.getElementById('new-branch').click()`); // a second click closes it
  delete process.env.SYNAPSE_TEST_SLOW_MERGED; delete process.env.SYNAPSE_TEST_MERGED_TTL;
  await sleep(8500); // let the slow check finish
  console.log(`PASS the worktree menu opens at once during a slow check (${menuTook} ms)`);

  // ⌘N: the worktree picker is there, merged ones in purple, and New worktree
  await js(`document.querySelector('#modal-x').click()`);
  await until(async () => { if (await ui(`!document.getElementById('new-view').hidden`)) return true; await ui(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', metaKey: true, bubbles: true }))`); await sleep(400); return false; }, 'New session screen');
  assert.equal(await ui(`document.getElementById('new-branch').hidden`), false, 'branch picker shown');
  // open the menu fresh each try (what it shows is read when it opens)
  await until(async () => { if (await ui(`!!document.querySelector('.pop-menu')`)) await ui(`document.getElementById('new-branch').click()`); await ui(`document.getElementById('new-branch').click()`); await sleep(400); return ui(`[...document.querySelectorAll('.pop-menu button.merged')].some((b) => /old.*merged into main/.test(b.textContent))`); }, 'the merged worktree is purple in the menu', 40000);
  assert.ok(await ui(`[...document.querySelectorAll('.pop-menu button')].some((b) => /New worktree/.test(b.textContent))`), 'New worktree in the ⌘N picker');
  await shot('cmdn-menu');
  console.log('PASS ⌘N: worktree picker, merged in purple, New worktree');

  // a session in the merged worktree: its row, the branch pill and the chat box say merged; the project heading does not
  await ui(`[...document.querySelectorAll('.pop-menu button')].find((b) => b.textContent.startsWith('old')).click()`);
  await ui(`document.getElementById('new-start').click()`);
  const mergedRow = () => ui(`!!document.querySelector('.session-row.merged')`);
  await until(mergedRow, 'session in a merged worktree is purple', 40000);
  await until(() => ui(`/merged/.test(document.getElementById('branch-pill')?.textContent || '')`), 'branch pill says merged', 30000);
  assert.equal(await ui(`!!document.querySelector('.project-merged')`), false, 'no merged count on the project');
  assert.equal(await ui(`document.getElementById('changes-chip').hidden`), true, 'no changes chip in the chat box');
  await ui(`document.getElementById('branch-pill').click()`);
  await until(() => ui(`/Changes/.test(document.getElementById('inspector')?.textContent || '')`), 'the branch pill opens the changes');
  await shot('session-merged');
  const refresh = () => js(`document.getElementById('workspace-frame').contentWindow.postMessage({ type: 'synapse:merged-changed' }, '*')`);
  await desktop('worktree-keep', { path: wt('old'), keep: true }); await refresh();
  await until(async () => !(await mergedRow()), 'keep working hides it');
  await desktop('worktree-keep', { path: wt('old'), keep: false }); await refresh();
  await until(mergedRow, 'merged again after show as merged');
  // work there again: purple goes without waiting for the minute check
  fs.writeFileSync(path.join(wt('old'), 'more.txt'), 'more work\n');
  await until(async () => !(await mergedRow()), 'an edit in the worktree clears merged', 20000);
  fs.rmSync(path.join(wt('old'), 'more.txt')); await refresh();
  await until(mergedRow, 'merged again once the edit is gone');
  const sid = await ui(`document.querySelector('.session-row.merged').dataset.agent`);
  await desktop('close', { id: sid });
  await sleep(1500);
  console.log('PASS sidebar: the session in a merged worktree is purple; keep working or an edit ends it');

  // a new worktree, set up before it opens
  await js(`document.querySelector('#modal-x').click()`);
  await desktop('worktree', { key: repo });
  await until(() => js(`!!document.querySelector('[data-mode="new"]')`), 'new worktree dialog');
  await js(`document.querySelector('[data-mode="new"]').click()`);
  await until(() => js(`document.querySelectorAll('.wt-setup .wt-check').length === 5`), 'setup choices');
  assert.match(await js(`document.querySelector('.wt-setup').textContent`), /\.synapse\/worktrees\.json/);
  // the From list with long branch names stays inside the dialog, which never scrolls sideways
  await js(`document.querySelector('.from-pick').click()`);
  await until(() => js(`!document.querySelector('.from-pop').hidden`), 'From list open');
  await js(`const f = document.querySelector('.from-find'); f.value = 'staging'; f.dispatchEvent(new Event('input'))`);
  await sleep(300);
  const geo = await js(`(() => { const card = document.querySelector('.modal-card').getBoundingClientRect(), pop = document.querySelector('.from-pop').getBoundingClientRect(); return { scrollLeft: document.querySelector('.modal-card').scrollLeft, popRight: pop.right, cardRight: card.right, popLeft: pop.left, cardLeft: card.left }; })()`);
  assert.equal(geo.scrollLeft, 0, 'no sideways scroll'); assert.ok(geo.popRight <= geo.cardRight + 1 && geo.popLeft >= geo.cardLeft, JSON.stringify(geo));
  await shot('from-list');
  await js(`document.querySelector('.from-find').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  // Setup is one line until opened
  assert.equal(await js(`document.querySelector('.wt-setup-list').hidden`), true);
  assert.match(await js(`document.querySelector('.wt-setup-sum').textContent`), /\.env files · node_modules · own port · install · setup script/);
  await js(`document.querySelector('.wt-setup-h').click()`);
  assert.equal(await js(`document.querySelector('.wt-setup-list').hidden`), false);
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
  const t0 = Date.now();
  await until(() => !fs.existsSync(wt('old')), 'merged one removed');
  assert.ok(Date.now() - t0 < 8000, `clean up took ${Date.now() - t0} ms`);
  await until(() => js(`!document.querySelector('.toast.error, #toast.err') || !/ETIMEDOUT|timed out/i.test(document.body.innerText)`), 'no time-out error shown');
  assert.doesNotMatch(await js(`document.body.innerText`), /ETIMEDOUT/);
  assert.ok(git(repo, 'branch', '--list', 'old'), 'its branch kept');
  console.log('PASS tidy: merged idle worktree removed, branch kept');
  // the fast default: from ⌘N, New worktree makes it and you are straight back on ⌘N in it, no progress to sit through;
  // ⌘N itself makes nothing
  await js(`synapse.worktree.settings(${JSON.stringify(repo)}, { cloneModules: false, runInstall: false, runScript: false })`);
  const before = (await js(`synapse.worktree.list(${JSON.stringify(repo)})`)).filter((c) => c.kind === 'worktree').length;
  // the board from the step before is still open: close it
  if (!(await js(`document.querySelector('#modal').hidden`))) await js(`document.querySelector('#modal-x').click()`);
  await ui(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', metaKey: true, bubbles: true }))`);
  await until(() => ui(`!document.getElementById('new-view').hidden`), 'New session screen');
  await sleep(800);
  assert.equal((await js(`synapse.worktree.list(${JSON.stringify(repo)})`)).filter((c) => c.kind === 'worktree').length, before, '⌘N alone makes no worktree');
  assert.equal(await js(`document.querySelector('#modal').hidden`), true, `⌘N opens no dialog: ${await js(`document.querySelector('#modal-title').textContent`)}`);
  await ui(`document.getElementById('new-input').value = 'try the quick path'`);
  await until(async () => { await ui(`document.querySelector('.pop-menu') || document.getElementById('new-branch').click()`); await sleep(300); return ui(`[...document.querySelectorAll('.pop-menu button')].some((b) => /New worktree/.test(b.textContent))`); }, 'worktree menu');
  await ui(`[...document.querySelectorAll('.pop-menu button')].find((b) => /New worktree/.test(b.textContent)).click()`);
  await until(() => js(`!!document.querySelector('.wt-setup-sum')`), 'new worktree dialog');
  assert.match(await js(`document.querySelector('.wt-setup-sum').textContent`), /^\.env files · own port$/);
  const t1 = Date.now();
  await js(`{ const i = document.querySelector('#modal-body input:not([type=checkbox])'); i.value = 'quick'; i.dispatchEvent(new Event('input')); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); }`);
  await until(() => ui(`!document.getElementById('new-view').hidden && /quick/.test(document.getElementById('new-branch').textContent)`), 'back on ⌘N in the new worktree', 15000);
  const took = Date.now() - t1;
  assert.ok(took < 6000, `took ${took} ms`);
  assert.equal(await ui(`document.getElementById('new-input').value`), 'try the quick path', 'what you typed is still there');
  assert.ok(fs.existsSync(path.join(wt('quick'), '.env')) && !fs.existsSync(path.join(wt('quick'), 'node_modules')), 'files copied, no node_modules');
  console.log(`PASS fast default: ⌘N > New worktree ready in ${took} ms, back on ⌘N in it; ⌘N alone makes nothing`);
  // auto clean up from the board: done worktrees (merged or never used) go; ones with work stay
  await desktop('worktree', { key: repo, board: true });
  await until(() => js(`!!document.querySelector('.wt-auto')`), 'auto clean up on the board');
  assert.match(await js(`[...document.querySelectorAll('.wt-row')].find((r) => r.textContent.trim().startsWith('quick'))?.textContent || ''`), /never used/);
  await shot('board-auto');
  await js(`[...document.querySelectorAll('.wt-auto-sw input[type=checkbox]')][0].click()`);
  await until(() => js(`synapse.settings.get().then((x) => x.worktreeGc.finished === true)`).catch(() => js(`synapse.gc.preview().then((x) => x.policy.finished === true)`)), 'auto clean up saved');
  await until(() => js(`!document.querySelector('.wt-auto .wt-btn').disabled`), 'Run now enabled');
  await js(`document.querySelector('.wt-auto .wt-btn').click()`);
  await until(() => !fs.existsSync(wt('quick')), 'the never-used worktree was cleaned up', 60000);
  assert.ok(fs.existsSync(wt('one')) && fs.existsSync(wt('two')), 'worktrees with work stay');
  assert.ok(git(repo, 'branch', '--list', 'quick'), 'its branch is kept');
  console.log('PASS auto clean up: done worktrees go, ones with work stay, branches kept');
  // the files of removed worktrees are deleted in the background: wait for that before the fixture goes
  await until(() => !fs.readdirSync(path.join(state, 'worktrees', 'shop')).some((n) => n.startsWith('.synapse-removed-')), 'background deletes done', 120000);
})().catch((e) => { failed = true; console.error(e); }).finally(() => { fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); app.exit(failed ? 1 : 0); });
