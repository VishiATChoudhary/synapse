// Shared core: agent discovery (Claude, Codex, Amp, OpenCode, Copilot, Gemini, Superset CLI),
// transcript parsing, and the local state the server, hook and MCP server all use.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const HOME = os.homedir();
export const CLAUDE = process.env.SYNAPSE_CLAUDE_HOME || path.join(HOME, '.claude');
export const DATA = process.env.SYNAPSE_HOME || path.join(HOME, '.synapse');
fs.mkdirSync(DATA, { recursive: true });

// `npm run demo`: fixture agents instead of real sessions
const DEMO = process.env.SYNAPSE_DEMO ? await import('./demo.mjs') : null;

export const FILES = {
  edges: path.join(DATA, 'edges.json'),
  liaisons: path.join(DATA, 'liaisons.json'),       // an agent started to talk with friends' agents -> the agent of mine it works for
  layout: path.join(DATA, 'layout.json'),
  cursors: path.join(DATA, 'cursors.json'),
  events: path.join(DATA, 'events.jsonl'),
  colors: path.join(DATA, 'colors.json'),
  messages: path.join(DATA, 'messages.json'),
  plans: path.join(DATA, 'plans.json'),             // shared plans between agents (plan.mjs)
  names: path.join(DATA, 'names.json'),
  ids: path.join(DATA, 'ids.json'),                 // transcript -> the id of the agent writing it (carryOver)
  projects: path.join(DATA, 'projects.json'),
  forks: path.join(DATA, 'forks.json'),
  lineage: path.join(DATA, 'lineage.json'),
  app: path.join(DATA, 'app.json'),
  remote: path.join(DATA, 'remote.json'),           // multiplayer: this machine's relay identity and its friends
  peerState: path.join(DATA, 'remote', 'state.json'), // the agents each friend's machine last reported
  account: path.join(DATA, 'account.json'),         // Synapse Cloud sign-in: { cloud, token, user }
  offers: path.join(DATA, 'offers.json'),           // my agents I offered to friends, by request id, to link once they accept
  requests: path.join(DATA, 'requests.json'),       // synapse requests last fetched from the cloud
  talks: path.join(DATA, 'talks.json'),             // agent talk: conversations with friends' agents
  rooms: path.join(DATA, 'rooms.json'),             // rooms: group chats of people and their agents
  ptys: path.join(DATA, 'ptys.json'),
  canvasHidden: path.join(DATA, 'canvas-hidden.json'), // agents hidden from the canvas by the user, [id]               // Windows: the desktop app's terminals, { pid: cwd }
};
export const WIN = process.platform === 'win32';
export const REMOTE_DIR = path.join(DATA, 'remote');

export function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

export function writeJSON(file, value) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

// A read-modify-write that other processes (server, MCP, CLI, hooks) may run at the same time: hold a lock file
// while fn runs. A holder that died leaves the lock behind; after 5 s it counts as stale.
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
export function withLock(lock, fn) {
  for (let i = 0; ; i++) {
    try { fs.closeSync(fs.openSync(lock, 'wx')); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 5000) { fs.rmSync(lock, { force: true }); continue; } } catch { continue; }
      if (i > 600) throw new Error(`${path.basename(lock)} stayed locked`);
      pause(10);
    }
  }
  try { return fn(); } finally { fs.rmSync(lock, { force: true }); }
}

export const logEvent = (ev) => fs.appendFileSync(FILES.events, `${JSON.stringify({ t: Date.now(), ...ev })}\n`);

const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
const sh = (cmd, args) => {
  try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, maxBuffer: 32 << 20 }); }
  catch (e) { return e.stdout || ''; }
};

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// ---------------------------------------------------------------- transcripts

// what agents put into the conversation as the user without you typing it: Claude's command and hook wrappers,
// Codex's environment block and the AGENTS.md instructions it sends ahead of the first prompt
const NOISE = /^(<(command-|local-command|system-reminder|task-notification|bash-|user-prompt-submit-hook|environment_context|user_instructions|permissions|INSTRUCTIONS>)|#\s*AGENTS\.md instructions\b)/;

// A slash command the user ran (`/goal ship it`): Claude logs it as <command-name>/<command-args> tags. Keep it
// as the command line it was typed as; its expanded prompt is a meta entry and stays out.
function claudeSlash(t) {
  const name = /<command-name>\s*([^<\s]+)\s*<\/command-name>/.exec(t)?.[1];
  if (!name) return null;
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(t)?.[1].trim();
  return `${name.startsWith('/') ? name : `/${name}`}${args ? ` ${args}` : ''}`;
}

// Claude Code wraps text pasted into its prompt (and Synapse sends prompts as a paste) in
// <pasted_content id="…"> … </pasted_content id="…">: keep what was pasted, drop the wrapper
export const unwrapPaste = (t) => String(t ?? '').replace(/^[ \t]*<\\?\/?pasted_content(?: id="[^"]*")?>[ \t]*$/gm, '').replace(/\n{3,}/g, '\n\n');

// what Synapse typed into an idle agent's prompt to hand it messages from other agents (the app's wakePrompt):
// those show in the Messages tab, not as something you said in the conversation
export const relayed = (t) => /^\s*Synapse: messages from other agents\b/.test(unwrapPaste(t));

// Claude Code's own agent teams and local sessions message each other: the message lands in the conversation as a
// user turn, "Another Claude session sent a message:" and a <teammate-message teammate_id=… summary=…> block. Show
// it as a note from that session, not as something you typed. Status pings (idle, shutdown) are JSON: their result,
// or a short line.
const TEAMMATE = /<teammate-message\b([^>]*)>([\s\S]*?)<\/teammate-message>/g;
export function teammateMessage(t) {
  if (!/^\s*(Another Claude session sent a message:\s*)?<teammate-message\b/.test(t)) return null;
  const notes = [...String(t).matchAll(TEAMMATE)].map(([, attrs, body]) => {
    const attr = (k) => new RegExp(`\\b${k}="([^"]*)"`).exec(attrs)?.[1] || '';
    let text = body.trim();
    try {
      const j = JSON.parse(text);
      if (j && typeof j === 'object' && typeof j.type === 'string') text = String(j.result || j.message || j.content || j.reason || '').trim() || j.type.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
    } catch {}
    return { from: attr('teammate_id') || 'Another session', summary: attr('summary'), text };
  });
  return notes.length ? notes : null;
}

// a question an agent asks you through its tool (Claude's AskUserQuestion, Codex's request_user_input, OpenCode's
// question): the questions as written, so the GUI can show them whole (its terminal cuts long lines)
const ASK_TOOLS = /^(AskUserQuestion|request_user_input(_async)?|question)$/i;
export function askOf(name, input) {
  if (!ASK_TOOLS.test(String(name || '')) || !Array.isArray(input?.questions)) return null;
  const questions = input.questions.filter((q) => q && typeof q === 'object').slice(0, 10).map((q) => ({
    header: String(q.header || q.id || '').slice(0, 60), question: String(q.question || q.text || '').slice(0, 2000), multi: !!(q.multiSelect || q.multiple),
    options: (Array.isArray(q.options) ? q.options : []).slice(0, 12).map((o) => (typeof o === 'string' ? { label: o.slice(0, 200), description: '' } : { label: String(o?.label || '').slice(0, 200), description: String(o?.description || '').slice(0, 600) })),
  })).filter((q) => q.question || q.options.length);
  return questions.length ? { questions } : null;
}

export function claudeMessage(e) {
  if (e.isMeta || e.isSidechain || e.isCompactSummary) return null;
  const content = e.message?.content;
  if (e.type === 'user') {
    const parts = typeof content === 'string' ? [content]
      : Array.isArray(content) ? content.filter((b) => b.type === 'text').map((b) => b.text) : [];
    const notes = parts.length === 1 && teammateMessage(parts[0]);
    if (notes) return { role: 'user', teammate: true, fromName: [...new Set(notes.map((n) => n.from))].join(', '), summary: notes.map((n) => n.summary).filter(Boolean).join(' · '), text: notes.map((n) => n.text).join('\n\n'), ts: e.timestamp };
    const text = parts.map((t) => claudeSlash(t) ?? t).filter((t) => !NOISE.test(t.trim())).map(unwrapPaste).join('\n').trim();
    return text && !relayed(text) ? { role: 'user', text, ts: e.timestamp } : null;
  }
  if (e.type === 'assistant' && Array.isArray(content)) {
    const parts = [];
    let ask = null;
    for (const b of content) {
      if (b.type === 'text' && b.text.trim()) parts.push(b.text.trim());
      if (b.type === 'tool_use') { parts.push(toolLine(b.name, b.input)); ask ||= askOf(b.name, b.input); }
    }
    return parts.length ? { role: 'assistant', text: parts.join('\n'), ts: e.timestamp, tool: !content.some((b) => b.type === 'text'), ...(ask ? { ask } : {}) } : null;
  }
  return null;
}

export function codexMessage(e) {
  const p = e.payload || {};
  // newer Codex logs each shell command as a CommandExecution item, often with no matching function_call
  if (e.type === 'event_msg' && p.type === 'item_completed' && p.item?.type === 'CommandExecution') {
    const c = p.item.command;
    const cmd = Array.isArray(c) ? (c.length >= 3 && /^-l?c$/.test(c[c.length - 2]) ? c[c.length - 1] : c.join(' ')) : typeof c === 'string' ? c : '';
    return cmd ? { role: 'assistant', text: toolLine('exec', { command: cmd }), ts: e.timestamp, tool: true } : null;
  }
  if (e.type !== 'response_item') return null;
  // code mode wraps commands in a script (`tools.exec_command(...)`); those show up as CommandExecution above
  if (p.type === 'custom_tool_call' && p.name === 'exec') {
    const called = [...new Set([...String(p.input || '').matchAll(/tools\.(\w+)\(/g)].map((m) => m[1]))].filter((n) => n !== 'exec_command');
    return called.length ? { role: 'assistant', text: toolLine('exec', { command: called.join(', ') }), ts: e.timestamp, tool: true } : null;
  }
  if (p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
    const text = (p.content || []).map((c) => c.text || '').join('\n').trim();
    if (!text || NOISE.test(text) || (p.role === 'user' && relayed(text))) return null;
    return { role: p.role, text, ts: e.timestamp };
  }
  if (p.type === 'function_call' || p.type === 'custom_tool_call') {
    let input = p.arguments || p.input || '';
    try { input = JSON.parse(input); } catch {}
    const ask = askOf(p.name, input);
    return { role: 'assistant', text: toolLine(p.name, input), ts: e.timestamp, tool: true, ...(ask ? { ask } : {}) };
  }
  return null;
}

function toolLine(name, input) {
  const i = typeof input === 'object' && input ? input : { command: String(input || '') };
  let what = i.description || i.command || i.cmd || i.file_path || i.path || i.pattern || i.url || i.prompt || '';
  if (Array.isArray(what)) what = what.join(' ');
  return `[${name}${what ? `: ${clip(String(what).replace(/\s+/g, ' '), 120)}` : ''}]`;
}

// friends' agents arrive as our own JSONL of {role, text, ts, tool} (see remote.mjs)
const remoteMessage = (e) => (e.role && typeof e.text === 'string' ? { role: e.role, text: e.text, ts: e.ts, tool: e.tool } : null);

const PARSERS = { claude: claudeMessage, codex: codexMessage, remote: remoteMessage };

// ---- media, for the phone: images an agent saw (screenshots, images it opened, images pasted in) and video
// files it touched. Claude keeps images as base64 blocks (in tool results and user content), Codex as data
// URLs (tool outputs, input_image); videos are only ever paths in what the agent ran or said.
const IMAGE_MIME = /^image\/(png|jpe?g|gif|webp)$/;
const VIDEO_PATH = /(?:^|[\s"'`(=,[])((?:~|\.{1,2})?\/?[\w@%+.\-/]*[\w-]\.(?:mp4|mov|m4v|webm|gif))(?=$|[\s"'`),\]:;!?\\]|\.(?:\s|$))/gi;
function mediaOf(e, line, format) {
  if (format === 'claude' ? !['user', 'assistant'].includes(e.type) || e.isMeta || e.isSidechain : e.type !== 'response_item') return null;
  const images = [];
  const walk = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 8 || images.length >= 12) return;
    if (Array.isArray(o)) { for (const x of o) walk(x, depth + 1); return; }
    if (o.type === 'image' && o.source?.type === 'base64' && IMAGE_MIME.test(o.source.media_type || '') && o.source.data) images.push({ mime: o.source.media_type, data: o.source.data });
    for (const v of Object.values(o)) {
      if (typeof v === 'string' && v.startsWith('data:image/')) {
        const m = v.match(/^data:(image\/[\w+.-]+);base64,(.+)$/s);
        if (m && IMAGE_MIME.test(m[1])) images.push({ mime: m[1], data: m[2] });
      } else if (v && typeof v === 'object') walk(v, depth + 1);
    }
  };
  walk(format === 'claude' ? e.message?.content : e.payload, 0);
  const videos = [...new Set([...line.matchAll(VIDEO_PATH)].map((m) => m[1]))].slice(0, 3);
  return images.length || videos.length ? { images, videos } : null;
}
// a parser that also keeps the media of each entry; an entry that is only media becomes a media-only message
const withMedia = (parse, format) => (e, line) => {
  const m = parse(e), media = mediaOf(e, line, format);
  if (!media) return m;
  return m ? { ...m, media } : { role: 'assistant', text: '', ts: e.timestamp, tool: true, media };
};

// Read messages from a JSONL transcript starting at a byte offset (or the tail when offset is null).
// Returns the messages plus the byte offset of the last complete line consumed.
function readJsonl(file, fromByte, parse, tailBytes = 600_000, minMessages = 6) {
  const size = fs.statSync(file).size;
  if (fromByte == null) {
    // big tool outputs can crowd the tail, so widen the window until there is something to show
    for (let n = tailBytes; ; n *= 4) {
      const r = readRange(file, size, Math.max(0, size - n), true, parse);
      if (r.messages.length >= minMessages || n >= size || n >= 32_000_000) return r;
    }
  }
  return readRange(file, size, fromByte > size ? Math.max(0, size - tailBytes) : fromByte, false, parse);
}

function readRange(file, size, start, isTail, parse) {
  if (start === size) return { messages: [], end: size };
  const buf = Buffer.alloc(size - start);
  const fd = fs.openSync(file, 'r');
  fs.readSync(fd, buf, 0, buf.length, start);
  fs.closeSync(fd);
  const lines = buf.toString('utf8').split('\n');
  const tail = lines.pop(); // '' if file ends in newline, else a partial line still being written
  const end = size - Buffer.byteLength(tail);
  if (isTail && start > 0) lines.shift(); // first line is partial
  const messages = [];
  for (const l of lines) {
    if (!l) continue;
    try { const m = parse(JSON.parse(l), l); if (m) messages.push(m); } catch {}
  }
  return { messages, end };
}

// Gemini keeps each chat as one JSON document; the cursor is a message index.
function readGemini(file, from) {
  const msgs = readJSON(file, {}).messages || [];
  const start = from == null ? Math.max(0, msgs.length - 40) : Math.min(from, msgs.length);
  const messages = [];
  for (const m of msgs.slice(start)) {
    const text = (typeof m.content === 'string' ? m.content
      : Array.isArray(m.content) ? m.content.map((p) => p.text || '').join('\n') : '').trim();
    if (m.type === 'user' && text) messages.push({ role: 'user', text, ts: m.timestamp });
    else if (m.type === 'gemini') {
      const tools = (m.toolCalls || []).map((c) => toolLine(c.name, c.args));
      if (text || tools.length) messages.push({ role: 'assistant', text: [text, ...tools].filter(Boolean).join('\n'), ts: m.timestamp, tool: !text });
    }
  }
  return { messages, end: msgs.length };
}

// OpenCode and Cursor keep sessions in SQLite; node:sqlite (Node >= 22.5) reads them without a dependency.
// A store that cannot be opened reads as an empty conversation.
function openDb(file) {
  try {
    const sqlite = process.getBuiltinModule?.('node:sqlite');
    return sqlite ? new sqlite.DatabaseSync(file, { readOnly: true }) : null;
  } catch { return null; }
}

// Antigravity (Google's agy CLI) keeps each conversation as SQLite of protobuf steps:
// ~/.gemini/antigravity-cli/conversations/<id>.db. A running agy holds presence/<id>.lock for its conversation.
// Steps used: 14 is your prompt (text at 19.2), 15 the model's turn (reply at 20.1, tool calls at 20.7: name 2,
// JSON arguments 3); a step's metadata has its time at 1.1 (seconds). A step's status: 2 running, 3 finished,
// 6 interrupted, 7 failed.
export const AGY_HOME = path.join(HOME, '.gemini', 'antigravity-cli');
function pbFields(buf) { // the fields of one protobuf message: [field, value] with value a Buffer (length-delimited) or a number
  const out = []; let i = 0;
  const varint = () => { let r = 0, m = 1; for (;;) { const b = buf[i++]; if (b === undefined) throw new Error('pb'); r += (b & 0x7f) * m; m *= 128; if (!(b & 0x80)) return r; } };
  try {
    while (i < buf.length) {
      const key = varint(), f = Math.floor(key / 8), wt = key & 7;
      if (wt === 0) out.push([f, varint()]);
      else if (wt === 2) { const n = varint(); out.push([f, buf.subarray(i, i + n)]); i += n; }
      else if (wt === 1) i += 8; else if (wt === 5) i += 4; else break;
    }
  } catch {}
  return out;
}
const pbAt = (buf, ...fields) => { // every value at a field path
  let level = [buf];
  for (const f of fields) level = level.flatMap((b) => (Buffer.isBuffer(b) ? pbFields(b).filter(([n]) => n === f).map(([, v]) => v) : []));
  return level;
};
const pbText = (buf, ...fields) => { const v = pbAt(buf, ...fields)[0]; return Buffer.isBuffer(v) ? v.toString('utf8') : ''; };
function agyTool(call) {
  const name = pbText(call, 2) || 'tool';
  let a = {}; try { a = JSON.parse(pbText(call, 3) || '{}'); } catch {}
  return toolLine(name, { command: a.CommandLine, file_path: a.AbsolutePath || a.TargetFile || a.File, url: a.Url, pattern: a.Query || a.Pattern, description: a.toolSummary, prompt: a.Prompt });
}
function readAntigravity(file, from) {
  const db = openDb(file);
  if (!db) return { messages: [], end: from };
  try {
    const end = (db.prepare('SELECT MAX(idx) AS m FROM steps').get()?.m ?? -1) + 1;
    let start = from;
    if (start == null) { const r = db.prepare('SELECT idx FROM steps WHERE step_type IN (14, 15) ORDER BY idx DESC LIMIT 1 OFFSET 59').get(); start = r ? r.idx : 0; }
    const messages = [];
    for (const r of db.prepare('SELECT idx, step_type, metadata, step_payload FROM steps WHERE idx >= ? AND step_type IN (14, 15) ORDER BY idx').all(start)) {
      const body = Buffer.from(r.step_payload || []), secs = pbAt(Buffer.from(r.metadata || []), 1, 1)[0];
      const ts = typeof secs === 'number' ? new Date(secs * 1000).toISOString() : undefined;
      // step: the row it came from, which stays the same while agy streams the reply into it
      if (r.step_type === 14) { const text = pbText(body, 19, 2).trim(); if (text) messages.push({ role: 'user', text, ts, step: r.idx }); continue; }
      const text = pbText(body, 20, 1).trim(), tools = pbAt(body, 20, 7).map(agyTool);
      if (text || tools.length) messages.push({ role: 'assistant', text: [text, ...tools].filter(Boolean).join('\n'), ts, tool: !text, step: r.idx });
    }
    return { messages, end };
  } catch { return { messages: [], end: from }; } finally { try { db.close(); } catch {} }
}
// which conversation each running agy holds (its presence lock), from one lsof over all of them
function agyConversations(pids) {
  const out = new Map();
  if (!pids.length || WIN) return out;
  let pid = null;
  for (const l of sh('lsof', ['-p', pids.join(','), '-Fpn']).split('\n')) {
    if (l[0] === 'p') pid = +l.slice(1);
    const m = l[0] === 'n' && /antigravity-cli\/presence\/([\w-]+)\.lock$/.exec(l);
    if (m && pid) out.set(pid, path.join(AGY_HOME, 'conversations', `${m[1]}.db`));
  }
  return out;
}

function windowFrom(all, from) {
  const start = from == null ? Math.max(0, all.length - 60) : Math.min(from, all.length);
  return { messages: all.slice(start), end: all.length };
}

function openCodeV2(db, id) {
  try { return !!db.prepare('SELECT 1 FROM session_v2 WHERE id = ?').get(id); }
  catch { return false; }
}

// OpenCode: one opencode.db for every session. V1 splits messages and parts; V2 keeps typed messages
// with inline content in session_message. Both versions can coexist in the same database.
function readOpenCode(transcript, from) {
  const file = transcriptFile({ transcript, format: 'opencode' });
  const id = transcript.slice(file.length + 1);
  const db = openDb(file);
  if (!db || !id) return { messages: [], end: from };
  const all = [];
  try {
    const v2 = openCodeV2(db, id);
    const parts = new Map();
    for (const r of v2 ? [] : db.prepare('SELECT message_id, data FROM part WHERE session_id = ? ORDER BY time_created, id').all(id)) {
      if (!parts.has(r.message_id)) parts.set(r.message_id, []);
      try { parts.get(r.message_id).push(JSON.parse(r.data)); } catch {}
    }
    const rows = db.prepare(v2
      ? 'SELECT type, time_created, data FROM session_message WHERE session_id = ? ORDER BY seq'
      : 'SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created, id').all(id);
    for (const r of rows) {
      let d; try { d = JSON.parse(r.data); } catch { continue; }
      const role = v2 ? r.type : d.role;
      const ps = v2 ? d.content || [] : parts.get(r.id) || [];
      const text = (v2 && role === 'user' ? d.text || '' : ps.filter((p) => p.type === 'text' && !p.synthetic && !p.ignored).map((p) => p.text || '').join('\n')).trim();
      if (role === 'user') { if (text && !NOISE.test(text) && !relayed(text)) all.push({ role, text, ts: r.time_created }); continue; }
      if (role !== 'assistant') continue;
      const tools = ps.filter((p) => p.type === 'tool').map((p) => toolLine(v2 ? p.name : p.tool, p.state?.input));
      const ask = ps.filter((p) => p.type === 'tool').map((p) => askOf(v2 ? p.name : p.tool, p.state?.input)).find(Boolean);
      // a model that fails (an endpoint down, a key expired) leaves no text, only the error: show it, or the chat just waits
      const err = d.error ? d.error.data?.message || d.error.message || d.error.name : !text && !tools.length ? d.retry?.error?.message : null;
      const problem = err ? `⚠ OpenCode: ${String(err).slice(0, 400)}${d.retry && !d.error ? ` (retrying, attempt ${d.retry.attempt})` : ''}` : '';
      if (text || tools.length || problem) all.push({ role, text: [text, ...tools, problem].filter(Boolean).join('\n'), ts: r.time_created, tool: !text && !problem, ...(ask ? { ask } : {}) });
    }
  } catch {} finally { try { db.close(); } catch {} }
  return windowFrom(all, from);
}

// Cursor: each chat is a store.db of content-addressed blobs. meta holds (as hex JSON) the id of a root blob
// whose protobuf starts with the 32-byte ids of the message blobs, in order; each message is JSON.
function cursorRefs(root) {
  const refs = [];
  for (let i = 0; i + 34 <= root.length && root[i] === 0x0a && root[i + 1] === 32; i += 34) refs.push(Buffer.from(root.subarray(i + 2, i + 34)).toString('hex'));
  return refs;
}

function readCursor(file, from) {
  const db = openDb(file);
  if (!db) return { messages: [], end: from };
  const all = [];
  try {
    const meta = JSON.parse(Buffer.from(db.prepare('SELECT value FROM meta LIMIT 1').get().value, 'hex').toString());
    const get = db.prepare('SELECT data FROM blobs WHERE id = ?');
    const root = get.get(meta.latestRootBlobId)?.data;
    const ts = meta.createdAt;
    for (const ref of root ? cursorRefs(root) : []) {
      let m; try { m = JSON.parse(Buffer.from(get.get(ref).data).toString()); } catch { continue; }
      const parts = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : Array.isArray(m.content) ? m.content : [];
      const text = parts.filter((p) => p.type === 'text').map((p) => p.text || '').join('\n').trim();
      if (m.role === 'user') {
        // the first user message is Cursor's own context; the person's words sit in <user_query>
        const q = /<user_query>([\s\S]*?)<\/user_query>/.exec(text)?.[1].trim();
        const t = q ?? (text.startsWith('<') ? '' : text);
        if (t) all.push({ role: 'user', text: t, ts });
      } else if (m.role === 'assistant') {
        const tools = parts.filter((p) => p.type === 'tool-call').map((p) => toolLine(p.toolName, p.args));
        if (text || tools.length) all.push({ role: 'assistant', text: [text, ...tools].filter(Boolean).join('\n'), ts, tool: !text });
      }
    }
  } catch {} finally { try { db.close(); } catch {} }
  return windowFrom(all, from);
}

// The file on disk behind a transcript. Only OpenCode adds "#<session id>"; every other path is taken whole,
// so a claude or codex path with a '#' in it still reads.
export function transcriptFile(src) {
  const t = src?.transcript;
  if (typeof t !== 'string' || !t) return null;
  if (src.format !== 'opencode') return t;
  const at = t.lastIndexOf('#');
  return at > 0 ? t.slice(0, at) : t;
}

// Unified reader. `src` is { transcript, format }.
export function readAgentMessages(src, cursor = null, opts = {}) {
  if (src?.format === 'demo') return { messages: cursor == null ? src.demo : src.demo.slice(cursor), end: src.demo.length };
  const file = transcriptFile(src);
  if (!file || !fs.existsSync(file)) return { messages: [], end: cursor };
  if (src.format === 'opencode') return readOpenCode(src.transcript, cursor);
  if (src.format === 'cursor-agent') return readCursor(src.transcript, cursor);
  if (src.format === 'gemini') return readGemini(src.transcript, cursor);
  if (src.format === 'antigravity') return readAntigravity(src.transcript, cursor);
  const parse = PARSERS[src.format] || claudeMessage;
  const media = opts.media && ['claude', 'codex'].includes(src.format || 'claude');
  return readJsonl(src.transcript, cursor, media ? withMedia(parse, src.format || 'claude') : parse, opts.tailBytes, opts.minMessages);
}

// Newest-first packing of messages into a character budget, rendered oldest-first.
export function formatMessages(messages, budget = 8000) {
  const out = [];
  let used = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const line = `${m.teammate ? `MESSAGE FROM ${m.fromName}` : m.role === 'user' ? 'USER' : 'AGENT'}: ${clip(m.text, 1800)}`;
    if (used + line.length > budget && out.length) break;
    out.push(line);
    used += line.length;
  }
  return out.reverse().join('\n\n');
}

// ---------------------------------------------------------------- discovery

const pathCache = new Map();
function claudeTranscript(sessionId, cwd) {
  if (pathCache.has(sessionId) && fs.existsSync(pathCache.get(sessionId))) return pathCache.get(sessionId);
  const projects = path.join(CLAUDE, 'projects');
  let found = null;
  const direct = path.join(projects, cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`);
  if (fs.existsSync(direct)) found = direct;
  else {
    try {
      for (const d of fs.readdirSync(projects)) {
        const p = path.join(projects, d, `${sessionId}.jsonl`);
        if (fs.existsSync(p)) { found = p; break; }
      }
    } catch {}
  }
  if (found) pathCache.set(sessionId, found);
  return found;
}

function claudeAgents() {
  const dir = path.join(CLAUDE, 'sessions');
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return []; }
  const out = [];
  for (const n of names) {
    const s = readJSON(path.join(dir, n), null);
    if (!s?.sessionId || !s.pid || !alive(s.pid)) continue;
    out.push({
      // a name Claude Code made up itself (synapse-4d) gives way to the one every agent gets: claude-<folder>
      id: s.sessionId, pid: s.pid, kind: 'claude', cwd: s.cwd,
      ...(s.name && s.nameSource !== 'derived' ? { name: s.name } : { name: `claude-${path.basename(s.cwd)}`.toLowerCase(), generated: true }),
      status: s.status || 'idle', startedAt: s.startedAt, updatedAt: s.updatedAt,
      transcript: claudeTranscript(s.sessionId, s.cwd), format: 'claude',
    });
  }
  return out;
}

export const KINDS = ['claude', 'codex', 'amp', 'opencode', 'copilot', 'antigravity', 'cursor-agent', 'superset']; // no Gemini CLI: decommissioned, Antigravity replaced it
const KIND_ALIASES = { agy: 'antigravity' }; // the program's name when it differs from the kind
const RUNTIMES = new Set(['node', 'bun', 'deno', 'bash', 'sh', 'zsh', 'python', 'python3']);
const SKIP_SUBCOMMANDS = new Set(['acp', 'mcp', 'mcp-server', 'app-server', 'login', 'logout', 'daemon', 'host', 'serve', 'proto', '--version', '-v', 'update', 'completion']);

// one ps per moment: a discovery pass asks more than once, and each ps blocks the server
let psTable = { at: 0, rows: [] };
function processTable() {
  if (WIN) return winProcessTable();
  if (Date.now() - psTable.at < 400) return psTable.rows;
  // lstart is five tokens, e.g. "Wed Oct 14 23:52:13 2026"
  const rows = [];
  for (const line of sh('ps', ['-axo', 'pid=,ppid=,pcpu=,lstart=,command=']).split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/);
    if (m) rows.push({ pid: +m[1], ppid: +m[2], cpu: +m[3], start: Date.parse(m[4]), cmd: m[5] });
  }
  psTable = { at: Date.now(), rows };
  return rows;
}

// Windows has no ps: ask CIM once, and reuse the answer for a moment (PowerShell takes a while to start, and the
// app asks every second). No CPU figure there, so agents found this way always show as idle.
let winTable = { at: 0, rows: [] };
const WIN_PS = "Get-CimInstance Win32_Process | ForEach-Object { '{0}\t{1}\t{2}\t{3}' -f $_.ProcessId, $_.ParentProcessId, $(if ($_.CreationDate) { [DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds() } else { 0 }), $_.CommandLine }";
function winProcessTable() {
  if (Date.now() - winTable.at < 2500) return winTable.rows;
  const rows = [];
  const out = (() => {
    try { return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_PS], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000, maxBuffer: 32 << 20, windowsHide: true }); }
    catch (e) { return e.stdout || ''; }
  })();
  for (const line of out.split(/\r?\n/)) {
    const [pid, ppid, start, ...cmd] = line.split('\t');
    if (/^\d+$/.test(pid) && cmd.join('\t')) rows.push({ pid: +pid, ppid: +ppid, cpu: 0, start: +start || 0, cmd: cmd.join('\t') });
  }
  winTable = { at: Date.now(), rows };
  return rows;
}

// A command line as words, quotes respected (Windows puts "C:\Program Files\..." first)
const words = (cmd) => (String(cmd).match(/"[^"]*"|\S+/g) || []).map((w) => w.replace(/^"|"$/g, ''));
const exeName = (p) => p.split(/[\\/]/).pop().replace(/\.exe$/i, '');

function kindOf(cmd) {
  const argv = words(cmd);
  if (!argv.length || argv[0].includes('.app/')) return null; // desktop apps (e.g. Superset.app) are not CLI agents
  let i = 0;
  let base = exeName(argv[0]);
  if (RUNTIMES.has(base) || /^python3?\.\d+$/.test(base)) { i = 1; while (argv[i]?.startsWith('-')) i++; base = exeName(argv[i] || ''); }
  base = base.replace(/\.(m?js|cjs|ts)$/, '');
  base = KIND_ALIASES[base] || base;
  if (!KINDS.includes(base) || base === 'claude') return null;
  if (SKIP_SUBCOMMANDS.has(argv[i + 1])) return null;
  return base;
}

// an agent's folder never changes while it runs: lsof only for processes not seen before (pid + start time, as pids get reused)
const cwdCache = new Map();
function cwds(pids, starts = new Map()) {
  const out = new Map();
  if (!pids.length) return out;
  if (!WIN) {
    const key = (pid) => `${pid}:${starts.get(pid) || 0}`;
    const fresh = pids.filter((pid) => !cwdCache.has(key(pid)));
    const found = fresh.length ? lsofCwds(fresh) : new Map();
    for (const pid of fresh) if (found.has(pid)) cwdCache.set(key(pid), found.get(pid));
    const keep = new Set(pids.map(key));
    for (const k of cwdCache.keys()) if (!keep.has(k)) cwdCache.delete(k);
    for (const pid of pids) if (cwdCache.has(key(pid))) out.set(pid, cwdCache.get(key(pid)));
    return out;
  }
  // Windows has no lsof: an agent in one of the app's terminals has that terminal's folder
  const terms = readJSON(FILES.ptys, {});
  for (const pid of pids) { const host = hostPid(pid); if (terms[host]) out.set(pid, terms[host]); }
  return out;
}
function lsofCwds(pids) {
  const out = new Map();
  let pid = null;
  for (const l of sh('lsof', ['-a', '-d', 'cwd', '-Fn', '-p', pids.join(',')]).split('\n')) {
    if (l[0] === 'p') pid = +l.slice(1);
    else if (l[0] === 'n' && pid) out.set(pid, l.slice(1));
  }
  return out;
}

// The pid of the app terminal an agent runs in. On macOS the terminal execs the agent, so they are the same
// process; on Windows the terminal is a cmd.exe and the agent one of its descendants.
export function hostPid(pid) {
  if (!WIN || !pid) return pid;
  const terms = readJSON(FILES.ptys, {});
  const rows = new Map(processTable().map((r) => [r.pid, r]));
  for (let p = pid, guard = 0; p > 4 && guard < 64; p = rows.get(p)?.ppid, guard++) if (terms[p]) return p;
  return pid;
}

const transcriptCache = new Map(); // agent id -> path
const transcriptMiss = new Map();  // agent id -> when a search last came up empty, so it is not redone every second
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The `resume` subcommand of a codex command line: { id } for `resume [flags] <id>`, { last: true } for
// `resume --last` or the picker, null when this is not a resume. Read token by token, so a prompt that merely
// mentions "resume <uuid>" does not count.
export function codexResume(cmd) {
  const argv = String(cmd || '').split(/\s+/).filter(Boolean);
  const at = argv.findIndex((t, i) => t === 'resume' && argv.slice(0, i).every((x) => x.startsWith('-') || /(^|[\\/])(node|codex)(\.exe)?$/.test(x)));
  if (at < 0) return null;
  for (let i = at + 1; i < argv.length; i++) {
    if (UUID_RE.test(argv[i])) return { id: argv[i].toLowerCase() };
    if (argv[i] === '--last') return { last: true };
    if (!argv[i].startsWith('-')) break; // the prompt, or a flag's value
    if (!argv[i].includes('=') && argv[i + 1] && !argv[i + 1].startsWith('-') && !UUID_RE.test(argv[i + 1])) i++; // skip a flag's value
  }
  return { last: true };
}

// every rollout under sessions/YYYY/MM/DD, newest day first
function* codexRollouts(homes) {
  const kids = (d) => { try { return fs.readdirSync(d).sort().reverse(); } catch { return []; } };
  for (const home of homes) {
    const root = path.join(home, 'sessions');
    for (const y of kids(root)) for (const m of kids(path.join(root, y))) for (const d of kids(path.join(root, y, m))) {
      for (const f of kids(path.join(root, y, m, d))) if (f.startsWith('rollout-')) yield path.join(root, y, m, d, f);
    }
  }
}

// session_meta can be huge (it embeds instructions), so just pull cwd out of the head
function codexCwd(p) {
  try {
    const fd = fs.openSync(p, 'r'); const buf = Buffer.alloc(65536); fs.readSync(fd, buf, 0, 65536, 0); fs.closeSync(fd);
    const m = buf.toString('utf8').match(/"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    return m ? JSON.parse(`"${m[1]}"`) : null;
  } catch { return null; }
}

export function codexTranscript(id, cwd, start, cmd = '') {
  if (transcriptCache.has(id)) return transcriptCache.get(id);
  // the rollout appears with the first prompt, so a fresh session is looked for again soon; a resume search
  // walks every rollout and waits longer
  const resume = codexResume(cmd);
  if (Date.now() - (transcriptMiss.get(id) || 0) < (resume ? 60_000 : 3000)) return null;
  const homes = [process.env.CODEX_HOME, path.join(HOME, '.codex')].filter(Boolean);
  const found = (p) => { if (p) transcriptCache.set(id, p); else transcriptMiss.set(id, Date.now()); return p; };
  // `codex resume` (how the app brings agents back after a restart) keeps appending to the session's original
  // rollout, born long before this process: by the id in its name, or for --last the newest one written since
  if (resume?.id) {
    const suffix = `-${resume.id}.jsonl`;
    for (const p of codexRollouts(homes)) if (p.endsWith(suffix)) return found(p);
    return found(null);
  }
  if (resume?.last) {
    let best = null;
    for (const p of codexRollouts(homes)) {
      let st; try { st = fs.statSync(p); } catch { continue; }
      if (st.mtimeMs < start || (best && st.mtimeMs <= best.m) || codexCwd(p) !== cwd) continue;
      best = { p, m: st.mtimeMs };
    }
    return found(best?.p || null);
  }
  let best = null;
  for (const home of homes) {
    for (let d = 0; d < 3; d++) {
      const day = new Date(start + d * 86400_000);
      const dir = path.join(home, 'sessions', String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'));
      let files = [];
      try { files = fs.readdirSync(dir).filter((f) => f.startsWith('rollout-')); } catch { continue; }
      for (const f of files) {
        const p = path.join(dir, f);
        // the name carries the session's creation time (local); a session created before this process started
        // belongs to an earlier run, even if Codex touched the file since (it rewrites old rollouts on startup)
        const born = /^rollout-(\d{4})-(\d\d)-(\d\d)T(\d\d)-(\d\d)-(\d\d)/.exec(f);
        if (born && new Date(+born[1], born[2] - 1, +born[3], +born[4], +born[5], +born[6]).getTime() < start - 2000) continue;
        const st = fs.statSync(p);
        if (st.mtimeMs < start - 60_000) continue;
        try {
          // session_meta can be huge (it embeds instructions), so just pull cwd out of the head
          const fd = fs.openSync(p, 'r'); const buf = Buffer.alloc(65536); fs.readSync(fd, buf, 0, 65536, 0); fs.closeSync(fd);
          const m = buf.toString('utf8').match(/"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/);
          if (!m || JSON.parse(`"${m[1]}"`) !== cwd) continue;
        } catch { continue; }
        if (!best || st.mtimeMs > best.m) best = { p, m: st.mtimeMs };
      }
    }
  }
  if (best) transcriptCache.set(id, best.p);
  return best?.p || null;
}

function geminiTranscript(cwd, start) {
  const tmp = path.join(HOME, '.gemini', 'tmp');
  const names = [crypto.createHash('sha256').update(cwd).digest('hex')];
  const proj = readJSON(path.join(HOME, '.gemini', 'projects.json'), {}).projects?.[cwd];
  if (proj) names.push(proj);
  let best = null;
  for (const n of names) {
    const dir = path.join(tmp, n, 'chats');
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { continue; }
    for (const f of files) {
      const st = fs.statSync(path.join(dir, f));
      if (st.mtimeMs >= start - 60_000 && (!best || st.mtimeMs > best.m)) best = { p: path.join(dir, f), m: st.mtimeMs };
    }
  }
  return best?.p || null;
}

// OpenCode: an explicit resumed session, or the newest top-level session touched since this process started.
export function opencodeTranscript(cwd, start, home = process.env.XDG_DATA_HOME || path.join(HOME, '.local', 'share'), cmd = '') {
  const file = path.join(home, 'opencode', 'opencode.db');
  if (!fs.existsSync(file)) return null;
  const db = openDb(file);
  if (!db) return null;
  try {
    const argv = words(cmd), at = argv.findIndex((a) => a === '--session' || a === '-s');
    const id = at < 0 ? argv.find((a) => a.startsWith('--session='))?.slice(10) : argv[at + 1];
    let best = null;
    for (const table of ['session_v2', 'session']) {
      try {
        const row = id
          ? db.prepare(`SELECT id, time_updated FROM ${table} WHERE directory = ? AND id = ?`).get(cwd, id)
          : db.prepare(`SELECT id, time_updated FROM ${table} WHERE directory = ? AND parent_id IS NULL AND time_updated >= ? ORDER BY time_updated DESC LIMIT 1`).get(cwd, start - 60_000);
        if (row && (!best || row.time_updated > best.time_updated)) best = row;
      } catch { /* Older OpenCode installations only have the V1 tables. */ }
    }
    return best ? `${file}#${best.id}` : null;
  } finally { try { db.close(); } catch {} }
}

// Cursor: chats/<md5 of the workspace path>/<chat id>/store.db; take the one written to since the process started.
export function cursorTranscript(cwd, start, home = path.join(HOME, '.cursor')) {
  const dir = path.join(home, 'chats', crypto.createHash('md5').update(cwd).digest('hex'));
  let best = null;
  try {
    for (const id of fs.readdirSync(dir)) {
      const db = path.join(dir, id, 'store.db');
      let m = 0;
      for (const f of [db, `${db}-wal`]) { try { m = Math.max(m, fs.statSync(f).mtimeMs); } catch {} }
      if (m && m >= start - 60_000 && (!best || m > best.m)) best = { p: db, m };
    }
  } catch {}
  return best?.p || null;
}

// ---------------------------------------------------------------- working or not

// Whether a turn is under way, from the agent's own transcript: true, false, or null when the transcript cannot
// tell. CPU says little here, a turn mostly waits on the model. Checked every second, so each answer is kept
// until the file changes.
//  codex:    the last of task_started / task_complete / turn_aborted in the rollout
//  opencode: the session's newest message is the prompt, or a reply that is unfinished or calls tools
//  gemini:   the chat's last message is the prompt, or a reply that calls tools
const turnCache = new Map(); // transcript -> { key, busy }
const CODEX_TURN = /"type":"event_msg","payload":\{"type":"(task_started|task_complete|turn_aborted)"/g;

export function transcriptTouched(src) {
  const file = transcriptFile(src);
  if (!file) return 0;
  let m = 0;
  for (const f of ['opencode', 'cursor-agent', 'antigravity'].includes(src.format) ? [file, `${file}-wal`] : [file]) { try { m = Math.max(m, fs.statSync(f).mtimeMs); } catch {} }
  return m;
}

export function turnBusy(src) {
  if (!['codex', 'opencode', 'gemini', 'antigravity'].includes(src?.format)) return null;
  const file = transcriptFile(src);
  let size = 0;
  try { size = fs.statSync(file).size; } catch { return null; }
  const key = `${transcriptTouched(src)}:${size}`;
  const hit = turnCache.get(src.transcript);
  if (hit?.key === key) return hit.busy;
  let busy = null;
  try {
    if (src.format === 'codex') {
      const n = Math.min(size, 1 << 20);
      const fd = fs.openSync(file, 'r'); const buf = Buffer.alloc(n); fs.readSync(fd, buf, 0, n, size - n); fs.closeSync(fd);
      let last = null;
      for (const m of buf.toString('utf8').matchAll(CODEX_TURN)) last = m[1];
      busy = last ? last === 'task_started' : null;
    } else if (src.format === 'opencode') {
      const db = openDb(file);
      try {
        const id = src.transcript.slice(file.length + 1), v2 = openCodeV2(db, id);
        const row = db?.prepare(v2
          ? "SELECT type, data FROM session_message WHERE session_id = ? AND type IN ('user', 'assistant', 'idle') ORDER BY seq DESC LIMIT 1"
          : 'SELECT data FROM message WHERE session_id = ? ORDER BY time_created DESC, id DESC LIMIT 1').get(id);
        const d = row ? JSON.parse(row.data) : null;
        const role = v2 ? row?.type : d?.role;
        busy = !d ? null : role === 'user' || (role === 'assistant' && (!d.time?.completed || d.finish === 'tool-calls'));
      } finally { try { db?.close(); } catch {} }
    } else if (src.format === 'antigravity') {
      // the newest step: still running, or your prompt waiting for the model
      const db = openDb(file);
      // over only once the newest step is the model's finished turn with no tool calls: between steps (a tool's result
      // written, the model not yet answering) the newest step is finished too, and the turn is still going
      try {
        const last = db?.prepare('SELECT step_type, status, step_payload FROM steps ORDER BY idx DESC LIMIT 1').get();
        // status 6 is a step you interrupted (Esc), 7 one that failed: either way the turn is over, not still going
        busy = !last ? null : [6, 7].includes(last.status) ? false : !(last.step_type === 15 && last.status === 3 && !pbAt(Buffer.from(last.step_payload || []), 20, 7).length);
      }
      finally { try { db?.close(); } catch {} }
    } else {
      const last = (readJSON(file, {}).messages || []).at(-1);
      busy = !last ? null : last.type === 'user' || (last.type === 'gemini' && !!last.toolCalls?.length);
    }
  } catch { busy = null; }
  turnCache.set(src.transcript, { key, busy });
  return busy;
}

// A turn the transcript calls open, with nothing written for this long and nothing running, was cut off
// (the agent crashed or was killed mid-turn) and counts as idle.
const TURN_STALE = 10 * 60_000;

function processAgents() {
  const rows = processTable();
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const hits = rows.map((r) => ({ ...r, kind: kindOf(r.cmd) })).filter((r) => r.kind);
  const hitPids = new Map(hits.map((h) => [h.pid, h]));
  // keep only the outermost process of each agent (wrapper scripts spawn the real binary)
  const rootOf = (h) => {
    let root = h;
    for (let p = byPid.get(h.ppid); p; p = byPid.get(p.ppid)) if (hitPids.get(p.pid)?.kind === h.kind) root = p;
    return root;
  };
  // CPU of the agent and everything under it (the commands its tools run)
  const kids = new Map();
  for (const r of rows) { if (!kids.has(r.ppid)) kids.set(r.ppid, []); kids.get(r.ppid).push(r); }
  const treeCpu = (pid, seen = new Set()) => {
    if (seen.has(pid)) return 0;
    seen.add(pid);
    return (byPid.get(pid)?.cpu || 0) + (kids.get(pid) || []).reduce((t, k) => t + treeCpu(k.pid, seen), 0);
  };
  const roots = hits.filter((h) => rootOf(h) === h);
  const dirs = cwds(roots.map((r) => r.pid), new Map(roots.map((r) => [r.pid, r.start])));
  const agy = agyConversations(roots.filter((r) => r.kind === 'antigravity').map((r) => r.pid));
  return roots.filter((r) => dirs.get(r.pid)).map((r) => {
    const cwd = dirs.get(r.pid), id = `${r.kind}-${r.pid}`;
    const transcript = r.kind === 'codex' ? codexTranscript(id, cwd, r.start, r.cmd)
      : r.kind === 'gemini' ? geminiTranscript(cwd, r.start)
      : r.kind === 'opencode' ? opencodeTranscript(cwd, r.start, undefined, r.cmd)
      : r.kind === 'cursor-agent' ? cursorTranscript(cwd, r.start)
      : r.kind === 'antigravity' ? agy.get(r.pid) || null : null;
    const format = ['codex', 'gemini', 'opencode', 'cursor-agent', 'antigravity'].includes(r.kind) ? r.kind : null;
    const src = { transcript, format }, cpu = treeCpu(r.pid), touched = transcriptTouched(src);
    const turn = turnBusy(src);
    // no transcript to go by: busy while it burns CPU or keeps writing
    const busy = turn === null ? cpu > 4 || Date.now() - touched < 4000 : turn && (cpu > 4 || Date.now() - touched < TURN_STALE);
    return {
      id, pid: r.pid, kind: r.kind, name: `${r.kind}-${path.basename(cwd)}`.toLowerCase(), generated: true, cwd,
      status: busy ? 'busy' : 'idle', startedAt: r.start, updatedAt: Math.max(r.start, touched || 0),
      transcript, format,
    };
  });
}

// ---------------------------------------------------------------- friends' agents (multiplayer)

// A friend's agent gets an id of its own here: their machine id plus the id it has over there.
export const remoteId = (machine, agentId) => `r-${machine}-${agentId}`;
export const remoteLog = (machine, agentId) => path.join(REMOTE_DIR, machine, `${String(agentId).replace(/[^\w.-]/g, '_')}.jsonl`);
export const REMOTE_STALE = 10 * 60_000;  // a friend's agents leave the canvas this long after their machine went quiet
export const REMOTE_OFFLINE = 90_000;     // ... and show as offline after this

function remoteAgents() {
  const cfg = readJSON(FILES.remote, null);
  if (!cfg?.peers) return [];
  const states = readJSON(FILES.peerState, {});
  const now = Date.now(), out = [];
  for (const [m, peer] of Object.entries(cfg.peers)) {
    const st = states[m];
    if (!st || now - st.seen > REMOTE_STALE) continue;
    const owner = st.name || peer.name;
    for (const a of st.agents || []) {
      const closed = a.status === 'closed'; // a talk agent whose session ended; its owner still answers from a snapshot
      const log = remoteLog(m, a.id);
      out.push({
        id: remoteId(m, a.id), pid: null, kind: a.kind, name: a.name, cwd: `${owner}'s machine · ${a.project}`,
        status: closed ? 'closed' : now - st.seen > REMOTE_OFFLINE ? 'offline' : a.status, startedAt: a.startedAt, updatedAt: st.seen,
        transcript: fs.existsSync(log) ? log : null, format: 'remote',
        remote: { machine: m, owner, handle: peer.handle || null, agentId: a.id, project: a.project },
      });
    }
  }
  return out;
}

// Every agent Synapse knows about: this machine's, then friends' (multiplayer). Friends' agents carry `remote`.
export function listAgents() {
  return [...localAgents(), ...remoteAgents()];
}

// The processes and sessions answering a friend's questions (agent talk). They are never agents of their own:
// not listed, linked, shared or resumable. Read here rather than in talk.mjs, which imports this file.
export function externalForks() {
  const s = readJSON(FILES.talks, {});
  const sessions = new Set((s.conversations || []).map((c) => c.forkSession).filter((v) => typeof v === 'string' && v));
  const pids = new Set((s.running || []).map((r) => r.pid).filter(Number.isInteger));
  // rooms answer the same way: a read-only copy per mention, gone when it has answered
  const r = readJSON(FILES.rooms, {});
  for (const x of r.running || []) { if (typeof x.session === 'string' && x.session) sessions.add(x.session); if (Number.isInteger(x.pid)) pids.add(x.pid); }
  return { sessions, pids };
}

// agents the app runs over ACP (app/acp.mjs): each lists itself in ~/.synapse/acp/<session>.json with its exact
// status; the chat is read from the agent's own log, as for one in a terminal
const ACP_DIR = path.join(DATA, 'acp');
function acpAgents() {
  let names = [];
  try { names = fs.readdirSync(ACP_DIR).filter((n) => n.endsWith('.json')); } catch { return []; }
  const out = [];
  for (const n of names) {
    const s = readJSON(path.join(ACP_DIR, n), null);
    if (!s?.sessionId || !s.pid || !s.cwd) continue;
    if (!alive(s.pid)) { try { fs.unlinkSync(path.join(ACP_DIR, n)); } catch {} continue; }
    const transcript = s.kind === 'claude' ? claudeTranscript(s.sessionId, s.cwd)
      : s.kind === 'opencode' ? `${path.join(process.env.XDG_DATA_HOME || path.join(HOME, '.local', 'share'), 'opencode', 'opencode.db')}#${s.sessionId}` : null;
    out.push({
      id: s.sessionId, pid: s.pid, kind: s.kind, cwd: s.cwd, name: `${s.kind}-${path.basename(s.cwd)}`.toLowerCase(), generated: true,
      status: s.status || 'idle', startedAt: s.startedAt, updatedAt: s.updatedAt, transcript, format: s.kind, transport: 'acp',
    });
  }
  return out;
}

export function localAgents() {
  const ext = externalForks();
  const acp = DEMO ? [] : acpAgents(), acpIds = new Set(acp.map((a) => a.id));
  const found = (DEMO ? DEMO.demoAgents() : [...claudeAgents().filter((a) => !acpIds.has(a.id)), ...processAgents(), ...acp])
    .filter((a) => !ext.sessions.has(a.id) && !ext.pids.has(a.pid));
  if (!DEMO) carryOver(found);
  // generated names are <kind>-<folder>; a second agent of a kind in one folder is <kind>-<folder>-2, and so on,
  // in the order they started
  const taken = new Map();
  for (const a of found.filter((x) => x.generated).sort((x, y) => (x.startedAt || 0) - (y.startedAt || 0))) {
    const n = (taken.get(a.name) || 0) + 1;
    taken.set(a.name, n);
    if (n > 1) a.name = `${a.name}-${n}`;
  }
  for (const a of found) delete a.generated;
  // names given in the canvas or with `synapse rename` win over the generated ones
  const names = readJSON(FILES.names, {});
  // forks: which agent each one was forked from and the question it was given (the app records it by pid)
  const lineage = readJSON(FILES.lineage, {});
  return found.map((a) => {
    const n = names[a.id] ? { ...a, name: names[a.id], autoName: a.name } : { ...a };
    const host = a.pid && WIN ? hostPid(a.pid) : a.pid;
    if (host !== a.pid) n.hostPid = host;
    const f = lineage[host] || lineage[a.pid];
    return f ? { ...n, forkOf: f.parent, forkQ: f.question } : n;
  });
}

// Protected folders (right-click > Protect in the app, kept under "protected" in app.json): agents there only read
// and pull. To change code they first make a new branch in a worktree of its own, and send the user there.
export function protectedRoot(dir) {
  if (!dir) return null;
  const d = path.resolve(String(dir));
  return (readJSON(FILES.app, {}).protected || []).find((p) => typeof p === 'string' && (d === p || d.startsWith(p + path.sep))) || null;
}
export const protectRule = (root) => {
  const home = path.join(DATA, 'worktrees', path.basename(root));
  return `This folder, ${root}, is protected: here you only read and pull (git pull, git fetch, reading files, running read-only commands). ` +
    'Never edit, create or delete files in it, and never commit, check out, switch, reset, stash, merge or rebase in it. ' +
    `To change code, first make a new branch in a worktree of its own, e.g. \`git -C ${root} worktree add -b <branch> ${home}/<branch>\` ` +
    '(from the branch checked out here unless the user says otherwise), then tell the user "Switch to <that folder> and we continue there." ' +
    'and stop until they do. Synapse puts new worktrees of this repo in its sidebar by itself.';
};

// Codex, Gemini and the rest are known by their pid, so a restart makes them new to Synapse. The conversation
// file they write stays the same: an agent that comes back writing the transcript of one that is gone takes over
// its name, links, unread messages and plans.
export function carryOver(found) {
  const ids = readJSON(FILES.ids, {}), moved = new Map();
  let changed = false;
  for (const a of found) {
    if (a.kind === 'claude' || !a.transcript || ids[a.transcript] === a.id) continue; // a Claude session keeps its id
    const old = ids[a.transcript];
    if (old && !found.some((x) => x.id === old)) moved.set(old, a.id);
    delete ids[a.transcript];
    ids[a.transcript] = a.id; // newest last, so the oldest go first below
    changed = true;
  }
  if (!changed) return;
  writeJSON(FILES.ids, Object.fromEntries(Object.entries(ids).slice(-500)));
  if (moved.size) moveAgents(moved);
}

export function moveAgents(moved) {
  const to = (id) => moved.get(id) || id;
  const names = readJSON(FILES.names, {});
  for (const [o, n] of moved) if (names[o]) { names[n] ??= names[o]; delete names[o]; }
  writeJSON(FILES.names, names);
  const edges = readJSON(FILES.edges, []), pairs = new Set();
  writeJSON(FILES.edges, edges.map((e) => ({ ...e, from: to(e.from), to: to(e.to) })).filter((e) => {
    const k = `${e.from}>${e.to}`;
    if (e.from === e.to || pairs.has(k)) return false;
    pairs.add(k);
    return true;
  }));
  writeJSON(FILES.messages, readJSON(FILES.messages, []).map((m) => (m.delivered ? m : { ...m, from: to(m.from), to: to(m.to) })));
  const plans = readJSON(FILES.plans, []);
  for (const p of plans) {
    for (const m of [p.startedBy, ...p.members]) m.id = to(m.id);
    for (const t of p.tasks) if (t.owner) t.owner.id = to(t.owner.id);
  }
  writeJSON(FILES.plans, plans);
}

// Remember that the process `pid` was forked from agent `parent` to look into `question`. Entries for
// processes that are gone are dropped on the way, so the file never grows past what is running.
const processAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
export function recordFork(pid, parent, question) {
  const lineage = readJSON(FILES.lineage, {});
  for (const k of Object.keys(lineage)) if (!processAlive(Number(k))) delete lineage[k];
  lineage[pid] = { parent, question: String(question || ''), at: Date.now() };
  writeJSON(FILES.lineage, lineage);
}

// Rename an agent; an empty name goes back to the generated one. Links keep the new name too.
export function renameAgent(agent, name) {
  if (agent.remote) throw new Error(`${agent.name} runs on ${agent.remote.owner}'s machine; only they can rename it`);
  name = String(name ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 48);
  const others = localAgents().filter((a) => a.id !== agent.id);
  if (name && others.some((a) => a.name.toLowerCase() === name.toLowerCase())) throw new Error(`another agent is already called "${name}"`);
  const names = readJSON(FILES.names, {});
  if (name) names[agent.id] = name; else delete names[agent.id];
  writeJSON(FILES.names, names);
  const shown = name || agent.autoName || agent.name;
  const edges = readJSON(FILES.edges, []);
  let touched = false;
  for (const e of edges) {
    if (e.from === agent.id) { e.fromName = shown; touched = true; }
    if (e.to === agent.id) { e.toName = shown; touched = true; }
  }
  if (touched) writeJSON(FILES.edges, edges);
  return { id: agent.id, name: shown };
}

// A shared Codex app-server runs tools outside the terminal's process tree; use its exact thread first.
export function agentForProcess(pid, sessionId = process.env.CODEX_THREAD_ID || process.env.CODEX_SESSION_ID) {
  const agents = localAgents();
  const forced = process.env.SYNAPSE_AGENT;
  if (forced) return agents.find((a) => a.id === forced || a.name === forced) || null;
  if (sessionId) {
    const matches = agents.filter((a) => a.kind === 'codex' && a.transcript?.endsWith(`-${sessionId}.jsonl`));
    if (matches.length) return matches.length === 1 ? matches[0] : null;
  }
  const rows = new Map(processTable().map((r) => [r.pid, r]));
  for (let p = pid, guard = 0; p > 1 && guard < 64; p = rows.get(p)?.ppid, guard++) {
    const a = agents.find((x) => x.pid === p);
    if (a) return a;
  }
  return null;
}

// An @handle from the app's composer ("What-do-you-think-given" for "What do you think, given…"): the name with
// punctuation as dashes, maybe cut at a word end and numbered when names repeat. Only a single match counts.
const slugOf = (name) => String(name || '').toLowerCase().replace(/[^\w-]+/g, '-').replace(/[-_]{2,}/g, '-').replace(/^[-_]+|[-_]+$/g, '');
function byHandle(agents, q) {
  const h = slugOf(q).replace(/-\d+$/, (n) => (agents.some((a) => !a.remote && slugOf(a.name) === slugOf(q)) ? n : ''));
  if (h.length < 2) return null;
  const hits = agents.filter((a) => !a.remote && [a.name, a.autoName].some((n) => n && (slugOf(n) === h || slugOf(n).startsWith(`${h}-`))));
  return hits.length === 1 ? hits[0] : null;
}

// Resolve "name", "id" or a unique prefix of either. A friend's agent also answers to "name@friend" (their name or their handle).
export function findAgent(agents, query) {
  const q = String(query || '').toLowerCase().trim();
  // a name given in the app or the generated one (codex-staging); last, a part of either when only one agent has it
  const names = (a) => [a.name, a.autoName].filter(Boolean).map((n) => n.toLowerCase());
  const loose = q ? agents.filter((a) => !a.remote && names(a).some((n) => n.includes(q))) : [];
  return agents.find((a) => a.id === query || names(a).includes(q))
    || agents.find((a) => a.remote && (`${a.name}@${a.remote.owner}`.toLowerCase() === q || (a.remote.handle && `${a.name}@${a.remote.handle}`.toLowerCase() === q)))
    || agents.find((a) => a.name.toLowerCase().startsWith(q) || a.id.startsWith(q))
    || (loose.length === 1 ? loose[0] : null)
    || byHandle(agents, q);
}

// ---------------------------------------------------------------- projects & colours

// Group sessions by real project: worktrees share their main repo's git dir.
// `label` is what is shown (a name given in the canvas or with `synapse rename-project` wins),
// `autoLabel` is the generated one. `worktree` is set when cwd is in a linked worktree.
const projectCache = new Map();
// Where a folder's repository is, read from the files git keeps (no git process): the checkout's top, its git dir,
// the repo's shared git dir and the branch checked out ('HEAD' when detached). null outside a repository.
export function gitLocate(dir) {
  let d; try { d = fs.realpathSync(dir); } catch { return null; }
  if (/[\\/]\.git(?:[\\/]|$)/.test(d)) return null; // inside a git dir, not a checkout
  for (;;) {
    const dot = path.join(d, '.git');
    let st = null; try { st = fs.statSync(dot); } catch {}
    if (st) {
      let gitDir = dot;
      if (st.isFile()) { const m = fs.readFileSync(dot, 'utf8').match(/^gitdir:\s*(.+)$/m); if (!m) return null; gitDir = path.resolve(d, m[1].trim()); }
      let common = gitDir; try { common = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()); } catch {}
      let head; try { head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim(); } catch { return null; } // a worktree whose repo is gone
      const branch = head.startsWith('ref: refs/heads/') ? head.slice(16) : 'HEAD';
      return { top: d, gitDir, common, branch };
    }
    const up = path.dirname(d); if (up === d) return null; d = up;
  }
}

export function projectOf(cwd) {
  let p = projectCache.get(cwd);
  if (!p) {
    let key = null, label = path.basename(cwd), worktree = null;
    try {
      // from the files git keeps, not a git process: this ran for every folder while sessions came back at launch
      const g = gitLocate(cwd); if (!g) throw new Error('not a repository');
      const { top, common } = g;
      key = path.basename(common) === '.git' ? path.dirname(common) : common;
      label = path.basename(key);
      if (top && top !== key) worktree = { path: top, name: path.basename(top) }; // a linked worktree, not the repo's own folder
    } catch {}
    const wt = cwd.match(/[\\/]worktrees[\\/]([^\\/]+)[\\/]/); // e.g. ~/.superset/worktrees/<Project>/<branch>
    if (wt) label = wt[1];
    if (!key) key = `project:${label}`; // not a git repo: group by name
    else if (!worktree) { // a repo's own folder was once keyed by name: carry its given name over
      const given = readJSON(FILES.projects, {}), old = `project:${label}`;
      if (given[old] && !given[key]) { given[key] = given[old]; delete given[old]; writeJSON(FILES.projects, given); }
    }
    p = { key, autoLabel: label, worktree };
    projectCache.set(cwd, p);
  }
  const given = readJSON(FILES.projects, {})[p.key];
  return { key: p.key, label: given || p.autoLabel, autoLabel: p.autoLabel, worktree: p.worktree };
}

// A friend's agents are grouped by friend and project, apart from this machine's projects.
export function projectOfAgent(a) {
  if (!a.remote) return projectOf(a.cwd);
  const label = `${a.remote.owner} · ${a.remote.project}`;
  return { key: `remote:${a.remote.machine}:${a.remote.project}`, label, autoLabel: label };
}

// Rename a project; an empty name goes back to the generated one.
export function renameProject(key, name) {
  name = String(name ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 48);
  const live = new Map(localAgents().map((a) => { const p = projectOf(a.cwd); return [p.key, p]; }));
  if (name && [...live.values()].some((p) => p.key !== key && p.label.toLowerCase() === name.toLowerCase())) {
    throw new Error(`another project is already called "${name}"`);
  }
  const given = readJSON(FILES.projects, {});
  if (name) given[key] = name; else delete given[key];
  writeJSON(FILES.projects, given);
  const auto = live.get(key)?.autoLabel ?? [...projectCache.values()].find((p) => p.key === key)?.autoLabel ?? path.basename(key);
  return { key, label: name || auto };
}

// Stable colour per project: first come, first served from a flat palette, persisted.
// Print-ink colours that read on both the light and the dark canvas, ordered so neighbours
// are far apart in hue. Orange is left out: the canvas uses it for "working".
const PALETTE = ['#2F5BEA', '#E3A600', '#00A36C', '#E5458F', '#6F8F1F', '#7B4FD8', '#1D9BB0', '#C2410C', '#9C6B3C', '#0F766E', '#B0306A', '#64748B'];
// colours handed out before the palette changed, mapped slot for slot onto the new one
const OLD_PALETTE = ['#6C7CFF', '#F2B33D', '#2EC4A0', '#FF5C7A', '#A3D33C', '#D65FE0', '#3FB8F5', '#FF8552', '#E8D8B0', '#14A3A3', '#B7835A', '#A3ADC2'];
export function colorOf(key) {
  const colors = readJSON(FILES.colors, {});
  let migrated = false;
  for (const [k, c] of Object.entries(colors)) {
    const i = OLD_PALETTE.indexOf(c);
    if (i >= 0) { colors[k] = PALETTE[i]; migrated = true; }
  }
  // two projects on one slot (e.g. an agent still running older code picked one): first keeps it
  const seen = new Set();
  for (const [k, c] of Object.entries(colors)) {
    if (!seen.has(c)) { seen.add(c); continue; }
    const free = PALETTE.find((p) => !seen.has(p));
    if (free) { colors[k] = free; seen.add(free); migrated = true; }
  }
  if (migrated) writeJSON(FILES.colors, colors);
  if (!colors[key]) {
    const used = Object.values(colors);
    colors[key] = PALETTE.find((c) => !used.includes(c)) || PALETTE[used.length % PALETTE.length];
    writeJSON(FILES.colors, colors);
  }
  return colors[key];
}

// ---------------------------------------------------------------- messages

export function postMessage(from, to, text) {
  const all = readJSON(FILES.messages, []);
  const m = { id: crypto.randomUUID(), from: from.id, fromName: from.name, to: to.id, toName: to.name, text, t: Date.now(), delivered: false };
  all.push(m);
  writeJSON(FILES.messages, all.slice(-1000));
  const edge = readJSON(FILES.edges, []).find((e) => (e.from === from.id && e.to === to.id) || (e.from === to.id && e.to === from.id));
  logEvent({ type: 'message', edge: edge?.id, from: from.id, to: to.id, fromName: from.name, toName: to.name, preview: clip(text, 120) });
  return m;
}

export function takeInbox(id) {
  const all = readJSON(FILES.messages, []);
  const mine = all.filter((m) => m.to === id && !m.delivered);
  if (mine.length) { mine.forEach((m) => (m.delivered = true)); writeJSON(FILES.messages, all); }
  return mine;
}

export const linked = (edges, a, b) => edges.some((e) => (e.from === a && e.to === b) || (e.from === b && e.to === a));

// the GitHub user or org in a remote URL (https or ssh); null for anything not on GitHub
export function ownerFromRemote(remote) {
  const m = String(remote || '').trim().match(/github\.com[:/]+([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/[^\s]+$/i);
  return m ? m[1] : null;
}
