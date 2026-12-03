// Real Electron test: one thread across agents. A chat that Codex handed to Claude shows Codex's part above a
// "Switched from Codex" line; picking a Codex model in the chat's picker hands the whole thread (both parts) to a new
// Codex, which starts in the same place on that model with a first prompt naming the file that holds it.
// Run: SYNAPSE_APP_PORT=<free port> ./node_modules/.bin/electron tests/gui-handoff.cjs
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '../..');
const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-gui-handoff-')));
const state = path.join(fixture, 'state'), bin = path.join(fixture, 'bin'), home = path.join(fixture, 'home'), claudeHome = path.join(fixture, 'claude'), proj = path.join(fixture, 'alpha');
for (const d of [state, bin, proj, path.join(home, '.codex'), path.join(claudeHome, 'sessions'), path.join(state, 'handoffs')]) fs.mkdirSync(d, { recursive: true });
const log = path.join(fixture, 'started'), typed = path.join(fixture, 'typed-codex');
// an earlier handoff, from Codex to this Claude
const key = 'a1b2c3d4e5f60718';
fs.writeFileSync(path.join(state, 'handoffs', `${key}.json`), JSON.stringify({ kind: 'codex', name: 'codex', model: 'GPT B', title: 'Set up the repo', at: Date.now(), messages: [
  { role: 'user', text: 'Set up the repo', ts: new Date(Date.now() - 600000).toISOString() },
  { role: 'assistant', text: 'Codex said hello and set it up.', ts: new Date(Date.now() - 590000).toISOString() },
] }));
// stand-in Claude: a session file and a transcript that starts with that handoff
fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
fs.appendFileSync(${JSON.stringify(log)}, 'claude|' + process.argv.slice(2).join(' ') + '|\\n');
const sid = 'tm-' + process.pid, proj = ${JSON.stringify(path.join(claudeHome, 'projects', 'x'))};
fs.mkdirSync(proj, { recursive: true });
const line = (type, content, i) => JSON.stringify({ type, uuid: 'u' + i, timestamp: new Date(Date.now() - 300000 + i * 1000).toISOString(), cwd: process.cwd(), sessionId: sid, message: { role: type, content } });
fs.writeFileSync(path.join(proj, sid + '.jsonl'), [
  line('user', 'Synapse handoff ${key}: the user switched this conversation from Codex (GPT B) to you, Claude. Everything said so far is in /x.md.', 0),
  line('assistant', [{ type: 'text', text: 'I have the context and am ready.' }], 1),
  line('user', 'Check the browser fallback', 2),
  line('assistant', [{ type: 'text', text: 'Noted, thanks.' }], 3),
].join('\\n') + '\\n');
fs.writeFileSync(path.join(${JSON.stringify(path.join(claudeHome, 'sessions'))}, process.pid + '.json'), JSON.stringify({ sessionId: sid, pid: process.pid, cwd: process.cwd(), status: 'idle', startedAt: Date.now(), updatedAt: Date.now() }));
process.stdin.resume(); setInterval(() => {}, 1000);
`, { mode: 0o755 });
fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/sh\nprintf 'codex|%s|\\n' "$*" >> ${JSON.stringify(log)}\nwhile IFS= read -r l; do printf '%s\\n' "$l" >> ${JSON.stringify(typed)}; done\n`, { mode: 0o755 });
fs.writeFileSync(path.join(home, '.codex', 'models_cache.json'), JSON.stringify({ models: [{ slug: 'gpt-a', display_name: 'GPT A', visibility: 'list', priority: 1 }, { slug: 'gpt-b', display_name: 'GPT B', visibility: 'list', priority: 2 }] }));
const profiles = { claude: { command: path.join(bin, 'claude'), label: 'Claude' }, codex: { command: path.join(bin, 'codex'), label: 'Codex' } };
fs.writeFileSync(path.join(state, 'app.json'), JSON.stringify({ workspaces: [proj], skipLogin: true, profiles }));
Object.assign(process.env, { HOME: home, SYNAPSE_HOME: state, SYNAPSE_CLAUDE_HOME: claudeHome, SYNAPSE_CLOUD: 'http://127.0.0.1:9', SYNAPSE_DESKTOP_VIEW: 'gui', SHELL: '/bin/sh', PATH: `${bin}:${process.env.PATH}` });
for (const k of Object.keys(process.env)) if (k.startsWith('SYNAPSE_SHOT') || k === 'SYNAPSE_DEBUG' || k === 'SYNAPSE_DEMO') delete process.env[k];
process.chdir(proj);
app.setPath('userData', path.join(fixture, 'electron'));
let win, failed = false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, label, ms = 30000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (await Promise.resolve().then(check).catch(() => false)) return; await sleep(100); }
  throw new Error(`Timed out: ${label}`);
}
const ui = (code) => { const f = win.webContents.mainFrame.frames.find((x) => x.url.includes('?desktop=1')); return Promise.race([f.executeJavaScript(code, true), sleep(3000).then(() => { throw new Error('frame did not answer'); })]); };
const started = () => { try { return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => l.split('|')); } catch { return []; } };
const text = (sel) => ui(`[...document.querySelectorAll(${JSON.stringify(sel)})].map((n) => n.textContent.replace(/\\s+/g, ' ').trim())`);

(async () => {
  await import(pathToFileURL(path.join(root, 'app/main.mjs')));
  await until(async () => { win = BrowserWindow.getAllWindows()[0]; return win; }, 'app window');
  win.setBounds({ width: 1400, height: 950 }); win.show();
  await until(() => win.webContents.mainFrame.frames.some((f) => f.url.includes('?desktop=1')), 'GUI frame');
  await until(() => ui(`!!document.querySelector('#new-model')`), 'GUI ready');
  await until(async () => { if (await ui(`!document.getElementById('new-view').hidden`)) return true; await ui(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', metaKey: true, bubbles: true }))`); await sleep(400); return false; }, 'New session screen');
  await ui(`document.getElementById('new-start').click()`);
  await until(() => started().some((l) => l[0] === 'claude'), 'claude started');

  // the thread Codex began shows above the line, Claude's part below it
  await until(async () => (await text('.handoff-divider')).length === 1, 'handoff line', 40000);
  assert.match((await text('.handoff-divider'))[0], /^Switched from Codex · GPT B to Claude/);
  await until(async () => (await text('#message-list .message')).some((t) => t.includes('Noted, thanks.')), 'Claude part');
  const all = await text('#message-list .message, #message-list .handoff-divider');
  const at = (s) => all.findIndex((t) => t.includes(s));
  assert.ok(at('Codex said hello') >= 0 && at('Codex said hello') < at('Switched from') && at('Switched from') < at('Check the browser fallback'), `order: ${JSON.stringify(all)}`);
  assert.equal(all.some((t) => t.includes('Synapse handoff')), false, 'the handoff prompt itself is not shown');
  await until(async () => (await text('.session-row')).some((t) => t.startsWith('Set up the repo')), 'the thread keeps its name, not the handoff prompt');
  console.log('PASS thread: Codex part, then "Switched from Codex · GPT B", then Claude part');
  if (process.env.HANDOFF_SHOT) { await sleep(600); fs.writeFileSync(process.env.HANDOFF_SHOT, (await win.webContents.capturePage()).toPNG()); }

  // hand it on to Codex on GPT A: the whole thread goes in a file, the first prompt names it
  await until(() => ui(`document.getElementById('provider-label').classList.contains('pickable')`), 'model chip');
  await ui(`document.getElementById('provider-label').click()`);
  await until(() => ui(`!!document.querySelector('.model-picker.in-chat')`), 'chat picker');
  assert.equal(await ui(`getComputedStyle(document.querySelector('.model-picker .mp-rail')).display`), 'flex', 'the agent rail shows in a chat');
  await ui(`document.querySelector('.model-picker [data-kind="codex"]').click()`);
  await until(() => ui(`[...document.querySelectorAll('.model-picker .mp-model')].some((b) => b.textContent.includes('GPT A'))`), 'codex models');
  if (process.env.HANDOFF_SHOT) fs.writeFileSync(process.env.HANDOFF_SHOT.replace(/\.png$/, '-picker.png'), (await win.webContents.capturePage()).toPNG());
  // what the screen shows through the switch, every 30 ms: it must never blank, jump to another view or lose the row
  await ui(`window.__frames = []; window.__probe = setInterval(() => { const q = (s) => document.querySelector(s); window.__frames.push([Math.round(performance.now()), 
    q('#thread-view')?.hidden ? 'nothread' : 'thread', document.querySelectorAll('#message-list .message').length, q('.boot') ? 'boot:' + q('.boot').dataset.phase : '-',
    document.querySelectorAll('.session-row').length, (q('.session-row.active, .session-row[aria-current]')?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 20),
    q('.content-area')?.classList.contains('switching') ? 'anim' : '', q('#new-view')?.hidden === false ? 'NEW' : '', q('.empty-state') ? 'EMPTY' : ''].join('|')); }, 30)`);
  await ui(`[...document.querySelectorAll('.model-picker .mp-model')].find((b) => b.textContent.includes('GPT A')).click()`);
  await sleep(5000);
  const frames = await ui(`clearInterval(window.__probe), window.__frames`);
  const runs = []; for (const f of frames.map((x) => x.replace(/^\d+\|/, ''))) if (runs.at(-1)?.[0] !== f) runs.push([f, 1]); else runs.at(-1)[1]++;
  const shown = runs.map(([f, n]) => `${String(n * 30).padStart(5)}ms ${f}`).join('\n');
  for (const [f] of runs) {
    const [thread, count, boot, , , , nw, empty] = f.split('|');
    assert.ok(thread === 'thread' && Number(count) > 0 && boot === '-' && !nw && !empty, `the switch blinked:\n${shown}`);
  }
  assert.match((await text('.handoff-divider')).at(-1), /^Switched from Claude/, 'the new line shows at once');
  console.log('PASS no blink: the conversation stays on screen through the switch, a "Switched from Claude" line under it');
  await until(() => started().some((l) => l[0] === 'codex'), 'codex started');
  assert.match(started().find((l) => l[0] === 'codex')[1], /-m gpt-a/);
  await until(() => fs.existsSync(typed) && fs.readFileSync(typed, 'utf8').includes('Synapse handoff'), 'handoff prompt sent to codex', 40000);
  const md = /is in (\S+\.md)\./.exec(fs.readFileSync(typed, 'utf8'))[1];
  const body = fs.readFileSync(md, 'utf8');
  for (const s of ['Set up the repo', 'Codex said hello', 'Check the browser fallback', 'Noted, thanks.']) assert.ok(body.includes(s), `handoff file has "${s}"`);
  assert.equal(body.includes('Synapse handoff'), false, 'no handoff prompt inside the handoff');
  console.log('PASS handoff: Codex starts on GPT A with the whole thread (both parts) in its handoff file');
})().catch((e) => { failed = true; console.error(e); }).finally(() => { fs.rmSync(fixture, { recursive: true, force: true }); app.exit(failed ? 1 : 0); });
