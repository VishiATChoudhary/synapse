// Settings > Accounts in a real Electron run, with a stand-in `claude`: a second account signs in through the pane
// (its own CLAUDE_CONFIG_DIR, sharing sessions and transcripts with the usual one), and a session that hits its usage
// limit on the first account starts again on the second, resumes the same conversation and is told to carry on.
const electron = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
if (typeof electron === 'string') {
  const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-acct-')));
  const result = spawnSync(electron, [__filename], { env: { ...process.env, SYNAPSE_ACCT_FIXTURE: fixture }, stdio: 'inherit' });
  fs.rmSync(fixture, { recursive: true, force: true }); process.exit(result.status ?? 1);
}
const { app, BrowserWindow } = electron;
const fixture = process.env.SYNAPSE_ACCT_FIXTURE;
assert.ok(fixture);
const root = path.resolve(__dirname, '../..'), state = path.join(fixture, 'state'), work = path.join(fixture, 'work'), claude = path.join(fixture, 'claude'), bin = path.join(fixture, 'bin');
for (const dir of [state, work, bin, path.join(claude, 'sessions'), path.join(claude, 'projects')]) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(claude, '.login'), 'me@example.com');
fs.writeFileSync(path.join(claude, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, oauthAccount: { emailAddress: 'me@example.com' } }));
const SID = '11111111-2222-4333-8444-555555555555';
// the stand-in: auth status/login/logout per CLAUDE_CONFIG_DIR; a new session registers itself and ends its first
// turn on the usage limit; a resumed one says where it runs and echoes the first prompt it gets
fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh
cfg="$CLAUDE_CONFIG_DIR"
case "$1 $2" in
  "auth status") if [ -f "$cfg/.login" ]; then printf '{"loggedIn":true,"email":"%s"}' "$(cat "$cfg/.login")"; else echo '{"loggedIn":false}'; fi; exit 0;;
  "auth login") echo "Opening browser to sign in"; echo "https://claude.ai/oauth/authorize?test=1"; sleep 1; echo second@example.com > "$cfg/.login"; exit 0;;
  "auth logout") rm -f "$cfg/.login"; exit 0;;
esac
proj="$cfg/projects/$(printf %s "$PWD" | sed 's/[^a-zA-Z0-9]/-/g')"
mkdir -p "$proj"
printf '{"sessionId":"${SID}","pid":%s,"cwd":"%s","status":"idle","startedAt":%s000}' $$ "$PWD" $(date +%s) > "$cfg/sessions/$$.json"
if [ "$1" = "--resume" ]; then echo "RESUMED $2 cfg=[$cfg]"; read line; echo "GOT=[$line]"; sleep 60; exit 0; fi
echo "STARTED cfg=[$cfg]"
now=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
printf '{"type":"user","message":{"content":"hi"},"timestamp":"%s"}\\n' $now > "$proj/${SID}.jsonl"
printf '{"type":"assistant","isApiErrorMessage":true,"error":"rate_limit","timestamp":"%s","message":{"content":[{"type":"text","text":"You have hit your 5-hour limit · resets 3pm (UTC)"}]}}\\n' $now >> "$proj/${SID}.jsonl"
sleep 60
`, { mode: 0o755 });
fs.writeFileSync(path.join(bin, 'tsh'), `#!/bin/sh
export PATH="${bin}:/usr/bin:/bin"
while [ $# -gt 0 ]; do case "$1" in -*c) exec /bin/sh -c "$2";; -*) shift;; *) break;; esac; done
exec /bin/sh "$@"
`, { mode: 0o755 });
Object.assign(process.env, {
  SYNAPSE_HOME: state, SUPERSET_HOME: path.join(fixture, 'superset'), SYNAPSE_CLAUDE_HOME: claude, CLAUDE_CONFIG_DIR: claude, CODEX_HOME: path.join(fixture, 'codex'), SYNAPSE_CLAUDE_CLI: path.join(bin, 'claude'),
  SYNAPSE_CLOUD: 'http://127.0.0.1:9', SYNAPSE_DESKTOP_VIEW: 'gui', SHELL: path.join(bin, 'tsh'), // a login shell that reads no profile: it finds the stand-in, never a real claude
  PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
});
for (const key of Object.keys(process.env)) if (key.startsWith('SYNAPSE_SHOT') || key === 'SYNAPSE_DEBUG' || key === 'SYNAPSE_DEMO' || key === 'ANTHROPIC_API_KEY') delete process.env[key];
fs.writeFileSync(path.join(state, 'shell-path.json'), JSON.stringify({ path: `${bin}:/usr/bin:/bin` })); // the PATH a terminal has: the stand-in first
fs.writeFileSync(path.join(state, 'app.json'), JSON.stringify({ workspaces: [work], skipLogin: true, profiles: { shell: { command: '', label: 'Shell' }, claude: { command: 'claude', label: 'Claude Code' } } }));
process.chdir(work); app.setPath('userData', path.join(fixture, 'electron'));
let win;
const errors = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, label, ms = 20000) { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return; await sleep(100); } throw new Error(`Timed out: ${label}`); }
const js = (code) => win.webContents.executeJavaScript(code, true);
const gui = () => win.webContents.mainFrame.frames.find((f) => f.url.includes('?desktop=1'));
(async () => {
  await import(pathToFileURL(path.join(root, 'app/main.mjs')));
  await until(() => { win = BrowserWindow.getAllWindows()[0]; return win; }, 'window');
  win.webContents.on('console-message', (e) => { if (e.level === 'error') errors.push(e.message); });
  await until(() => gui(), 'GUI frame', 30000);
  await until(() => js(`!!document.querySelector('#desktop-settings')`), 'settings button', 30000);
  await js(`window.__out = ''; synapse.pty.onData(({ data }) => { window.__out += data; }); 1`);

  // the pane: the usual login, then a second one signed in from here
  await js(`document.querySelector('#desktop-settings').click()`);
  await until(() => js(`!!document.querySelector('[data-settings-pane="accounts"]')`), 'settings open');
  await js(`document.querySelector('[data-settings-pane="accounts"]').click()`);
  await until(() => js(`document.querySelectorAll('[data-pane="accounts"] [data-acct]').length === 2`), 'both stacks listed');
  assert.match(await js(`document.querySelector('[data-pane="accounts"] [data-acct="default"] .key-name').textContent`), /me@example\.com/);
  await js(`[...document.querySelectorAll('[data-pane="accounts"] .set-btn')].find((b) => b.textContent === 'Add Claude Code account').click()`);
  await until(() => js(`!!document.querySelector('[data-pane="accounts"] .acct-pending a.key-get:not([hidden])')`), 'sign-in link shown');
  assert.equal(await js(`document.querySelector('[data-pane="accounts"] .acct-pending a.key-get').href`), 'https://claude.ai/oauth/authorize?test=1');
  await until(() => js(`[...document.querySelectorAll('[data-pane="accounts"] [data-acct] .key-name')].some((n) => n.textContent.includes('second@example.com'))`), 'second account added');
  const stack = JSON.parse(fs.readFileSync(path.join(state, 'accounts.json'), 'utf8')).claude;
  const second = stack.order[1], dir = path.join(state, 'accounts', `claude-${second}`);
  assert.equal(fs.readlinkSync(path.join(dir, 'sessions')), path.join(claude, 'sessions'), 'sessions are shared');
  console.log('PASS pane: second account signed in, sharing sessions');
  if (process.env.ACCT_SHOT) { win.setBounds({ width: 1300, height: 900 }); await sleep(600); fs.writeFileSync(`${process.env.ACCT_SHOT}.png`, (await win.webContents.capturePage()).toPNG()); }
  await js(`document.querySelector('#modal .modal-close, #modal [data-close]')?.click(); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); 1`);

  // a session on the usual login hits its limit: it carries on as the second account, same conversation
  await gui().executeJavaScript(`parent.postMessage({ type: 'synapse:desktop-call', request: 'acct-test', action: 'new-session', args: { cwd: ${JSON.stringify(work)}, kind: 'claude' } }, '*'); 1`, true);
  await until(() => js(`window.__out.includes('STARTED cfg=[${claude}]')`), 'first session on the usual login');
  await until(() => js(`window.__out.includes('RESUMED ${SID} cfg=[${dir}]')`), 'resumed on the second account', 30000);
  await until(() => js(`/GOT=\\[[^\\]]*Continue where you left off\\./.test(window.__out)`), 'told to carry on', 20000);
  const after = JSON.parse(fs.readFileSync(path.join(state, 'accounts.json'), 'utf8')).claude.accounts.default;
  assert.ok(after.limitedUntil > Date.now(), 'the usual login rests until it resets');
  console.log('PASS limit: resumed on the second account and carried on');

  assert.deepEqual(errors.filter((e) => !/Autofill|favicon/i.test(e)), []);
  console.log('accounts: ok');
  app.exit(0);
})().catch(async (e) => { console.error(e); try { console.error('OUT:', JSON.stringify(await js('window.__out')).slice(-1500)); } catch {} app.exit(1); });
