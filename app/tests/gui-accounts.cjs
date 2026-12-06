// Real Electron test for Settings > Accounts: a second Claude subscription signs in (the agent's own `auth login`,
// in the background) and shows who it is; an API key account is saved; a new session picked onto an account runs
// with that account's sign-in folder (CLAUDE_CONFIG_DIR) or key; a running chat moves to another account, resumed.
// Run: SYNAPSE_APP_PORT=<free port> npx electron tests/gui-accounts.cjs
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '../..');
const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-gui-accounts-')));
const state = path.join(fixture, 'state'), bin = path.join(fixture, 'bin'), home = path.join(fixture, 'home'), claudeHome = path.join(home, '.claude'), ctl = path.join(fixture, 'ctl'), proj = path.join(fixture, 'proj');
for (const d of [state, bin, ctl, proj, path.join(claudeHome, 'sessions'), path.join(claudeHome, 'projects')]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { synapse: { command: 'x' } }, oauthAccount: { emailAddress: 'me@main.example' } }));
// a stand-in claude: `auth login` signs the folder in, `auth status` says who; otherwise an agent that writes down
// which account it runs on, a session file and a transcript (so Synapse can resume it)
fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2), dir = process.env.CLAUDE_CONFIG_DIR || '';
if (args[0] === 'auth' && args[1] === 'login') { console.log('Opening browser to sign in…\\nhttps://claude.ai/oauth/authorize?x=1'); fs.writeFileSync(path.join(dir, '.signed'), '1'); setTimeout(() => process.exit(0), 400); return; }
if (args[0] === 'auth' && args[1] === 'status') { const s = dir && fs.existsSync(path.join(dir, '.signed')); console.log(JSON.stringify({ loggedIn: !!s, email: s ? 'work@second.example' : undefined, planTier: s ? 'max_5x' : undefined })); return; }
let slot = 0; for (;; slot++) { try { fs.writeFileSync(path.join(${JSON.stringify(ctl)}, 'slot-' + slot), String(process.pid), { flag: 'wx' }); break; } catch {} }
fs.writeFileSync(path.join(${JSON.stringify(ctl)}, 'env-' + slot), JSON.stringify({ dir, key: process.env.ANTHROPIC_API_KEY || '', args }));
const sid = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : 'stand-in-' + process.pid;
const projects = ${JSON.stringify(path.join(claudeHome, 'projects'))}, folder = path.join(projects, process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
fs.mkdirSync(folder, { recursive: true });
fs.appendFileSync(path.join(folder, sid + '.jsonl'), JSON.stringify({ type: 'user', sessionId: sid, cwd: process.cwd(), message: { role: 'user', content: 'hi' }, timestamp: new Date().toISOString() }) + '\\n');
const tick = () => fs.writeFileSync(path.join(${JSON.stringify(path.join(claudeHome, 'sessions'))}, process.pid + '.json'), JSON.stringify({ sessionId: sid, pid: process.pid, cwd: process.cwd(), status: 'idle', startedAt: Date.now(), updatedAt: Date.now() }));
process.stdin.setRawMode?.(true); process.stdin.resume();
tick(); setInterval(() => { tick(); process.stdout.write('agent ' + slot + ' ready\\r\\n'); }, 500);
`);
fs.chmodSync(path.join(bin, 'claude'), 0o755);
fs.writeFileSync(path.join(state, 'app.json'), JSON.stringify({ workspaces: [proj], skipLogin: true, profiles: { claude: { command: `exec ${path.join(bin, 'claude')}`, label: 'Claude' } } }));
fs.writeFileSync(path.join(state, 'workspace-ui.json'), JSON.stringify({ 'synapse-group': 'status', 'synapse-inspector': 'closed' }));
Object.assign(process.env, { HOME: home, SYNAPSE_LOGINS_TEST_CRYPTO: '1', SYNAPSE_HOME: state, SYNAPSE_CLAUDE_HOME: claudeHome, SYNAPSE_CLOUD: 'http://127.0.0.1:9', SYNAPSE_DESKTOP_VIEW: 'gui', SHELL: '/bin/zsh' });
for (const key of Object.keys(process.env)) if (key.startsWith('SYNAPSE_SHOT') || key === 'SYNAPSE_DEBUG' || key === 'SYNAPSE_DEMO' || key === 'CLAUDE_CONFIG_DIR' || key === 'ANTHROPIC_API_KEY') delete process.env[key];
process.chdir(fixture);
app.setPath('userData', path.join(fixture, 'electron'));
let win, failed = false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, label, ms = 30000) { const d = Date.now() + ms; while (Date.now() < d) { if (await Promise.resolve().then(check).catch(() => false)) return; await sleep(150); } throw new Error(`Timed out: ${label}`); }
const ui = (code) => { const f = win.webContents.mainFrame.frames.find((x) => x.url.includes('?desktop=1')); return Promise.race([f.executeJavaScript(code, true), sleep(3000).then(() => { throw new Error('frame did not answer'); })]); };
const native = (code) => win.webContents.executeJavaScript(code, true);
const envOf = (slot) => JSON.parse(fs.readFileSync(path.join(ctl, `env-${slot}`), 'utf8'));
const slots = () => fs.readdirSync(ctl).filter((f) => f.startsWith('env-')).length;
const accountsFile = () => JSON.parse(fs.readFileSync(path.join(state, 'accounts.json'), 'utf8'));
const clickText = (scope, sel, text) => native(`(() => { const b = [...document.querySelectorAll(${JSON.stringify(`${scope} ${sel}`)})].find((x) => x.textContent.trim() === ${JSON.stringify(text)}); if (!b) return false; b.click(); return true; })()`);

(async () => {
  await import(pathToFileURL(path.join(root, 'app/main.mjs')));
  await until(async () => { win = BrowserWindow.getAllWindows()[0]; return win; }, 'app window');
  win.setBounds({ width: 1400, height: 900 }); win.show();
  await until(() => win.webContents.mainFrame.frames.find((f) => f.url.includes('?desktop=1')), 'GUI frame');

  // Settings > Accounts: add a second Claude subscription; it signs in in the background and shows who it is
  await ui(`document.getElementById('desktop-settings').click()`);
  await until(() => native(`!!document.querySelector('[data-settings-pane="accounts"]')`), 'Settings');
  await native(`document.querySelector('[data-settings-pane="accounts"]').click()`);
  const group = '.set-pane[data-pane="accounts"] .set-group[data-kind="claude"]';
  await until(() => clickText(group, '.set-btn', 'Add a Claude subscription'), 'add a subscription');
  await until(() => native(`!!document.querySelector('${group} .acct-form input')`), 'the form');
  await native(`(() => { const i = document.querySelector('${group} .acct-form input'); i.value = 'Work'; document.querySelector('${group} .acct-form').requestSubmit(); })()`);
  await until(() => native(`[...document.querySelectorAll('${group} .acct-row')].some((r) => /Work/.test(r.textContent) && /work@second\\.example/.test(r.textContent))`), 'signed in as the second account', 20000);
  const work = accountsFile().accounts.find((a) => a.name === 'Work');
  const workDir = path.join(state, 'accounts', work.id);
  assert.equal(fs.readlinkSync(path.join(workDir, 'projects')), path.join(claudeHome, 'projects'), 'chats stay shared');
  assert.ok(!JSON.parse(fs.readFileSync(path.join(workDir, '.claude.json'), 'utf8')).oauthAccount, 'its own sign-in, not the main one');
  console.log('PASS a second Claude subscription signs in and shows who it is');

  // an API key account
  await clickText(group, '.set-btn', 'Add an API key');
  await until(() => native(`document.querySelectorAll('${group} .acct-form input').length === 2`), 'the key form');
  await native(`(() => { const [n, k] = document.querySelectorAll('${group} .acct-form input'); n.value = 'Team key'; k.value = 'sk-ant-team-9876'; document.querySelector('${group} .acct-form').requestSubmit(); })()`);
  await until(() => native(`[...document.querySelectorAll('${group} .acct-row')].some((r) => /Team key/.test(r.textContent) && /9876/.test(r.textContent))`), 'the key account');
  assert.ok(!fs.readFileSync(path.join(state, 'accounts.json'), 'utf8').includes('sk-ant-team-9876'), 'the key is stored encrypted');
  const team = accountsFile().accounts.find((a) => a.name === 'Team key');
  console.log('PASS an API key account is saved, encrypted');
  if (process.env.SHOT) fs.writeFileSync(process.env.SHOT, (await win.webContents.capturePage()).toPNG());
  await native(`document.querySelector('.set-close').click()`);

  // the New session screen: the picker's Account picks Work for the next session
  await until(() => ui(`!!(window.__a = 1) && document.querySelector('#new-model') !== null`), 'GUI ready');
  await ui(`location.hash = '#new'`);
  await until(() => ui(`!document.getElementById('new-model').hidden`), 'New session screen');
  await ui(`document.getElementById('new-model').click()`);
  await until(() => ui(`!!document.querySelector('.model-picker .mp-acct')`), 'the account in the picker');
  await ui(`document.querySelector('.model-picker .mp-acct').click()`);
  await until(() => ui(`!!document.querySelector('.model-picker [data-account="${work.id}"]')`), 'the accounts listed');
  assert.deepEqual(await ui(`[...document.querySelectorAll('.model-picker [data-account] span')].map((s) => s.firstChild.textContent)`), ['Default (This Mac)', 'This Mac', 'Work', 'Team key']);
  await ui(`document.querySelector('.model-picker [data-account="${work.id}"]').click()`);
  await until(() => ui(`/Work/.test(document.getElementById('new-model').textContent)`), 'the button shows the account');
  await ui(`document.addEventListener('keydown', () => {}, { once: true }); document.querySelector('.model-picker') && document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await ui(`(() => { const i = document.getElementById('new-input'); i.value = ''; document.getElementById('new-composer').requestSubmit(); })()`);
  await until(() => slots() === 1, 'the session started');
  assert.equal(envOf(0).dir, workDir, 'it runs signed in as Work');
  assert.equal(envOf(0).key, '');
  console.log('PASS a new session runs on the account picked');

  // the chat moves to the key account: the same conversation again, resumed, with that key
  await until(() => ui(`(() => { const r = document.querySelector('#project-list .session-row[data-agent^="desktop-"]'); return !!r && location.hash.includes('desktop-'); })()`), 'in the session', 20000);
  await sleep(2500); // Synapse finds the conversation (its transcript) to resume
  const sid = envOf(0).args.includes('--resume') ? null : `stand-in-${fs.readFileSync(path.join(ctl, 'slot-0'), 'utf8').trim()}`;
  await ui(`document.querySelector('#project-list .session-row[data-agent^="desktop-"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 80, clientY: 200 }))`);
  await until(() => ui(`[...document.querySelectorAll('.pop-menu button, .pop-menu [role=menuitem]')].some((b) => b.textContent.includes('Continue on Team key'))`), 'Continue on Team key in the menu');
  assert.ok(await ui(`[...document.querySelectorAll('.pop-menu button, .pop-menu [role=menuitem]')].some((b) => b.textContent.trim() === 'Work')`), 'Work is checked as the one in use');
  await ui(`[...document.querySelectorAll('.pop-menu button, .pop-menu [role=menuitem]')].find((b) => b.textContent.includes('Continue on Team key')).click()`);
  await until(() => slots() === 2, 'it started again on the key', 20000);
  assert.equal(envOf(1).key, 'sk-ant-team-9876');
  assert.equal(envOf(1).dir, '');
  assert.ok(envOf(1).args.includes('--resume') && envOf(1).args.includes(sid), `resumed the same conversation: ${envOf(1).args}`);
  console.log('PASS a running chat continues on another account');

  // take turns: each new session the next account
  const { createAccounts } = await import(pathToFileURL(path.join(root, 'app/accounts.mjs')));
  void createAccounts;
})().catch((e) => { failed = true; console.error(e); }).finally(() => { for (const f of fs.readdirSync(ctl).filter((x) => x.startsWith('slot-'))) try { process.kill(Number(fs.readFileSync(path.join(ctl, f), 'utf8'))); } catch {} app.exit(failed ? 1 : 0); });
