#!/usr/bin/env node
// Synapse's local workspace and canvas share the same live agents and message store.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { exec, execFile, spawn } from 'node:child_process';
import { DATA, FILES, readJSON, writeJSON, readAgentMessages, renameAgent, renameProject, listAgents, postMessage, ownerFromRemote } from './lib.mjs';
import { createEdge, removeEdge, setMode, endTalk, allowTalkRequest, dismissTalkRequest } from './ops.mjs';
import { createDiscovery } from './discovery.mjs';
import { slashItems } from './commands.mjs';
import * as plan from './plan.mjs';
import * as remote from './remote.mjs';
import * as talk from './talk.mjs';
import * as rooms from './rooms.mjs';
import { notes, saveLocal } from './notes.mjs';
import { writeHandoff, expandHandoffs } from './handoff.mjs';

const PORT = Number(process.env.PORT || 4747);
const discovery = createDiscovery();
// listen first: /api/state waits for a scan itself, so the app's GUI is not held up by the first full one
const firstScan = discovery.refresh().catch(() => {});
const agents = () => discovery.agents;

// Seed the demo state once: links and a few messages between the fixture agents.
if (process.env.SYNAPSE_DEMO && !fs.existsSync(FILES.edges)) {
  await firstScan;
  const { DEMO_EDGES, DEMO_MESSAGES, DEMO_LAYOUT } = await import('./demo.mjs');
  const all = agents();
  const by = (n) => all.find((a) => a.name === n);
  for (const [f, t] of DEMO_EDGES) createEdge(by(f), by(t));
  const msgs = DEMO_MESSAGES.map(([f, t, text], i) => ({ id: `m${i}`, from: by(f).id, fromName: f, to: by(t).id, toName: t, text, t: Date.now() - (3 - i) * 60_000, delivered: true }));
  writeJSON(FILES.messages, msgs);
  writeJSON(FILES.layout, Object.fromEntries(Object.entries(DEMO_LAYOUT).map(([n, [x, y]]) => [by(n).id, { x, y }])));
}
const ROOT = path.dirname(fileURLToPath(import.meta.url));
// the GitHub user or org that owns a checkout's origin (https or ssh remote); cached, null when not on GitHub
const owners = new Map();
function githubOwner(dir) {
  if (!dir || !path.isAbsolute(dir)) return Promise.resolve(null);
  const hit = owners.get(dir);
  if (hit && Date.now() - hit.at < 600_000) return hit.owner;
  const owner = new Promise((resolve) => execFile('git', ['-C', dir, 'config', '--get', 'remote.origin.url'], { timeout: 3000 }, (err, out) => resolve(err ? null : ownerFromRemote(out))));
  owners.set(dir, { at: Date.now(), owner });
  return owner;
}
// GitHub owner pictures, fetched once and kept in memory and on disk (~/.synapse/avatars), so the sidebar shows
// them at once instead of a redirect to github.com on every load; refreshed in the background after a week.
// github.com/<owner>.png leads to the picture by account id; the by-name avatar address shows the default for some orgs
const AVATARS = path.join(DATA, 'avatars'), avatars = new Map();
function fetchAvatar(owner, file) {
  const got = fetch(`https://github.com/${encodeURIComponent(owner)}.png?size=96`, { signal: AbortSignal.timeout(8000) })
    .then(async (r) => {
      if (!r.ok) throw new Error(String(r.status));
      const buf = Buffer.from(await r.arrayBuffer()), type = (r.headers.get('content-type') || 'image/png').split(';')[0];
      if (!buf.length || !type.startsWith('image/')) throw new Error('no image');
      fs.mkdirSync(AVATARS, { recursive: true }); fs.writeFileSync(file, buf);
      return { buf, type, at: Date.now() };
    })
    .catch(() => null);
  return got;
}
function ownerAvatar(owner) {
  if (!owner || !/^[\w.-]{1,39}$/.test(owner)) return null;
  const hit = avatars.get(owner);
  if (hit) return hit;
  const file = path.join(AVATARS, `${owner.toLowerCase()}.img`);
  let st = null; try { st = fs.statSync(file); } catch {}
  if (st) {
    const pic = { buf: fs.readFileSync(file), type: 'image/png', at: st.mtimeMs };
    avatars.set(owner, pic);
    if (Date.now() - st.mtimeMs > 7 * 86400_000) fetchAvatar(owner, file).then((p) => { if (p) avatars.set(owner, p); });
    return pic;
  }
  const pending = fetchAvatar(owner, file).then((p) => { if (p) avatars.set(owner, p); else setTimeout(() => avatars.delete(owner), 600_000); return p; });
  avatars.set(owner, pending);
  return pending;
}
const STATIC = new Map([
  ['/', ['public/workspace.html', 'text/html']],
  ['/index.html', ['public/workspace.html', 'text/html']],
  ['/canvas', ['public/index.html', 'text/html']],
  ['/canvas.html', ['public/index.html', 'text/html']],
  ['/workspace.css', ['public/workspace.css', 'text/css']],
  ['/workspace.mjs', ['public/workspace.mjs', 'text/javascript']],
  ['/notebook.mjs', ['public/notebook.mjs', 'text/javascript']],
  ['/vendor/mermaid.min.js', ['public/vendor/mermaid.min.js', 'text/javascript']], // draws ```mermaid diagrams in the chat
  ['/activity.mjs', ['public/activity.mjs', 'text/javascript']],
  ['/file', ['public/file.html', 'text/html']],
  ['/file.mjs', ['public/file.mjs', 'text/javascript']],
  ['/activity.css', ['public/activity.css', 'text/css']],
  ['/tokens.css', ['tokens.css', 'text/css']],
]);
// Agent talk conversations for the canvas, both sides. `live` says what the thread is doing right now:
// on my side whether a fork is answering or a question waits, on hers what my machine last reported.
const MONTH = 30 * 24 * 3600_000;
function talks({ open = false } = {}) {
  const s = readJSON(FILES.talks, {});
  const running = new Set((s.running || []).map((r) => r.conv)), queued = new Set((s.queue || []).map((j) => j.conv));
  return (s.conversations || [])
    .filter((c) => (open ? c.status === 'open' : c.status === 'open' || Date.now() - (c.lastAt || 0) < MONTH))
    .map(({ forkSession, ...c }) => {
      const waiting = c.turns?.findLast((t) => t.a == null);
      const live = c.status !== 'open' ? 'ended' : c.role === 'owner'
        ? running.has(c.id) ? 'answering' : queued.has(c.id) ? 'queued' : 'open'
        : waiting ? waiting.state || 'queued' : 'open';
      return { ...c, live };
    });
}

// the canvas only needs who, which agents and what is happening; texts come from GET /api/talks
const brief = ({ turns, ...c }) => ({ ...c, asked: turns?.length || 0 });
// a friend's agent wants to ask one of mine that is shared read only: Allow / Not now on the target agent
const talkRequests = () => talk.openRequests(readJSON(FILES.talks, {})).map(({ id, peerName, peerHandle, target, targetName, asker, askerName, at }) => ({ id, peerName, peerHandle, target, targetName, asker, askerName, at }));
const state = () => ({
  agents: agents(), talks: talks({ open: true }).map(brief), talkRequests: talkRequests(), edges: readJSON(FILES.edges, []), layout: readJSON(FILES.layout, {}), hidden: readJSON(FILES.canvasHidden, []),
  demo: !!process.env.SYNAPSE_DEMO,
  messageRevision: fs.existsSync(FILES.messages) ? fs.statSync(FILES.messages).mtimeMs : 0,
});

// --- SSE ---
const clients = new Set();
const send = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
const broadcast = (event, data) => clients.forEach((c) => send(c, event, data));

let lastSig = '';
function broadcastState() {
  const s = state();
  const sig = JSON.stringify([s.agents.map((a) => [a.id, a.status, a.name, a.lastActivity, a.transcriptAt]), s.edges, s.messageRevision, s.talks, s.talkRequests]);
  if (sig !== lastSig) { lastSig = sig; broadcast('state', s); }
}
const discoveryTimer = setInterval(async () => {
  if (!clients.size) return;
  try { await discovery.refresh(); broadcastState(); }
  catch (error) { console.error(`Agent discovery: ${error.message}`); }
}, 1000);


// Multiplayer: exchange agents and shared context with friends' machines every few seconds.
// The state loop above notices what changed (their agents, links they drew) and pushes it to the canvas.
let syncError = null;
const remoteTimer = setInterval(() => {
  if (!remote.isConnected()) return;
  remote.sync().then(() => { syncError = null; }, (e) => { syncError = e.message; });
}, Number(process.env.SYNAPSE_SYNC_MS || 3000));
// Friends' agents ask ours questions: start what is queued, close what can no longer go on.
// First, whatever the previous server was answering when it stopped is lost: end it and clean up.
try { talk.recover(); } catch {}
const talkTimer = setInterval(() => { talk.tick().catch(() => {}); rooms.tick().catch(() => {}); }, Number(process.env.SYNAPSE_SYNC_MS || 3000));

// The hook only ever appends to the events log; nothing reads old lines, so keep it short (at start, then hourly)
function trimEvents() {
  try {
    if (fs.statSync(FILES.events).size < 1 << 20) return;
    const lines = fs.readFileSync(FILES.events, 'utf8').split('\n').filter(Boolean).slice(-1000);
    const tmp = `${FILES.events}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${lines.join('\n')}\n`); fs.renameSync(tmp, FILES.events);
  } catch {}
}
trimEvents();
setInterval(trimEvents, 60 * 60_000).unref();
// Context flow events written by the hook become edge pulses in the UI.
let eventsSize = fs.existsSync(FILES.events) ? fs.statSync(FILES.events).size : 0;
const flowTimer = setInterval(() => {
  if (!fs.existsSync(FILES.events)) return;
  const size = fs.statSync(FILES.events).size;
  if (size <= eventsSize) { eventsSize = size; return; }
  const buf = Buffer.alloc(size - eventsSize);
  const fd = fs.openSync(FILES.events, 'r');
  fs.readSync(fd, buf, 0, buf.length, eventsSize);
  fs.closeSync(fd);
  eventsSize = size;
  for (const l of buf.toString().split('\n')) if (l) try { broadcast('flow', JSON.parse(l)); } catch {}
}, 400);

// --- HTTP ---
function body(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let data = '', size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) return reject(Object.assign(new Error('Request is too large.'), { status: 413 }));
      data += chunk;
    });
    req.on('error', reject);
    req.on('end', () => {
      try {
        const value = JSON.parse(data || '{}');
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
        resolve(value);
      } catch { reject(Object.assign(new Error('Send a valid JSON object.'), { status: 400 })); }
    });
  });
}
const json = (res, code, v) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };

// ---------- files ----------
// paths agents mention are resolved against that agent's cwd: "~/x", "/abs/x", "src/x.ts:12"
const FILE_MAX = 1_000_000;
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', ico: 'image/x-icon', bmp: 'image/bmp', avif: 'image/avif', pdf: 'application/pdf', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav' };
const extOf = (f) => path.extname(f).slice(1).toLowerCase();
function resolveFile(cwd, raw) {
  let p = String(raw || '').trim().replace(/^file:\/\//, '').replace(/(#L\d+(-L?\d+)?|:\d+(:\d+)?(-\d+)?)$/, '');
  if (!p) return null;
  if (p === '~' || p.startsWith('~/')) p = path.join(os.homedir(), p.slice(1));
  return path.resolve(cwd || os.homedir(), p);
}
const stat = (f) => { try { return fs.statSync(f); } catch { return null; } };
// the canvas only answers to its own host, so a rebinding DNS name can't read files through it
// and only to its own page: other sites can't read, open or proxy through it (Origin / Sec-Fetch-Site)
const localHost = (req) => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.host || '');
const ownPage = (req) => localHost(req) && /^(same-origin|none|)$/.test(req.headers['sec-fetch-site'] || '')
  && (!req.headers.origin || req.headers.origin.replace(/^https?:\/\//, '') === req.headers.host);

async function handleRequest(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  res.setHeader('x-content-type-options', 'nosniff');
  if (p.startsWith('/api/')) await firstScan; // the page itself loads meanwhile
  const hostname = new URL(`http://${req.headers.host || 'localhost'}`).hostname;
  if (!['localhost', '127.0.0.1', '[::1]'].includes(hostname)) return json(res, 403, { error: 'Use the local Synapse address.' });
  // Browser-originated writes must come from this local app, including the legacy canvas.
  if (!['GET', 'HEAD'].includes(req.method)) {
    const origin = req.headers.origin;
    if (req.headers['sec-fetch-site'] === 'cross-site' || (origin && !['http://localhost:', 'http://127.0.0.1:'].some((base) => origin === base + server.address().port))) {
      return json(res, 403, { error: 'Open Synapse on localhost to make changes.' });
    }
  }

  if (STATIC.has(p) && ['GET', 'HEAD'].includes(req.method)) {
    const [file, type] = STATIC.get(p);
    res.writeHead(200, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-cache' });
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(path.join(ROOT, file)).pipe(res);
  }
  // bundled fonts, so the canvas makes no third-party requests
  // pdf.js for the file viewer, from the desktop app's dependencies (not there when the server runs on its own)
  const pdfjs = p.match(/^\/pdfjs\/((?:build|web|cmaps|standard_fonts|wasm|iccs)\/[\w./-]+)$/);
  if (pdfjs && !pdfjs[1].includes('..') && ['GET', 'HEAD'].includes(req.method)) {
    const file = path.join(ROOT, 'app', 'node_modules', 'pdfjs-dist', pdfjs[1]), st = stat(file);
    if (!st?.isFile()) { res.writeHead(404); return res.end(); }
    const type = { mjs: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', wasm: 'application/wasm', json: 'application/json' }[extOf(file)] || 'application/octet-stream';
    res.writeHead(200, { 'content-type': type, 'content-length': st.size, 'cache-control': 'max-age=86400' });
    return req.method === 'HEAD' ? res.end() : fs.createReadStream(file).pipe(res);
  }
  // pdf-lib, which writes text edits into a pdf
  if (p === '/pdf-lib.mjs' && ['GET', 'HEAD'].includes(req.method)) {
    const file = path.join(ROOT, 'app', 'node_modules', 'pdf-lib', 'dist', 'pdf-lib.esm.min.js'), st = stat(file);
    if (!st?.isFile()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'text/javascript', 'content-length': st.size, 'cache-control': 'max-age=86400' });
    return req.method === 'HEAD' ? res.end() : fs.createReadStream(file).pipe(res);
  }
  // a pdf the viewer annotated or filled in, as bytes; same mtime rule as text saves
  if (p === '/api/file/bytes' && req.method === 'POST') {
    if (!ownPage(req)) return json(res, 403, { error: 'forbidden' });
    const file = resolveFile('', url.searchParams.get('path')), st = file && stat(file);
    if (!st?.isFile() || extOf(file) !== 'pdf') return json(res, 400, { error: 'not a pdf' });
    if (!url.searchParams.get('force') && Math.abs(st.mtimeMs - Number(url.searchParams.get('mtime'))) > 1) return json(res, 409, { error: 'changed on disk', mtime: st.mtimeMs });
    const chunks = []; let size = 0;
    for await (const chunk of req) { size += chunk.length; if (size > 256 << 20) return json(res, 413, { error: 'too large' }); chunks.push(chunk); }
    const bytes = Buffer.concat(chunks);
    if (bytes.subarray(0, 5).toString() !== '%PDF-') return json(res, 400, { error: 'not a pdf' });
    const tmp = `${file}.synapse-${process.pid}.tmp`;
    fs.writeFileSync(tmp, bytes); fs.renameSync(tmp, file);
    return json(res, 200, { mtime: fs.statSync(file).mtimeMs });
  }
  const font = p.match(/^\/fonts\/([a-z-]+\.woff2)$/);
  if (font) {
    const file = path.join(ROOT, 'public', 'fonts', font[1]);
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'font/woff2', 'cache-control': 'max-age=31536000' });
    return fs.createReadStream(file).pipe(res);
  }
  const logo = p.match(/^\/logos\/([a-z-]+\.svg)$/); // agent logos, shared with the desktop renderer
  if (logo) {
    const file = path.join(ROOT, 'app', 'renderer', 'logos', logo[1]);
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'max-age=86400' });
    return fs.createReadStream(file).pipe(res);
  }
  // a project's notes for its agents: the local AGENTS.local.md (edited here) and its own AGENTS.md (notes.mjs)
  if (p === '/api/notes') {
    if (!ownPage(req)) return json(res, 403, { error: 'forbidden' });
    try {
      if (req.method === 'POST') { const q = await body(req); return json(res, 200, saveLocal(String(q.dir || ''), q.text)); }
      const n = notes(url.searchParams.get('dir') || '');
      return n ? json(res, 200, n) : json(res, 404, { error: 'That folder is gone' });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/avatar' && req.method === 'GET') { // a project's GitHub owner picture, like T3 shows; 404 if none
    const pic = await ownerAvatar(await githubOwner(url.searchParams.get('dir') || ''));
    if (!pic) { res.writeHead(404, { 'cache-control': 'max-age=600' }); return res.end(); }
    res.writeHead(200, { 'content-type': pic.type, 'content-length': pic.buf.length, 'cache-control': 'max-age=604800' });
    return res.end(pic.buf);
  }
  if (p === '/api/plans' && req.method === 'POST') { // a shared plan from the GUI, as synapse_plan_start would
    const { from, agents: with_ = [], goal } = await body(req);
    const me = agents().find((a) => a.id === from);
    if (!me) return json(res, 404, { error: 'That agent is not running.' });
    try { const out = plan.start(me, { goal, agents: Array.isArray(with_) ? with_.map(String).slice(0, 12) : [] }); lastSig = ''; broadcast('state', state()); return json(res, 200, out); }
    catch (error) { return json(res, 400, { error: error.message }); }
  }
  if (p === '/api/commands' && req.method === 'GET') { // the / menu: built-in commands, your commands, skills
    const kind = url.searchParams.get('kind') === 'codex' ? 'codex' : 'claude', cwd = url.searchParams.get('cwd') || '';
    return json(res, 200, { items: slashItems(kind, cwd && path.isAbsolute(cwd) && fs.existsSync(cwd) ? cwd : '') });
  }
  if (p === '/api/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    clients.add(res);
    send(res, 'state', state());
    const ping = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => { clients.delete(res); clearInterval(ping); });
    return;
  }
  if (p === '/api/state' && req.method === 'GET') {
    await discovery.refresh();
    return json(res, 200, state());
  }

  if (p === '/api/edges' && req.method === 'POST') {
    const { from, to } = await body(req);
    const live = agents();
    const src = live.find((a) => a.id === from), dst = live.find((a) => a.id === to);
    if (!src || !dst || from === to) return json(res, 400, { error: 'bad endpoints' });
    let made;
    try { made = createEdge(src, dst); } catch (error) { return json(res, 400, { error: error.message }); }
    const { edge, created } = made;
    if (!created) return json(res, 409, { error: 'exists' });
    lastSig = '';
    broadcast('state', state());
    return json(res, 201, edge);
  }
  // ---- multiplayer
  if (p === '/api/remote' && req.method === 'GET') {
    // `talk`: paired through a synapse request, so a share to them may be switched to talk
    const f = remote.friends(), peers = remote.config().peers || {};
    return json(res, 200, { ...f, friends: f.friends.map((x) => ({ ...x, talk: peers[x.machineId]?.via === 'request' })), syncError });
  }
  if (p === '/api/remote/invite' && req.method === 'POST') {
    try { return json(res, 200, await remote.invite({ name: (await body(req)).name })); }
    catch (e) { return json(res, 502, { error: e.message }); }
  }
  if (p === '/api/remote/join' && req.method === 'POST') {
    const b = await body(req);
    try { const out = await remote.join(b.code, { name: b.name }); lastSig = ''; return json(res, 200, out); }
    catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/remote/name' && req.method === 'POST') return json(res, 200, remote.setName((await body(req)).name));
  if (p === '/api/remote/unfriend' && req.method === 'POST') {
    try { const out = remote.unfriend((await body(req)).machineId); lastSig = ''; broadcast('state', state()); return json(res, 200, out); }
    catch (e) { return json(res, 404, { error: e.message }); }
  }

  // ---- agent talk: a friend's questions and answers, and switches only the canvas page itself may use
  if ((p === '/api/talks' || p.startsWith('/api/talks/') || p.startsWith('/api/talk-requests/') || /^\/api\/edges\/[^/]+\/mode$/.test(p)) && !ownPage(req)) return json(res, 403, { error: 'forbidden' });
  const treq = p.match(/^\/api\/talk-requests\/([\w-]+)\/(allow|dismiss)$/);
  if (treq && req.method === 'POST') {
    let out;
    try { out = treq[2] === 'allow' ? allowTalkRequest(treq[1]) : dismissTalkRequest(treq[1]); } catch (e) { return json(res, 409, { error: e.message }); }
    lastSig = '';
    broadcast('state', state());
    return json(res, 200, out);
  }
  const mode = p.match(/^\/api\/edges\/([\w-]+)\/mode$/);
  if (mode && req.method === 'POST') {
    let out;
    try { out = setMode(mode[1], (await body(req)).mode); } catch (e) { return json(res, 409, { error: e.message }); }
    // back to sync ends what was open over this share
    try { talk.reconcile(); talk.tick().catch(() => {}); } catch {}
    lastSig = '';
    broadcast('state', state());
    return json(res, 200, out.edge);
  }
  // ---- rooms: group chats of people and their agents (agents answer read only when @mentioned)
  if (p.startsWith('/api/rooms')) {
    const parts = p.split('/').slice(3).map(decodeURIComponent); // [id?, sub?, arg?]
    try {
      if (!parts[0] && req.method === 'GET') {
        const f = remote.friends();
        return json(res, 200, { me: rooms.me(), rooms: rooms.list(), agents: rooms.joinable(), friends: f.friends.map((x) => ({ machine: x.machineId, name: x.name, online: x.online })) });
      }
      const b = req.method === 'GET' || req.method === 'DELETE' ? {} : await body(req);
      if (!parts[0] && req.method === 'POST') return json(res, 200, rooms.create({ name: b.name, agents: Array.isArray(b.agents) ? b.agents : [] }));
      const id = parts[0];
      if (!parts[1] && req.method === 'GET') return json(res, 200, rooms.get(id));
      if (!parts[1] && req.method === 'DELETE') return json(res, 200, rooms.leave(id));
      if (parts[1] === 'messages' && req.method === 'POST') { const out = rooms.post(id, b.text); rooms.tick().catch(() => {}); return json(res, 200, out); }
      if (parts[1] === 'agents' && req.method === 'POST') return json(res, 200, rooms.addAgent(id, b.agent));
      if (parts[1] === 'agents' && req.method === 'DELETE') return json(res, 200, rooms.removeAgent(id, parts[2]));
      if (parts[1] === 'members' && req.method === 'POST') return json(res, 200, rooms.addMember(id, b.machine));
      return json(res, 404, { error: 'Not found.' });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/talks' && req.method === 'GET') return json(res, 200, talks());
  if (p === '/api/talks/usage' && req.method === 'GET') return json(res, 200, talk.usage());
  const endT = p.match(/^\/api\/talks\/([\w-]+)\/end$/);
  if (endT && req.method === 'POST') {
    const c = talks().find((x) => x.id === endT[1]);
    if (!c) return json(res, 404, { error: 'No such conversation.' });
    try {
      // my agent answering: end it here and tell her machine. Mine asking: end it as the asker would.
      if (c.role === 'owner') talk.endConversation(c.id, 'owner');
      else endTalk(listAgents().find((a) => a.id === c.asker) || { id: c.asker, name: c.askerName }, c.id);
      await talk.tick().catch(() => {});
    } catch (e) { return json(res, 409, { error: e.message }); }
    lastSig = '';
    broadcast('state', state());
    return json(res, 200, { ended: true });
  }

  const del = p.match(/^\/api\/edges\/([\w-]+)$/);
  if (del && req.method === 'DELETE') {
    removeEdge(del[1]);
    try { talk.reconcile(); talk.tick().catch(() => {}); } catch {}
    lastSig = '';
    broadcast('state', state());
    return json(res, 200, { ok: true });
  }
  // hide agents from the canvas, or show them again: { ids, hidden }; { all: true, hidden: false } shows every one
  if (p === '/api/canvas/hidden' && req.method === 'POST') {
    const b = await body(req), now = new Set(readJSON(FILES.canvasHidden, []));
    const ids = b.all ? [...now] : (Array.isArray(b.ids) ? b.ids : []).filter((id) => typeof id === 'string');
    for (const id of ids) b.hidden ? now.add(id) : now.delete(id);
    writeJSON(FILES.canvasHidden, [...now]);
    lastSig = '';
    broadcast('state', state());
    return json(res, 200, { hidden: [...now] });
  }
  if (p === '/api/layout' && req.method === 'POST') {
    writeJSON(FILES.layout, { ...readJSON(FILES.layout, {}), ...(await body(req)) });
    return json(res, 200, { ok: true });
  }
  // end an agent running in one of your terminals (Tidy up, after it sat idle long enough): only a discovered local agent,
  // only while its process is still the one discovered, never one that is working or waiting for you
  const endAgent = p.match(/^\/api\/agents\/([\w-]+)\/end$/);
  if (endAgent && req.method === 'POST') {
    if (!ownPage(req)) return json(res, 403, { error: 'forbidden' });
    const a = agents().find((x) => x.id === endAgent[1]);
    if (!a || a.remote || !Number.isInteger(a.pid) || a.pid <= 1 || a.pid === process.pid) return json(res, 404, { error: 'gone' });
    // tidying up skips a working agent; you closing it yourself (force) ends it whatever it is doing
    const force = !!(await body(req).catch(() => ({})))?.force;
    if (!force && ['busy', 'waiting', 'needs_input'].includes(a.status)) return json(res, 409, { error: 'That agent is working.' });
    try { process.kill(a.pid, 'SIGTERM'); } catch (e) { return json(res, e.code === 'ESRCH' ? 404 : 500, { error: e.code === 'ESRCH' ? 'gone' : e.message }); }
    await discovery.refresh().catch(() => {}); lastSig = ''; broadcast('state', state());
    return json(res, 200, { ok: true });
  }
  const ren = p.match(/^\/api\/agents\/([\w-]+)\/name$/);
  if (ren && req.method === 'POST') {
    const a = agents().find((x) => x.id === ren[1]);
    if (!a) return json(res, 404, { error: 'gone' });
    try {
      const out = renameAgent(a, (await body(req)).name);
      await discovery.refresh();
      lastSig = '';
      broadcast('state', state());
      return json(res, 200, out);
    } catch (e) { return json(res, e.status || 409, { error: e.message }); }
  }
  if (p === '/api/projects/name' && req.method === 'POST') {
    const { key, name } = await body(req);
    if (!agents().some((a) => a.projectKey === key)) return json(res, 404, { error: 'gone' });
    try {
      const out = renameProject(key, name);
      lastSig = '';
      broadcast('state', state());
      return json(res, 200, out);
    } catch (e) { return json(res, 409, { error: e.message }); }
  }
  const message = p.match(/^\/api\/agents\/([\w-]+)\/messages$/);
  if (message && req.method === 'POST') {
    const agent = agents().find((a) => a.id === message[1]);
    if (!agent) return json(res, 404, { error: 'This session has ended. Choose a live session.' });
    const { text } = await body(req);
    if (typeof text !== 'string' || !text.trim() || text.length > 12_000) {
      return json(res, 400, { error: 'Write a message between 1 and 12,000 characters.' });
    }
    const sent = postMessage({ id: 'synapse-user', name: 'You' }, agent, text.trim());
    broadcastState();
    return json(res, 201, sent);
  }
  // switching a chat to another agent: the conversation so far, for the next one to read (handoff.mjs)
  const handoff = p.match(/^\/api\/agents\/([\w-]+)\/handoff$/);
  if (handoff && req.method === 'POST') {
    if (!ownPage(req)) return json(res, 403, { error: 'forbidden' });
    const a = agents().find((x) => x.id === handoff[1]);
    if (!a) return json(res, 404, { error: 'gone' });
    const { to, model } = await body(req);
    const messages = expandHandoffs(readAgentMessages(a, null, { tailBytes: 4_000_000, minMessages: 2000 }).messages).filter((m) => !m.handoff);
    if (!messages.some((m) => !m.tool && m.text?.trim())) return json(res, 200, { prompt: '' }); // nothing said yet: the new agent just starts here
    return json(res, 200, writeHandoff({ kind: a.kind, name: a.name, model: a.modelName || '', title: a.fullTitle || a.title || a.name, messages }, String(to || '')));
  }
  // /btw: a side question about a session. The agent answers from a throwaway fork of its conversation (Claude
  // --fork-session without saving, Codex exec fork --ephemeral; Antigravity reads the write-up), so the session
  // itself never sees it, as in the CLIs. Their own /btw answers only on the terminal screen, never in a
  // transcript, so the chat could not show it
  const btw = p.match(/^\/api\/agents\/([\w-]+)\/btw$/);
  if (btw && req.method === 'POST') {
    if (!ownPage(req)) return json(res, 403, { error: 'forbidden' });
    const a = agents().find((x) => x.id === btw[1]);
    if (!a) return json(res, 404, { error: 'gone' });
    const { question } = await body(req);
    const q = String(question || '').trim();
    if (!q) return json(res, 400, { error: 'Ask something after /btw.' });
    try { return json(res, 200, { answer: await sideAnswer(a, q) }); }
    catch (e) { return json(res, 200, { error: e.message }); }
  }
  const recent = p.match(/^\/api\/agents\/([\w-]+)\/recent$/);
  if (recent && req.method === 'GET') {
    const a = agents().find((x) => x.id === recent[1]);
    if (!a) return json(res, 404, { error: 'gone' });
    const limit = Math.max(1, Math.min(5000, Number(url.searchParams.get('limit')) || 14));
    // the window widens until it holds one more than asked (so "more" is known) or the whole transcript
    const messages = expandHandoffs(readAgentMessages(a, null, { tailBytes: 600_000, minMessages: limit + 1 }).messages); // a thread another agent began (handoff.mjs)
    const chat = readJSON(FILES.messages, []).filter((m) => m.from === a.id || m.to === a.id).slice(-100);
    return json(res, 200, {
      // the whole text: the chat wraps it and scrolls a long block inside itself; only a runaway message (over 2M
      // characters) is cut, and says so
      messages: messages.slice(-limit).map((m) => (m.text.length > 2_000_000 ? { ...m, text: `${m.text.slice(0, 2_000_000)}\n\n[… ${m.text.length - 2_000_000} more characters not shown]` } : m)),
      hasMore: messages.length > limit,
      chat: chat.map((m) => ({ ...m, outgoing: m.from === a.id })),
    });
  }
  if (p.startsWith('/api/file') || p === '/api/link') {
    if (!ownPage(req)) return json(res, 403, { error: 'forbidden' });
    // a file the viewer saves can be up to FILE_MAX characters, escaped as JSON
    const q = req.method === 'POST' ? await body(req, p === '/api/file/save' ? 8 * FILE_MAX : undefined) : Object.fromEntries(url.searchParams);
    try { return await files(req, res, p, q); } catch (e) { return json(res, 500, { error: e.code || e.message }); }
  }
  json(res, 404, { error: 'not found' });
}

// Open with (macOS): editors and viewers people use, shown when installed and when they suit the file's kind
const OPEN_WITH = [
  ['Obsidian', 'Obsidian', ['md']], ['Typora', 'Typora', ['md']], ['iA Writer', 'iA Writer', ['md']],
  ['Visual Studio Code', 'VS Code', ['md', 'text', 'dir']], ['Cursor', 'Cursor', ['md', 'text', 'dir']], ['Antigravity', 'Antigravity', ['md', 'text', 'dir']], ['Zed', 'Zed', ['md', 'text', 'dir']],
  ['Sublime Text', 'Sublime Text', ['md', 'text', 'dir']], ['Xcode', 'Xcode', ['text']], ['TextEdit', 'TextEdit', ['md', 'text']],
  ['Preview', 'Preview', ['pdf', 'image']], ['QuickTime Player', 'QuickTime Player', ['video', 'audio']],
];
const APP_DIRS = ['/Applications', path.join(os.homedir(), 'Applications'), '/System/Applications', '/System/Applications/Utilities'];
function fileKind(file, st) {
  if (st.isDirectory()) return 'dir';
  const ext = path.extname(file).slice(1).toLowerCase();
  if (['md', 'markdown', 'mdx'].includes(ext)) return 'md';
  if (ext === 'pdf') return 'pdf';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'svg', 'bmp', 'tiff'].includes(ext)) return 'image';
  if (['mp4', 'mov', 'm4v', 'webm'].includes(ext)) return 'video';
  if (['mp3', 'm4a', 'wav', 'aac', 'flac'].includes(ext)) return 'audio';
  return 'text';
}
function openWithApps(file, st) {
  if (process.platform !== 'darwin') return [];
  const kind = fileKind(file, st);
  return OPEN_WITH.filter(([, , kinds]) => kinds.includes(kind)).map(([name, label]) => {
    const at = APP_DIRS.map((d) => path.join(d, `${name}.app`)).find((x) => fs.existsSync(x));
    return at && { name, label, path: at };
  }).filter(Boolean);
}

// the files of a project, relative to it: git's list when it is a repo (tracked and new, ignored ones left out),
// otherwise a walk that skips dependency and build folders. Kept a few seconds, so typing in Find stays quick.
const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.venv', 'venv', '__pycache__', '.cache', 'target', 'Pods', '.turbo']);
const projectCache = new Map();
async function projectFiles(root) {
  const hit = projectCache.get(root);
  if (hit && Date.now() - hit.at < 5000) return hit.files;
  let files = await new Promise((resolve) => execFile('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: root, maxBuffer: 64 * 1024 * 1024, timeout: 10_000 }, (err, out) => resolve(err ? null : out.split('\n').filter(Boolean))));
  if (!files) {
    files = [];
    const walk = (dir, rel, depth) => {
      if (files.length >= 50_000 || depth > 12) return;
      let list = []; try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const d of list) {
        if (d.name === '.DS_Store') continue;
        const r = rel ? `${rel}/${d.name}` : d.name;
        if (d.isDirectory()) { if (!SKIP_DIRS.has(d.name)) walk(path.join(dir, d.name), r, depth + 1); }
        else files.push(r);
      }
    };
    walk(root, '', 0);
  }
  projectCache.set(root, { at: Date.now(), files });
  if (projectCache.size > 20) projectCache.delete(projectCache.keys().next().value);
  return files;
}

async function files(req, res, p, q) {
  if (p === '/api/link') {
    if (!/^https?:\/\//.test(q.url || '')) return json(res, 400, { error: 'http(s) only' });
    // can the page sit in an iframe? check X-Frame-Options and CSP frame-ancestors before trying
    try {
      const r = await fetch(q.url, { redirect: 'follow', signal: AbortSignal.timeout(5000), headers: { 'user-agent': 'Mozilla/5.0 Synapse' } });
      r.body?.cancel();
      const xfo = (r.headers.get('x-frame-options') || '').toLowerCase();
      const fa = (r.headers.get('content-security-policy') || '').match(/frame-ancestors([^;]*)/i)?.[1].trim();
      const embeddable = !/deny|sameorigin/.test(xfo) && (!fa || /(^|\s)\*(\s|$)/.test(fa));
      return json(res, 200, { status: r.status, url: r.url, embeddable });
    } catch (e) { return json(res, 200, { error: e.cause?.code || e.cause?.message || e.message }); }
  }
  const cwd = agents().find((x) => x.id === q.agent)?.cwd || q.cwd;
  if (p === '/api/files/exists') {
    const paths = (Array.isArray(q.paths) ? q.paths : []).slice(0, 400);
    return json(res, 200, Object.fromEntries(paths.map((x) => [x, !!stat(resolveFile(cwd, x))])));
  }
  // Files > Find: every file in the project whose path has all the words, file names that match first
  if (p === '/api/files/find') {
    const root = resolveFile(null, cwd || '');
    if (!root || !stat(root)?.isDirectory()) return json(res, 404, { error: 'not found' });
    const words = String(q.q || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return json(res, 200, { root, hits: [] });
    const all = await projectFiles(root);
    const base = (r) => r.slice(r.lastIndexOf('/') + 1).toLowerCase();
    const hits = all.filter((r) => { const l = r.toLowerCase(); return words.every((w) => l.includes(w)); })
      .sort((a, b) => (words.every((w) => base(b).includes(w)) - words.every((w) => base(a).includes(w))) || a.length - b.length || a.localeCompare(b))
      .slice(0, 200);
    return json(res, 200, { root, hits });
  }
  const file = resolveFile(cwd, q.path), st = file && stat(file);
  if (!st) return json(res, 404, { error: 'not found', path: file });
  // Open with: the apps on this Mac that suit the file, from a known list (an app outside it is never run)
  if (p === '/api/file/apps') return json(res, 200, { apps: openWithApps(file, st).map(({ name, label }) => ({ name, label })) });
  if (p === '/api/file/open' && req.method === 'POST' && q.app) {
    const app = openWithApps(file, st).find((a) => a.name === q.app);
    if (!app) return json(res, 400, { error: `${String(q.app).slice(0, 60)} is not installed` });
    execFile('open', ['-a', app.path, file], () => {});
    return json(res, 200, { ok: true });
  }
  if (p === '/api/file/open' && req.method === 'POST') {
    if (process.platform === 'win32') execFile('explorer.exe', q.reveal ? [`/select,${file}`] : [file], () => {});
    else if (process.platform === 'darwin') execFile('open', q.reveal ? ['-R', file] : [file], () => {});
    else execFile('xdg-open', [q.reveal ? path.dirname(file) : file], () => {}); // Linux file managers cannot select a file
    return json(res, 200, { ok: true });
  }
  // the viewer's editor writes text files it opened; mtime says which version it edited, so an agent's
  // change in between is never overwritten silently (409, the viewer offers to reload or overwrite)
  if (p === '/api/file/save' && req.method === 'POST') {
    if (!st.isFile() || typeof q.text !== 'string' || q.text.length > FILE_MAX) return json(res, 400, { error: 'not a text file' });
    if (!q.force && Math.abs(st.mtimeMs - Number(q.mtime)) > 1) return json(res, 409, { error: 'changed on disk', mtime: st.mtimeMs });
    fs.writeFileSync(file, q.text);
    return json(res, 200, { mtime: fs.statSync(file).mtimeMs });
  }
  // fifos and sockets would block the event loop on open, so only regular files are read
  if (p !== '/api/file/open' && !st.isFile() && !st.isDirectory()) return json(res, 415, { error: 'not a regular file' });
  if (p === '/api/file/raw') {
    if (!st.isFile()) return json(res, 415, { error: 'not a file' });
    // a video asks for parts of the file as it plays and seeks
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (range && st.size && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, st.size - Number(range[2])), end = range[1] && range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
      if (start > end || start >= st.size) { res.writeHead(416, { 'content-range': `bytes */${st.size}` }); return res.end(); }
      res.writeHead(206, { 'content-type': MIME[extOf(file)] || 'application/octet-stream', 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${st.size}`, 'accept-ranges': 'bytes',
        'cache-control': 'no-store', 'content-security-policy': 'sandbox', 'x-content-type-options': 'nosniff' });
      return pipeline(fs.createReadStream(file, { start, end }), res, () => {});
    }
    // sandboxed so an svg can never run script on the canvas origin (Chrome won't render a sandboxed pdf)
    res.writeHead(200, { 'content-type': MIME[extOf(file)] || 'application/octet-stream', 'content-length': st.size, 'cache-control': 'no-store',
      ...(extOf(file) === 'pdf' ? {} : { 'content-security-policy': 'sandbox' }), 'x-content-type-options': 'nosniff', 'accept-ranges': 'bytes' });
    return pipeline(fs.createReadStream(file), res, () => {});
  }
  if (p === '/api/file') {
    const base = { path: file, name: path.basename(file), mtime: st.mtimeMs, size: st.size };
    if (q.stat) return json(res, 200, base); // the viewer watching for changes on disk
    if (st.isDirectory()) {
      const entries = fs.readdirSync(file, { withFileTypes: true }).filter((d) => d.name !== '.DS_Store')
        .map((d) => ({ name: d.name, dir: d.isDirectory() || (d.isSymbolicLink() && !!stat(path.join(file, d.name))?.isDirectory()) }))
        .sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name));
      return json(res, 200, { ...base, type: 'dir', entries });
    }
    const mime = MIME[extOf(file)];
    if (mime) return json(res, 200, { ...base, type: mime.split('/')[0] === 'application' ? 'pdf' : mime.split('/')[0], ext: extOf(file) });
    const fd = fs.openSync(file, 'r'), buf = Buffer.alloc(Math.min(st.size, FILE_MAX));
    try { fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
    if (buf.subarray(0, 8000).includes(0)) return json(res, 200, { ...base, type: 'binary' });
    return json(res, 200, { ...base, type: 'text', ext: extOf(file), text: buf.toString('utf8'), truncated: st.size > FILE_MAX });
  }
  return json(res, 404, { error: 'not found' });
}

const BTW_NOTE = 'This is a side question (/btw), asked while the work goes on. Answer it briefly from what you know of this conversation. Do not change any files or start work: this answer stays out of the main thread.';
function runCli(cmd, args, cwd, ms = 600_000) {
  return new Promise((resolve, reject) => {
    // no stdin: Claude waits on an open one
    const child = spawn(cmd, args, { cwd: fs.existsSync(cwd || '') ? cwd : os.homedir(), env: process.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: process.platform === 'win32' });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => { child.kill(); reject(new Error('The side question took too long.')); }, ms);
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(e.code === 'ENOENT' ? `${cmd} is not installed.` : e.message)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(err.trim().split('\n').filter((l) => !/^Warning:/.test(l)).slice(-3).join(' ') || 'The side question failed.'));
    });
  });
}
async function sideAnswer(a, q) {
  const prompt = `${BTW_NOTE}\n\n${q}`;
  const sid = a.transcript ? path.basename(String(a.transcript).split('#')[0], '.jsonl') : '';
  if (a.kind === 'claude' && sid) {
    return (await runCli('claude', ['-p', '--resume', sid, '--fork-session', '--no-session-persistence', '--permission-mode', 'plan', prompt], a.cwd)).trim();
  }
  if (a.kind === 'codex') {
    const thread = sid.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i)?.[1];
    if (!thread) throw new Error('This Codex session has no saved thread yet.');
    const out = path.join(os.tmpdir(), `synapse-btw-${process.pid}-${Date.now()}.txt`);
    try {
      await runCli('codex', ['exec', 'fork', thread, '--ephemeral', '--skip-git-repo-check', '-c', 'sandbox_mode="read-only"', '-o', out, prompt], a.cwd);
      return fs.readFileSync(out, 'utf8').trim();
    } finally { fs.rmSync(out, { force: true }); }
  }
  if (a.kind === 'antigravity') {
    const messages = expandHandoffs(readAgentMessages(a, null, { tailBytes: 2_000_000, minMessages: 400 }).messages).filter((m) => !m.handoff);
    const w = writeHandoff({ kind: a.kind, name: a.name, model: a.modelName || '', title: a.fullTitle || a.title || a.name, messages }, '');
    return (await runCli('agy', ['-p', `${w.prompt || ''}\n\n${prompt}`], a.cwd)).trim();
  }
  throw new Error(`/btw works with Claude, Codex and Antigravity sessions, not ${a.kind}.`);
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((error) => {
    json(res, error.status || 500, { error: error.status ? error.message : 'Synapse could not complete this request. Try again.' });
  });
});

// started by the Synapse app: go when it does, even if it never got to stop us (a crash, a test's hard exit)
if (process.env.SYNAPSE_APP_PID) {
  const parent = Number(process.env.SYNAPSE_APP_PID);
  setInterval(() => { try { process.kill(parent, 0); } catch { process.exit(0); } }, 2000).unref();
}
server.listen(PORT, '127.0.0.1', () => {
  const url = `http://localhost:${server.address().port}`;
  console.log(`synapse running at ${url}`);
  if (!process.env.NO_OPEN) exec(process.platform === 'win32' ? `start "" ${url}` : `open ${url}`);
});

function shutdown() {
  clearInterval(discoveryTimer);
  clearInterval(flowTimer);
  clearInterval(remoteTimer);
  clearInterval(talkTimer);
  for (const client of clients) client.end();
  server.close();
  discovery.close();
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
