// ACP end to end in the real app: a new Claude chat over ACP from the GUI, its answer in the timeline, the
// approval card for a permission request (answered from the card), and Stop. Real Claude, isolated app state.
const electron = require('electron');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

if (typeof electron === 'string') {
  const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-acp-')));
  const state = path.join(fixture, 'state'); fs.mkdirSync(state);
  const repo = path.join(fixture, 'acp-repo'); fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '--allow-empty', '-qm', 'x']);
  fs.writeFileSync(path.join(state, 'app.json'), JSON.stringify({ workspaces: [repo], autoSymlink: false, skipLogin: true, acp: true }));
  fs.writeFileSync(path.join(state, 'workspace-ui.json'), JSON.stringify({ 'synapse-mode': 'signal' }));
  const r = spawnSync(electron, [__filename], { env: { ...process.env, ACP_FIXTURE: fixture }, stdio: 'inherit' });
  fs.rmSync(fixture, { recursive: true, force: true }); process.exit(r.status ?? 1);
}

const { app, BrowserWindow } = electron;
const fixture = process.env.ACP_FIXTURE, repo = path.join(fixture, 'acp-repo');
Object.assign(process.env, { SYNAPSE_HOME: path.join(fixture, 'state'), SYNAPSE_USER_DATA: path.join(fixture, 'electron'), SYNAPSE_DESKTOP_VIEW: 'gui', SYNAPSE_CLOUD: 'http://127.0.0.1:9' });
delete process.env.CLAUDECODE;
let win, gui;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ui = (code) => gui.executeJavaScript(code, true);
async function until(check, label, ms = 60000) { const end = Date.now() + ms; while (Date.now() < end) { try { if (await check()) return; } catch {} await sleep(250); } throw new Error(`Timed out: ${label}`); }
const rpc = (action, args = {}) => ui(`new Promise((resolve) => {
  const request = 'test-' + crypto.randomUUID();
  const receive = (e) => { if (e.source !== parent || e.data?.request !== request) return; removeEventListener('message', receive); resolve({ error: e.data.error, value: e.data.value }); };
  addEventListener('message', receive); parent.postMessage({ type: 'synapse:desktop-call', request, action: ${JSON.stringify(action)}, args: ${JSON.stringify(args)} }, '*');
})`).then((r) => { if (r.error) throw new Error(r.error); return r.value; });
const sessionOf = async (id) => (await rpc('state')).sessions?.find((s) => s.id === id);
const calm = async (id) => ['idle', 'done'].includes((await sessionOf(id))?.status);
let id;
const text = () => ui(`document.querySelector('#thread-scroll')?.innerText || ''`);
const shot = async (name) => { const img = await win.webContents.capturePage(); fs.writeFileSync(path.join(os.homedir(), '.synapse-release', `acp-${name}.png`), img.toPNG()); };

(async () => {
  try {
    await import(pathToFileURL(path.resolve(__dirname, '../main.mjs')));
    await until(() => { win = BrowserWindow.getAllWindows()[0]; return win; }, 'window');
    win.setBounds({ width: 1400, height: 950 }); win.show();
    await until(() => { gui = win.webContents.mainFrame.frames.find((f) => f.url.includes('?desktop=1')); return gui; }, 'GUI frame');
    await sleep(2500);
    ({ id } = await rpc('new-session', { cwd: repo, kind: 'claude', model: 'haiku', mode: 'default', prompt: 'Reply with exactly: pong-acp' }));
    console.log('session', id);
    await ui(`location.hash = '#agent=${encodeURIComponent(id)}'`);
    await until(async () => (await sessionOf(id))?.backendId, 'discovered by Synapse');
    await until(async () => /pong-acp[\s\S]*pong-acp/.test(await text()), 'answer in the timeline');
    console.log('PASS answer shows in the chat');
    await until(async () => await calm(id), 'idle after the turn');
    console.log('PASS idle after the turn');
    await shot('chat');
    // a permission request -> the approval card, answered from the card
    await rpc('submit', { id, text: 'Use your Write tool to create note.txt here with the content: from-acp' });
    await until(() => ui(`!document.querySelector('#approval-card').hidden`), 'approval card', 90000);
    console.log('PASS approval card:', JSON.stringify(await ui(`document.querySelector('#approval-card').innerText.slice(0, 200)`)));
    await shot('approval');
    await rpc('keys', { id, key: '1' });
    await until(() => fs.existsSync(path.join(repo, 'note.txt')), 'file written after allowing', 60000);
    console.log('PASS file written after allow:', fs.readFileSync(path.join(repo, 'note.txt'), 'utf8'));
    await until(async () => await calm(id), 'idle again');
    // Stop
    await rpc('submit', { id, text: 'Use your Bash tool to run: sleep 40' });
    await until(async () => ['busy', 'working', 'waiting'].includes((await sessionOf(id))?.status), 'busy');
    await sleep(6000);
    const s = await sessionOf(id);
    if (s.status === 'waiting') await rpc('keys', { id, key: '1' }), await sleep(3000);
    await rpc('interrupt', { id });
    await until(async () => await calm(id), 'idle after Stop', 20000);
    console.log('PASS Stop ends the turn');
    await shot('stopped');
    app.exit(0);
  } catch (e) {
    console.error('FAIL', e.message);
    try { console.error('screen:', JSON.stringify((await rpc('screen', { id })).lines.slice(-15))); } catch {}
    try { await shot('fail'); } catch {}
    app.exit(1);
  }
})();
