// Real Electron test: an agent asks for an image (synapse_image's endpoint, ~/.synapse/media.json), the app makes it
// with the OpenAI key saved in Settings > API keys and saves the file. Run: node tests/gui-media.cjs
const electron = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
if (typeof electron === 'string') {
  const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-media-')));
  const result = spawnSync(electron, [__filename], { env: { ...process.env, SYNAPSE_MEDIA_FIXTURE: fixture }, stdio: 'inherit' });
  fs.rmSync(fixture, { recursive: true, force: true }); process.exit(result.status ?? 1);
}
const { app, BrowserWindow } = electron;
const fixture = process.env.SYNAPSE_MEDIA_FIXTURE; assert.ok(fixture);
const root = path.resolve(__dirname, '../..'), state = path.join(fixture, 'state'), work = path.join(fixture, 'work');
for (const d of [state, work]) fs.mkdirSync(d);
Object.assign(process.env, { SYNAPSE_HOME: state, SYNAPSE_CLOUD: 'http://127.0.0.1:9', SYNAPSE_DESKTOP_VIEW: 'gui', SHELL: '/bin/sh', SYNAPSE_LOGINS_TEST_CRYPTO: '1', SYNAPSE_KEYS_OFFLINE: '1',
  SYNAPSE_MEDIA_FETCH: pathToFileURL(path.join(__dirname, 'media-stub.mjs')).href });
for (const k of Object.keys(process.env)) if (k.startsWith('SYNAPSE_SHOT') || k === 'SYNAPSE_DEMO') delete process.env[k];
fs.writeFileSync(path.join(state, 'app.json'), JSON.stringify({ workspaces: [work], skipLogin: true, profiles: { shell: { command: '', label: 'Shell' } } }));
process.chdir(work); app.setPath('userData', path.join(fixture, 'electron'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, label, ms = 20000) { const end = Date.now() + ms; while (Date.now() < end) { if (await Promise.resolve().then(check).catch(() => false)) return; await sleep(100); } throw new Error(`Timed out: ${label}`); }
let win, failed = false;
const ask = async (action, args) => {
  const at = JSON.parse(fs.readFileSync(path.join(state, 'media.json'), 'utf8'));
  const r = await fetch(`http://127.0.0.1:${at.port}/act`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${at.token}` }, body: JSON.stringify({ agent: 'agent-1', action, args }) });
  return r.json();
};
(async () => {
  await import(pathToFileURL(path.join(root, 'app/main.mjs')));
  await until(() => { win = BrowserWindow.getAllWindows()[0]; return win; }, 'window');
  await until(() => fs.existsSync(path.join(state, 'media.json')), 'media endpoint');
  const none = await ask('image', { prompt: 'a fox' });
  assert.match(none.error, /needs an OpenAI or Google Gemini API key.*Settings > API keys/);
  console.log('PASS without a key: the agent is told where the user adds one');
  await until(() => win.webContents.executeJavaScript(`typeof synapse === 'object'`, true), 'renderer');
  await win.webContents.executeJavaScript(`synapse.keys.set('openai', 'sk-media-test-1234')`, true);
  const made = await ask('image', { prompt: 'a fox', aspect: 'portrait' });
  assert.equal(made.value.status, 'done', JSON.stringify(made));
  assert.equal(fs.readFileSync(made.value.path, 'utf8'), 'PNG:a fox:1024x1536');
  assert.ok(made.value.path.startsWith(path.join(state, 'media')));
  assert.equal(made.value.show, `![a fox](${made.value.path})`);
  console.log('PASS with the OpenAI key: the image is made, saved, and comes back with its show line');
  const bad = await fetch(`http://127.0.0.1:${JSON.parse(fs.readFileSync(path.join(state, 'media.json'), 'utf8')).port}/act`, { method: 'POST', body: '{}' });
  assert.equal(bad.status, 403);
  console.log('PASS the endpoint refuses calls without its token');
})().catch((e) => { failed = true; console.error(e); }).finally(() => app.exit(failed ? 1 : 0));
