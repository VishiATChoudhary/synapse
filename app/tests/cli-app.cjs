// Real Electron test for the synapse CLI driving the app: projects (list, add, new) and sessions (new, prompt, close),
// through the app's local endpoint (the one the Brain uses), and only those actions.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFile } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-cli-app-')));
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
fs.writeFileSync(path.join(state, 'workspace-ui.json'), JSON.stringify({ 'synapse-group': 'status' }));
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
const set = (slot, status) => fs.writeFileSync(path.join(ctl, `state-${slot}`), status);
const shot = async (w, name) => { if (process.env.SHOT_DIR) { await sleep(700); fs.writeFileSync(path.join(process.env.SHOT_DIR, `cli-${name}.png`), (await w.webContents.capturePage()).toPNG()); } };
// the synapse CLI, run as you would from a terminal (its own process, this test's Synapse home)
const cli = (args, cwd = fixture) => new Promise((resolve) => execFile(process.env.NODE_BIN || 'node', [path.join(root, 'cli.mjs'), ...args], { cwd, env: { ...process.env, ELECTRON_RUN_AS_NODE: '' } }, (err, stdout, stderr) => resolve({ code: err ? err.code || 1 : 0, out: stdout.trim(), err: stderr.trim(), json: (() => { try { return JSON.parse(stdout); } catch { return null; } })() })));

(async () => {
  await import(pathToFileURL(path.join(root, 'app/main.mjs')));
  await until(async () => { win = BrowserWindow.getAllWindows()[0]; return win; }, 'app window');
  win.setBounds({ width: 1500, height: 950 }); win.show();
  win.webContents.on('console-message', (e) => { if (e.level === 'error') errors.push(e.message); });
  await until(async () => { gui = win.webContents.mainFrame.frames.find((f) => f.url.includes('?desktop=1')); return gui; }, 'GUI frame');
  await until(() => fs.existsSync(path.join(state, 'orchestrator.json')), 'endpoint written');

  // projects: the fixture is open; add another folder, make a new one
  let r = await cli(['projects']);
  assert.equal(r.code, 0, r.err); assert.ok(r.json.some((p) => p.path === fixture), 'fixture listed');
  const other = path.join(fixture, 'other'); fs.mkdirSync(other);
  r = await cli(['project', 'add', other]);
  assert.equal(r.code, 0, r.err); assert.equal(r.json.path, other);
  r = await cli(['projects']); assert.ok(r.json.some((p) => p.path === other), 'listed after adding');
  r = await cli(['project', 'new', 'fresh-idea']);
  assert.equal(r.code, 0, r.err); assert.ok(fs.existsSync(r.json.path), 'made the folder');
  console.log('PASS projects: list, add a folder, make a new one; the app lists them');

  // a session from the CLI, in the folder it runs in, with a first prompt
  r = await cli(['new', 'claude', '--model', 'opus', 'say', 'hi'], other);
  assert.equal(r.code, 0, r.err); assert.equal(r.json.cwd, other);
  const id = r.json.id;
  await until(() => fs.existsSync(path.join(ctl, 'slot-0')), 'agent started');
  set(0, 'idle');
  r = await cli(['sessions']);
  assert.equal(r.code, 0, r.err); assert.ok(r.json.some((s) => s.id === id && s.kind === 'claude' && s.project === 'other'), JSON.stringify(r.json));
  await shot(win, 'session');
  console.log('PASS new: a Claude session starts in that folder and is listed');

  r = await cli(['prompt', id, 'hello', 'from', 'the', 'cli']);
  assert.equal(r.code, 0, r.err);
  await until(() => { try { return /hello from the cli/.test(fs.readFileSync(path.join(ctl, 'typed-0'), 'utf8')); } catch { return false; } }, 'prompt typed');
  console.log('PASS prompt: the session gets the message');

  r = await cli(['close', id]);
  assert.equal(r.code, 0, r.err);
  await until(async () => !(await cli(['sessions'])).json.some((s) => s.id === id && s.status !== 'exited'), 'closed');
  console.log('PASS close');

  // the CLI cannot reach the Brain's other tools
  const f = JSON.parse(fs.readFileSync(path.join(state, 'orchestrator.json'), 'utf8'));
  const res = await fetch(`http://127.0.0.1:${f.port}/act`, { method: 'POST', headers: { authorization: `Bearer ${f.token}` }, body: JSON.stringify({ agent: 'synapse-cli', action: 'worktree-close', args: {} }) }).then((x) => x.json());
  assert.match(res.error || '', /cannot do/);
  const bad = await fetch(`http://127.0.0.1:${f.port}/act`, { method: 'POST', headers: { authorization: 'Bearer nope' }, body: '{}' });
  assert.equal(bad.status, 403);
  console.log('PASS the CLI gets projects and sessions only; a wrong token is refused');

  // finding folders by name: the CLI (synapse find, project add <name>) and the Add a workspace dialog
  const deep = path.join(home, 'code', 'clients', 'moon-lander'); fs.mkdirSync(path.join(deep, '.git'), { recursive: true });
  fs.mkdirSync(path.join(home, 'Downloads', 'moon-lander-old'), { recursive: true });
  r = await cli(['find', 'moon']);
  assert.equal(r.code, 0, r.err); assert.equal(r.json[0].path, deep, 'the repo first'); assert.ok(r.json.some((f) => f.path.endsWith('moon-lander-old')));
  r = await cli(['project', 'add', 'moon-lander']);
  assert.equal(r.code, 0, r.err); assert.equal(r.json.path, deep);
  r = await cli(['project', 'add', 'nothing-called-this']);
  assert.notEqual(r.code, 0); assert.match(r.err, /no folder called/);
  console.log('PASS synapse find and project add <name>');
  await ui(`document.getElementById('add-project').click()`);
  await until(() => ui(`!!document.getElementById('ws-value')`), 'Add a workspace dialog');
  await ui(`(() => { const t = document.querySelector('[data-ws-tab="library"]'); t?.click(); const i = document.getElementById('ws-value'); i.value = 'moon'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await until(() => ui(`[...document.querySelectorAll('.ws-row.found')].some((r) => r.textContent.includes('moon-lander-old')) && !!document.querySelector('.ws-head')`), 'folders on this Mac listed');
  await shot(win, 'find-folders');
  await ui(`[...document.querySelectorAll('.ws-row.found')].find((r) => r.textContent.includes('moon-lander-old')).click()`);
  await until(async () => (await cli(['projects'])).json.some((p) => p.path.endsWith('moon-lander-old')), 'picked folder added');
  console.log('PASS Add a workspace: typing finds folders on this Mac, picking one adds it');

  // Settings > General > Command line: adds ~/.synapse/bin to your zsh once
  fs.mkdirSync(path.join(state, 'bin'), { recursive: true }); fs.writeFileSync(path.join(state, 'bin', 'synapse'), '#!/bin/sh\n', { mode: 0o755 });
  let st = await native(`synapse.synapseCli.status()`);
  assert.equal(st.installed, false); assert.ok(st.launcher);
  st = await native(`synapse.synapseCli.install()`);
  assert.equal(st.added, path.join(home, '.zshrc'));
  assert.match(fs.readFileSync(path.join(home, '.zshrc'), 'utf8'), /export PATH=".*\/bin:\$PATH"/);
  await native(`synapse.synapseCli.install()`);
  assert.equal(fs.readFileSync(path.join(home, '.zshrc'), 'utf8').match(/synapse command/g).length, 1, 'added once');
  console.log('PASS Add to terminal: one line in ~/.zshrc, once');
  console.log('cli-app: ok');
})().catch((e) => { failed = true; console.error(e); }).finally(() => app.exit(failed ? 1 : 0));
