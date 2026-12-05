// Real Electron test: the orchestrator. Turned on (here on a stand-in Gemini, so any agent kind works), it is pinned
// at the top of the GUI's session list, and its tools (through the app's local endpoint, as the MCP server calls it)
// list sessions, start one with a prompt, prompt it, open and delete a worktree and close a session. Only the
// orchestrator's own agent id is taken; the MCP server lists the tools only inside the orchestrator's folder.
// Run: SYNAPSE_APP_PORT=<free port> ./node_modules/.bin/electron tests/gui-orchestrator.cjs
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '../..');
const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-orch-')));
const state = path.join(fixture, 'state'), bin = path.join(fixture, 'bin'), repo = path.join(fixture, 'proj'), log = path.join(fixture, 'log');
for (const d of [state, bin, repo]) fs.mkdirSync(d, { recursive: true });
const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' });
git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n'); git('add', '.'); git('commit', '-qm', 'init');
// a stand-in Gemini: a prompt, then every line it reads goes to the log with the folder it runs in
fs.writeFileSync(path.join(bin, 'gemini'), `#!/bin/sh
printf '> Type your message\\r\\n'
while read line; do echo "$(pwd)|$line" >> ${JSON.stringify(log)}; done
`, { mode: 0o755 });
fs.writeFileSync(path.join(state, 'app.json'), JSON.stringify({ workspaces: [repo], skipLogin: true, safeWorktreeDelete: true, orchestrator: { on: true, kind: 'gemini' },
  profiles: { shell: { command: '', label: 'shell' }, gemini: { command: path.join(bin, 'gemini'), label: 'Gemini' } } }));
fs.writeFileSync(path.join(state, 'seen.json'), JSON.stringify({ onboarding: true }));
Object.assign(process.env, { SYNAPSE_HOME: state, SYNAPSE_CLOUD: 'http://127.0.0.1:9', SYNAPSE_DESKTOP_VIEW: 'gui', SHELL: '/bin/sh', HOME: fixture, SYNAPSE_USER_HOME: fixture, SYNAPSE_CONNECTOR_SECRETS: path.join(state, 'connector-secrets.json') });
process.chdir(fixture); app.setPath('userData', path.join(fixture, 'electron'));
let win; const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, label, ms = 30000) { const d = Date.now() + ms; while (Date.now() < d) { if (await Promise.resolve().then(check).catch(() => false)) return; await sleep(200); } throw new Error(`Timed out: ${label}`); }
const ui = (code) => { const f = win.webContents.mainFrame.frames.find((x) => x.url.includes('?desktop=1')); return f.executeJavaScript(code, true); };
const lines = () => { try { return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
const orchFile = () => JSON.parse(fs.readFileSync(path.join(state, 'orchestrator.json'), 'utf8'));
async function act(action, args = {}, agent = orchFile().agent) {
  const { port, token } = orchFile();
  const res = await fetch(`http://127.0.0.1:${port}/act`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ agent, action, args }) });
  const body = await res.json(); if (body.error) throw new Error(body.error); return body.value;
}
function mcpTools(cwd) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(root, 'mcp.mjs')], { cwd, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', PWD: cwd }, stdio: ['pipe', 'pipe', 'inherit'] });
    let out = ''; p.stdout.on('data', (d) => { out += d; const line = out.split('\n').find((l) => l.includes('"id":2')); if (line) { p.kill(); resolve(JSON.parse(line).result.tools.map((t) => t.name)); } });
    p.on('error', reject);
    p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
  });
}
(async () => {
  await import(pathToFileURL(path.join(root, 'app/main.mjs')));
  await until(() => (win = BrowserWindow.getAllWindows()[0]), 'window'); win.setBounds({ width: 1300, height: 850 }); win.show();
  await until(() => win.webContents.mainFrame.frames.some((f) => f.url.includes('?desktop=1')), 'frame');

  await until(() => ui(`!!document.querySelector('.orchestrator-pin .brain-card')`), 'the pinned Brain card');
  await ui(`document.querySelector('.brain-card').click()`);
  await until(() => ui(`!!document.querySelector('#inspector .brain-chat')`), 'the panel lists the Brain chats');
  assert.equal(await ui(`document.getElementById('project-list').firstElementChild.classList.contains('orchestrator-pin')`), true);
  const pinned = await ui(`document.querySelector('#inspector .brain-chat').dataset.brainChat`);
  assert.equal(await ui(`[...document.querySelectorAll('.project-group .session-row')].some((r) => r.dataset.agent === ${JSON.stringify(pinned)})`), false, 'the orchestrator is not listed under a project');
  console.log('PASS the orchestrator is pinned at the top of the sessions');
  assert.equal(fs.readFileSync(path.join(state, 'orchestrator', 'GEMINI.md'), 'utf8').includes('synapse_orch_sessions'), true);
  assert.equal(fs.existsSync(path.join(state, 'orchestrator', 'AGENTS.md')) && fs.existsSync(path.join(state, 'orchestrator', 'CLAUDE.md')), true);
  console.log('PASS its folder tells any agent the job (AGENTS.md, CLAUDE.md, GEMINI.md)');

  await until(() => orchFile().agent, 'the app knows which agent the orchestrator is', 40000);
  await assert.rejects(act('sessions', {}, 'someone-else'), /Only the Synapse Brain/);
  console.log('PASS another agent cannot use the orchestrator tools');

  const inOrch = await mcpTools(path.join(state, 'orchestrator')), elsewhere = await mcpTools(repo);
  assert.ok(inOrch.includes('synapse_orch_sessions') && inOrch.includes('synapse_orch_worktree_open'), inOrch.join(','));
  assert.ok(!elsewhere.some((t) => t.startsWith('synapse_orch_')), elsewhere.join(','));
  console.log('PASS the MCP server lists the orchestrator tools only for the orchestrator');

  const agents = (l) => l.sessions.filter((x) => x.kind !== 'shell'); // the first launch opens a shell too
  let list = await act('sessions');
  assert.equal(list.projects[0].project, 'proj'); assert.equal(agents(list).length, 0); assert.ok(list.agents.includes('gemini') && !list.agents.includes('shell'));
  const shown = await ui(`document.querySelector('.session-row[aria-current]')?.dataset.agent || ''`);
  const started = await act('start', { project: 'proj', kind: 'gemini', prompt: 'build the thing' });
  await until(() => lines().some((l) => l.startsWith(`${repo}|`) && l.includes('build the thing')), 'the new session got its first prompt', 30000);
  list = await act('sessions');
  assert.equal(agents(list).length, 1); assert.equal(agents(list)[0].id, started.id); assert.equal(agents(list)[0].cwd, repo);
  await sleep(1500);
  assert.equal(await ui(`document.querySelector('.session-row[aria-current]')?.dataset.agent || ''`), shown, 'starting a session does not take you away');
  console.log('PASS it starts a session with a first prompt, in the background');
  if (process.env.ORCH_SHOT) { await sleep(1500); fs.writeFileSync(process.env.ORCH_SHOT, (await win.webContents.capturePage()).toPNG()); }

  await act('prompt', { session: started.id, text: 'and test it' });
  await until(() => lines().some((l) => l.startsWith(`${repo}|`) && l.includes('and test it')), 'the prompt reached the session');
  console.log('PASS it prompts a session');

  const wt = await act('worktree-open', { project: 'proj', branch: 'feat-x', kind: 'gemini', prompt: 'work on x' });
  assert.equal(wt.created, true); assert.ok(fs.existsSync(wt.path));
  await until(() => lines().some((l) => l.startsWith(`${wt.path}|`) && l.includes('work on x')), 'a session started in the new worktree');
  list = await act('sessions');
  assert.ok(list.projects[0].worktrees.some((w) => w.branch === 'feat-x' && w.sessions === 1), JSON.stringify(list.projects));
  console.log('PASS it opens a worktree on a new branch and starts a session there');
  assert.ok(Array.isArray(wt.setup) && wt.setup.some((x) => /port/i.test(x)), `set up first: ${JSON.stringify(wt.setup)}`);
  assert.ok(wt.port > 0, 'it has its own port');
  const board = await act('worktrees', { project: 'proj' });
  const fx = board.worktrees.find((w) => w.branch === 'feat-x');
  assert.ok(fx && fx.port === wt.port && fx.main === false, JSON.stringify(board));
  assert.ok(board.worktrees.some((w) => w.main), 'the main checkout is listed');
  const settings = await act('worktree-settings', { project: 'proj' });
  assert.ok(Array.isArray(settings.include) && settings.portFrom > 0, JSON.stringify(settings));
  console.log('PASS the new worktree was set up (its own port); board and settings readable');

  fs.writeFileSync(path.join(wt.path, 'new.txt'), 'unsaved\n');
  await assert.rejects(act('worktree-close', { project: 'proj', worktree: 'main' }), /main checkout/);
  const check = await act('worktree-check', { project: 'proj', worktree: 'feat-x' });
  assert.ok(check.uncommittedFiles.includes('new.txt'), JSON.stringify(check));
  const gone = await act('worktree-close', { project: 'proj', worktree: 'feat-x' });
  assert.equal(gone.closedSessions, 1); assert.ok(!fs.existsSync(wt.path));
  assert.match(git('log', 'feat-x', '--oneline', '-1'), /./); assert.ok(git('show', '--stat', 'feat-x').includes('new.txt'), 'safe deletion kept the change on the branch');
  console.log('PASS it deletes a worktree, its changes kept on the branch; never the main checkout');
  assert.deepEqual((await act('worktree-tidy', { project: 'proj' })).removed, [], 'nothing merged and idle');

  // integrations: it adds an MCP server from a pasted command, lists it, removes it
  const added = await act('connector-add', { add: 'npx -y @playwright/mcp@latest' });
  assert.deepEqual(added.added.map((c) => [c.name, c.status]), [['playwright', 'ready']]);
  let integ = await act('integrations');
  assert.ok(integ.connectors.some((c) => c.name === 'playwright' && /playwright\/mcp/.test(c.command)));
  assert.ok(integ.presets.some((p) => p.startsWith('linear')) && integ.apiKeys.some((k) => k.provider === 'OpenAI'));
  await act('connector-remove', { connector: 'playwright' });
  integ = await act('integrations'); assert.ok(!integ.connectors.some((c) => c.name === 'playwright'));
  await act('settings', { page: 'keys' });
  await until(() => win.webContents.executeJavaScript(`document.querySelector('[data-settings-pane="keys"]')?.getAttribute('aria-current') === 'true'`), 'Settings opened on API keys');
  await win.webContents.executeJavaScript(`document.querySelector('.set-close').click()`);
  console.log('PASS it adds, lists and removes a connector, and opens Settings on a page');

  await act('close', { session: started.id });
  list = await act('sessions'); assert.equal(agents(list).length, 0);
  await assert.rejects(act('close', { session: 'Orchestrator' }), /No session matches|That is you/);
  console.log('PASS it closes a session, never itself');

  // the Brain: one card saying Brain; it opens the latest chat, whose list shows under it like ChatGPT's. New chat
  // picks agent and model; the first message names a chat; clearing starts it over in place; deleting removes it
  const chats = () => ui(`[...document.querySelectorAll('.brain-chat')].map((r) => [r.dataset.brainChat, r.querySelector('.bc-name').textContent, r.querySelector('.bc-who').textContent])`);
  assert.equal(await ui(`document.querySelector('.orchestrator-pin .brain-title').textContent`), 'brain.');
  assert.ok(await ui(`!!document.querySelector('.orchestrator-pin .brain-mark canvas.brain-orb')`), 'the card has the dithered orb');
  assert.ok(await ui(`(() => { const c = document.querySelector('.orchestrator-pin .brain-orb'); return [...c.getContext('2d').getImageData(0, 0, c.width, c.height).data].some((v, i) => i % 4 === 3 && v); })()`), 'the orb is drawn');
  assert.match(await ui(`document.querySelector('.orchestrator-pin .brain-status').textContent`), /^(Idle · \d+ chats?|Working .+)$/);
  await ui(`document.querySelector('.brain-card').click()`);
  await until(() => ui(`document.querySelector('#inspector [data-inspector-tab="chats"]')?.getAttribute('aria-selected') === 'true' && !!document.querySelector('#inspector .brain-chat')`), 'the Brain opens with its chats in the panel');
  // an empty Brain chat opens on its home: the orb, a hello, what the sessions did last
  await until(() => ui(`!!document.querySelector('.brain-home .brain-orb') && /Good|Late|quiet/.test(document.querySelector('.brain-hello').textContent)`), 'the Brain home');
  if (process.env.SHOT_DIR) { await sleep(800); require('fs').writeFileSync(require('path').join(process.env.SHOT_DIR, 'brain-home.png'), (await win.webContents.capturePage()).toPNG()); }
  assert.equal(await ui(`document.querySelectorAll('.orchestrator-pin .brain-chat').length`), 0, 'the sidebar holds just the card');
  let rows = await chats();
  assert.equal(rows.length, 1); assert.equal(rows[0][1], 'New chat'); assert.match(rows[0][2], /Gemini/);
  const first = rows[0][0];
  await ui(`document.querySelector('.brain-new-chat').click()`);
  await until(() => ui(`!!document.querySelector('.model-picker .mp-agent[data-kind="gemini"]')`), 'the agent and model picker');
  await ui(`document.querySelector('.model-picker .mp-agent[data-kind="gemini"]').click()`);
  await until(async () => (await chats()).length === 2, 'a second Brain chat');
  rows = await chats();
  assert.notEqual(rows[0][0], first, 'the newest chat is listed first');
  await until(() => ui(`document.querySelector('.brain-chat.on')?.dataset.brainChat === ${JSON.stringify(rows[0][0])}`), 'the new chat opens');
  await until(() => orchFile().agents?.length === 2, 'both chats may use the tools', 40000);
  const second = orchFile().agents.find((a) => a !== orchFile().agent);
  assert.ok((await act('sessions', {}, second)).projects.length);
  console.log('PASS New chat starts another Brain chat on the picked agent; each chat can use the tools');

  await ui(`document.getElementById('message-input').value = 'Which sessions are stuck right now?'; document.getElementById('message-input').dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('composer').requestSubmit()`);
  await until(async () => (await chats())[0][1] === 'Which sessions are stuck right now?', 'the first message names the chat');
  console.log('PASS a Brain chat is named after its first message');
  if (process.env.BRAIN_SHOT) { await sleep(1500); fs.writeFileSync(process.env.BRAIN_SHOT, (await win.webContents.capturePage()).toPNG()); }

  // the Brain's panel: Chats, Files, Browser, Notes (no Details). Files walks anywhere: crumbs, Up, back home
  const tabs = await ui(`[...document.querySelectorAll('#inspector [data-inspector-tab]')].map((b) => b.dataset.inspectorTab)`);
  assert.deepEqual(tabs, ['chats', 'files', 'browser', 'notes']);
  // (made first: printing the page to a pdf resizes it for a moment)
  const brainDir = path.join(state, 'orchestrator');
  fs.writeFileSync(path.join(brainDir, 'shot.png'), (await win.webContents.capturePage()).toPNG());
  fs.writeFileSync(path.join(brainDir, 'doc.pdf'), await win.webContents.printToPDF({}));
  await ui(`document.querySelector('#inspector [data-inspector-tab="files"]').click()`);
  const here = () => ui(`document.querySelector('#inspector .ftree-crumbs .crumb.here')?.textContent`);
  await until(async () => (await here()) === 'orchestrator' && await ui(`!!document.querySelector('#inspector .ftree-row[data-ftree$="/GEMINI.md"]')`), 'the Files tab on the Brain folder');
  await ui(`document.querySelector('#inspector [data-ftree-act="up"]').click()`);
  await until(async () => (await here()) === path.basename(state) && await ui(`!!document.querySelector('#inspector .ftree-row.sel[data-ftree$="/orchestrator"]')`), 'up one folder, the folder you came from marked');
  await ui(`document.querySelector('#inspector [data-ftree-act="home"]').click()`);
  await until(async () => (await here()) === 'orchestrator', 'back to the agent folder');
  await ui(`document.querySelector('#inspector .ftree-row[data-ftree$="/GEMINI.md"]').click()`);
  await until(() => ui(`document.querySelector('#inspector .file-title h2')?.textContent === 'GEMINI.md' && document.querySelector('#inspector .file-crumbs .crumb.here')?.textContent === 'orchestrator' && document.querySelectorAll('#inspector .file-tools .chip-button').length === 4`), 'the file view: crumbs, name, actions');
  if (process.env.FILE_SHOT) { await sleep(800); fs.writeFileSync(process.env.FILE_SHOT, (await win.webContents.capturePage()).toPNG()); }
  // an image and a pdf open in Synapse's own viewer: centered, zoomable; ‹ › steps through the folder's files
  const frame = () => win.webContents.mainFrame.framesInSubtree.find((x) => x.url.includes('/file?') && x.url.includes('embed=1'));
  const inFrame = (code) => frame()?.executeJavaScript(code, true);
  await until(() => ui(`!!document.querySelector('#inspector .file-step:not([hidden])')`), 'the file steps through its folder');
  for (let i = 0; i < 6 && !(await ui(`document.querySelector('#inspector .file-title h2')?.textContent === 'shot.png'`)); i++) {
    await ui(`document.querySelector('#inspector [data-file-act="next"]').click()`); await sleep(500);
  }
  await until(() => inFrame(`(() => { const i = document.getElementById('img'); return !!i?.naturalWidth && /%/.test(document.querySelector('.zoom .pct')?.textContent || ''); })()`), 'the image in the viewer, with zoom');
  const pct = () => inFrame(`document.querySelector('.zoom .pct').textContent`);
  const before = await pct();
  await inFrame(`document.querySelector('[data-act="zoom-in"]').click()`);
  await until(async () => (await pct()) !== before, 'zoom in');
  const box = await inFrame(`(() => { const s = document.getElementById('img-stage').getBoundingClientRect(); return [s.width, s.height]; })()`);
  assert.ok(box[1] > 200, 'the image stage fills the pane');
  if (process.env.IMG_SHOT) { await inFrame(`document.querySelector('[data-act="zoom-fit"]').click()`); await sleep(600); fs.writeFileSync(process.env.IMG_SHOT, (await win.webContents.capturePage()).toPNG()); }
  for (let i = 0; i < 6 && !(await ui(`document.querySelector('#inspector .file-title h2')?.textContent === 'doc.pdf'`)); i++) {
    await ui(`document.querySelector('#inspector [data-file-act="next"]').click()`); await sleep(500);
  }
  await until(() => inFrame(`!!document.querySelector('.pdf-scroll .page canvas') && /page/.test(document.querySelector('.bar .state')?.textContent || '')`), 'the pdf drawn by pdf.js', 20000);
  if (process.env.PDF_SHOT) { await sleep(800); fs.writeFileSync(process.env.PDF_SHOT, (await win.webContents.capturePage()).toPNG()); }
  console.log('PASS images and pdfs open in the Synapse viewer, zoom, and step through the folder');
  await ui(`document.querySelector('#inspector .file-crumbs .crumb.here').click()`);
  await until(() => ui(`!!document.querySelector('#inspector .ftree-row.sel[data-ftree$="/doc.pdf"]') && document.querySelector('#inspector [data-inspector-tab="files"]').getAttribute('aria-selected') === 'true'`), 'a crumb goes back to Files with the file marked');
  if (process.env.TREE_SHOT) { await ui(`document.querySelector('#inspector [data-ftree-act="up"]').click()`); await sleep(800); fs.writeFileSync(process.env.TREE_SHOT, (await win.webContents.capturePage()).toPNG()); }
  await ui(`document.querySelector('#inspector [data-inspector-tab="chats"]').click()`);
  await until(() => ui(`!!document.querySelector('#inspector .brain-chat')`), 'back on the chats');
  console.log('PASS the Brain panel has no Details; Files goes up, home and into files, crumbs lead back');

  await ui(`document.querySelector('[data-brain-chat=${JSON.stringify(first)}]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 60, clientY: 200 }))`);
  await until(() => ui(`[...document.querySelectorAll('.pop-menu [role=menuitem], .pop-menu button')].some((b) => /Clear this chat/.test(b.textContent))`), 'the chat menu');
  await ui(`[...document.querySelectorAll('.pop-menu [role=menuitem], .pop-menu button')].find((b) => /Clear this chat/.test(b.textContent)).click()`);
  await until(() => ui(`!document.getElementById('dialog-submit').hidden`), 'the clear dialog');
  await ui(`document.getElementById('dialog-submit').click()`);
  await until(async () => { const r = await chats(); return r.length === 2 && r[1][0] !== first && r[1][1] === 'New chat'; }, 'the cleared chat starts over in place');
  rows = await chats();
  await until(() => orchFile().agents?.length === 2 && orchFile().agents.includes(second), 'the cleared chat gets the tools again', 40000);
  console.log('PASS clearing a Brain chat starts it over in the same place');

  await ui(`document.querySelector('[data-brain-del=${JSON.stringify(rows[0][0])}]').click()`);
  await until(() => win.webContents.executeJavaScript(`[...document.querySelectorAll('button.btn.danger')].some((b) => b.textContent === 'Delete chat')`), 'the delete confirm');
  await win.webContents.executeJavaScript(`[...document.querySelectorAll('button.btn.danger')].find((b) => b.textContent === 'Delete chat').click()`);
  await until(async () => (await chats()).length === 1, 'one Brain chat left');
  await until(() => orchFile().agents?.length === 1, 'the deleted chat loses the tools');
  console.log('PASS deleting a Brain chat removes it; the Brain stays on');
  await ui(`document.querySelector('#inspector [data-action="close-inspector"]').click()`);
  await until(() => ui(`document.getElementById('workspace').dataset.inspector === 'closed'`), 'the chats panel collapses');
  await ui(`document.getElementById('context-toggle').click()`);
  await until(() => ui(`document.getElementById('workspace').dataset.inspector === 'open' && !!document.querySelector('#inspector .brain-chat')`), 'and opens again on the chats');
  console.log('PASS the chats panel collapses and opens again');

  await win.webContents.executeJavaScript(`synapse.settings.set({ orchestrator: { on: false } })`);
  await win.webContents.executeJavaScript(`synapse.state()`); // the next state push carries it
  await until(() => ui(`!document.querySelector('.orchestrator-pin')?.isConnected`), 'the orchestrator is gone when turned off', 30000);
  await until(() => orchFile().agent === null, 'its tools stop working');
  await assert.rejects(act('sessions', {}, 'x'), /Brain is off/);
  console.log('PASS turning it off removes it and its tools');
  app.exit(0);
})().catch((e) => { console.error(e); app.exit(1); });
