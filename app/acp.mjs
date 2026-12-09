// Agents over ACP (Agent Client Protocol, agentclientprotocol.com): the agent runs as a child process that speaks
// JSON-RPC on stdin/stdout instead of drawing a TUI. Synapse gets its turns, tool calls and permission requests as
// data, starts and stops turns exactly (session/prompt, session/cancel) and never types into a screen.
//
// To the rest of the app an ACP session looks like a terminal (the same shape node-pty gives: write, resize, kill,
// onData, onExit, pid), so every path that already drives a pty (the composer, Stop, the approval card, close,
// restore) keeps working: write() reads a pasted prompt + Enter, Esc, digits and arrows, and the "screen" is a
// readable log of the turn, with permission requests drawn the way Claude Code draws them so the GUI's card reads them.
//
// The chat itself comes from the agent's own log, as for terminal agents: Claude's ~/.claude/projects/…/<id>.jsonl,
// OpenCode's opencode.db. Each session is listed in ~/.synapse/acp/<id>.json (lib.mjs acpAgents) with its exact
// status from the protocol: busy while a turn runs, waiting while a permission request is open, idle otherwise.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const require = createRequire(import.meta.url);
export const ACP_KINDS = ['claude', 'opencode'];

// "claude --model 'opus' --resume <id>" -> words, quotes respected
const words = (cmd) => (String(cmd).match(/'[^']*'|"[^"]*"|\S+/g) || []).map((w) => w.replace(/^['"]|['"]$/g, ''));
const flag = (argv, ...names) => { for (const n of names) { const i = argv.indexOf(n); if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('-')) return argv[i + 1]; } return ''; };
const which = (name, envPath) => {
  for (const dir of String(envPath || '').split(path.delimiter)) { const f = path.join(dir, name); try { fs.accessSync(f, fs.constants.X_OK); return f; } catch {} }
  return '';
};

// What runs for a kind, from the command the app would have typed in a terminal (withModel / resumeCommand add flags)
export function acpPlan(kind, command, env) {
  const argv = words(command);
  if (kind === 'claude') {
    let bin; try { bin = require.resolve('@zed-industries/claude-code-acp/dist/index.js'); } catch { return null; }
    const claude = which('claude', env.PATH);
    return {
      // Electron runs the adapter as plain Node; it drives the claude you installed, not a copy of its own
      file: process.execPath, args: [bin],
      env: { ELECTRON_RUN_AS_NODE: '1', ...(claude ? { CLAUDE_CODE_EXECUTABLE: claude } : {}) },
      resume: flag(argv, '--resume', '-r'), model: flag(argv, '--model'), mode: flag(argv, '--permission-mode'),
    };
  }
  if (kind === 'opencode') {
    const bin = which('opencode', env.PATH);
    if (!bin) return null;
    return { file: bin, args: ['acp'], env: {}, resume: flag(argv, '--session'), model: '', mode: '' };
  }
  return null;
}

// a terminal-shaped ACP session
export function spawnAcp({ kind, cwd, command, env, cols = 120, dataDir }) {
  const plan = acpPlan(kind, command, env);
  if (!plan) throw new Error(`${kind} cannot run over ACP here`);
  const childEnv = { ...env, ...plan.env };
  delete childEnv.CLAUDECODE; delete childEnv.CLAUDE_CODE_ENTRYPOINT; // a Claude started from inside Claude refuses to run
  const child = spawn(plan.file, plan.args, { cwd, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  const dataFns = new Set(), exitFns = new Set();
  const emit = (s) => { const out = String(s).replace(/\r?\n/g, '\r\n'); for (const f of dataFns) try { f(out); } catch {} };
  const C = { dim: '\x1b[2m', bold: '\x1b[1m', cyan: '\x1b[36m', red: '\x1b[31m', green: '\x1b[32m', off: '\x1b[0m' };
  let width = cols;

  // ---- JSON-RPC over newline-delimited JSON
  let nextId = 1, buf = '', sessionId = '', loading = false, exited = false;
  const pending = new Map();
  const send = (o) => { if (!exited) try { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n'); } catch {} };
  const call = (method, params) => new Promise((ok, no) => { const id = nextId++; pending.set(id, { ok, no }); send({ id, method, params }); });
  const reply = (id, result) => send({ id, result });
  const fail = (id, message) => send({ id, error: { code: -32601, message } });
  child.stdout.on('data', (d) => {
    buf += d;
    let n;
    while ((n = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, n).trim(); buf = buf.slice(n + 1);
      if (!line) continue;
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.id != null && !m.method) { const p = pending.get(m.id); pending.delete(m.id); if (p) m.error ? p.no(new Error(m.error.message || 'ACP error')) : p.ok(m.result); continue; }
      try { onMessage(m); } catch {}
    }
  });
  let errTail = '';
  child.stderr.on('data', (d) => { errTail = (errTail + d).slice(-4000); });

  // ---- the session file lib.mjs lists (status, transcript)
  const dir = path.join(dataDir, 'acp');
  const started = Date.now();
  let status = 'idle', file = '';
  const save = () => {
    if (!sessionId) return;
    try {
      fs.mkdirSync(dir, { recursive: true });
      file = path.join(dir, `${sessionId.replace(/[^\w.-]/g, '_')}.json`);
      fs.writeFileSync(file, JSON.stringify({ sessionId, pid: child.pid, kind, cwd, status, startedAt: started, updatedAt: Date.now(), transport: 'acp' }));
    } catch {}
  };
  const setStatus = (s) => { if (s !== status) { status = s; save(); } };

  // ---- turns
  const queue = [];
  let busy = false;
  async function prompt(text) {
    if (!sessionId) { queue.push(text); return; }
    if (busy) { queue.push(text); emit(`${C.dim}(queued)${C.off}\n`); return; }
    // the model picker in a thread types "/model <id>" into Claude's prompt; here that is a protocol call
    const slash = /^\/model\s+(\S+)\s*$/.exec(text.trim());
    if (slash) { await setModel(slash[1]); return; }
    busy = true; setStatus('busy');
    emit(`\n${C.bold}› ${text.replace(/\n/g, '\n  ')}${C.off}\n\n`);
    try {
      const r = await call('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
      if (r?.stopReason === 'cancelled') emit(`\n${C.dim}Stopped.${C.off}\n`);
    } catch (e) { emit(`\n${C.red}${e.message}${C.off}\n`); }
    busy = false; ask = null; setStatus('idle');
    emit(`\n${C.dim}─ ready${C.off}\n`);
    if (queue.length) prompt(queue.shift());
  }
  async function setModel(id) {
    try { await call('session/set_model', { sessionId, modelId: id }); emit(`${C.dim}Model: ${id}${C.off}\n`); }
    catch (e) { emit(`${C.red}Model ${id}: ${e.message}${C.off}\n`); }
  }

  // ---- what the agent sends
  const tools = new Map();
  let ask = null; // an open permission request: { id, options, at }
  function onMessage(m) {
    if (m.method === 'session/update') {
      if (loading) return; // a resumed session replays its history: the chat shows it from the log already
      const u = m.params?.update || {};
      switch (u.sessionUpdate) {
        case 'agent_message_chunk': if (u.content?.type === 'text') emit(u.content.text); break;
        case 'agent_thought_chunk': if (u.content?.type === 'text') emit(`${C.dim}${u.content.text}${C.off}`); break;
        case 'tool_call': {
          const seen = tools.get(u.toolCallId);
          tools.set(u.toolCallId, { title: u.title || seen?.title || 'tool', kind: u.kind || seen?.kind });
          if (!seen || (u.title && u.title !== seen.title && !/^(Terminal|Read|Edit|Write)$/.test(u.title))) emit(`\n${C.cyan}● ${u.title || 'tool'}${C.off}\n`);
          break;
        }
        case 'tool_call_update':
          if (u.status === 'completed') emit(`${C.dim}  ⎿ done${C.off}\n`);
          else if (u.status === 'failed') emit(`${C.red}  ⎿ failed${C.off}\n`);
          break;
        case 'plan': emit(`\n${C.bold}Plan${C.off}\n${(u.entries || []).map((e) => `  ${e.status === 'completed' ? '✔' : e.status === 'in_progress' ? '◐' : '☐'} ${e.content}`).join('\n')}\n`); break;
        default: break;
      }
      return;
    }
    if (m.method === 'session/request_permission') {
      const p = m.params || {};
      // once before always, allow before reject: Enter on the first choice never grants more than this one call
      const rank = { allow_once: 0, allow_always: 1, reject_once: 2, reject_always: 3 };
      const options = (p.options || []).filter((o) => o?.optionId).sort((a, b) => (rank[a.kind] ?? 9) - (rank[b.kind] ?? 9));
      ask = { id: m.id, options, sel: 0 };
      setStatus('waiting');
      drawAsk(p.toolCall || {});
      return;
    }
    // Claude and OpenCode do their own file and shell work; nothing else is offered to them (initialize says so)
    if (m.id != null && m.method) fail(m.id, `${m.method} is not supported by Synapse`);
  }
  function drawAsk(tc) {
    const title = tc.title || tools.get(tc.toolCallId)?.title || 'Permission';
    const input = tc.rawInput && typeof tc.rawInput === 'object' ? (tc.rawInput.command || tc.rawInput.file_path || tc.rawInput.url || '') : '';
    const rule = '─'.repeat(Math.max(20, Math.min(width - 2, 80)));
    emit(`\n${rule}\n ${C.bold}${kindLabel(tc.kind || tools.get(tc.toolCallId)?.kind)}${C.off}\n\n   ${title}${input && !title.includes(input) ? `\n   ${input}` : ''}\n\n Do you want to proceed?\n`);
    ask.options.forEach((o, i) => emit(` ${i === ask.sel ? '❯' : ' '} ${i + 1}. ${o.name}\n`));
    emit(`\n Enter to select · Esc to cancel\n`);
  }
  const kindLabel = (k) => ({ execute: 'Bash command', edit: 'Edit file', delete: 'Delete file', move: 'Move file', read: 'Read file', fetch: 'Fetch', search: 'Search' }[k] || 'Tool use');
  function answer(i) {
    if (!ask) return;
    const o = ask.options[i];
    reply(ask.id, o ? { outcome: { outcome: 'selected', optionId: o.optionId } } : { outcome: { outcome: 'cancelled' } });
    emit(`${C.dim}  → ${o ? o.name : 'cancelled'}${C.off}\n\n`);
    ask = null;
    setStatus(busy ? 'busy' : 'idle');
  }

  // ---- keys from the terminal or the GUI (pty.write)
  let line = '', pasting = false;
  function write(data) {
    let s = String(data);
    while (s.length) {
      if (s.startsWith('\x1b[200~')) { pasting = true; s = s.slice(6); continue; }
      if (s.startsWith('\x1b[201~')) { pasting = false; s = s.slice(6); continue; }
      if (pasting) { const end = s.indexOf('\x1b[201~'); const part = end < 0 ? s : s.slice(0, end); line += part.replace(/\r/g, '\n'); s = s.slice(part.length); continue; }
      const arrow = /^\x1b\[([ABCD])/.exec(s);
      if (arrow) { if (ask) { ask.sel = Math.max(0, Math.min(ask.options.length - 1, ask.sel + (arrow[1] === 'A' ? -1 : arrow[1] === 'B' ? 1 : 0))); } s = s.slice(3); continue; }
      if (s.startsWith('\x1b[')) { const m = /^\x1b\[[0-?]*[ -/]*[@-~]/.exec(s); s = s.slice(m ? m[0].length : 2); continue; }
      const c = s[0]; s = s.slice(1);
      if (c === '\x1b' || c === '\x03') { // Esc / Ctrl+C: decline what it asks, or stop the turn
        if (ask) answer(ask.options.findIndex((o) => /^reject/.test(o.kind)));
        else if (busy) send({ method: 'session/cancel', params: { sessionId } });
        else if (line) { line = ''; emit('\r\x1b[2K'); }
        continue;
      }
      if (ask) {
        if (/[1-9]/.test(c)) answer(+c - 1);
        else if (c === '\r' || c === '\n') answer(ask.sel);
        else if (c === 'y') answer(ask.options.findIndex((o) => /^allow/.test(o.kind)));
        else if (c === 'n') answer(ask.options.findIndex((o) => /^reject/.test(o.kind)));
        continue;
      }
      if (c === '\r') { const text = line.trim(); line = ''; emit('\r\x1b[2K'); if (text) prompt(text); continue; }
      if (c === '\x7f' || c === '\b') { if (line) { line = line.slice(0, -1); emit('\b \b'); } continue; }
      if (c >= ' ' || c === '\n') { line += c; emit(c); }
    }
  }

  // ---- start: initialize, then a new session or the old one again
  (async () => {
    try {
      await call('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
      emit(`${C.dim}${kind === 'claude' ? 'Claude Code' : 'OpenCode'} over ACP · ${cwd.replace(os.homedir(), '~')}${C.off}\n`);
      let s = null;
      if (plan.resume) {
        loading = true;
        try { await call('session/load', { sessionId: plan.resume, cwd, mcpServers: [] }); s = { sessionId: plan.resume }; }
        catch (e) { emit(`${C.dim}Could not resume (${e.message}); starting fresh.${C.off}\n`); }
        loading = false;
      }
      if (!s) s = await call('session/new', { cwd, mcpServers: [] });
      sessionId = s.sessionId;
      save();
      if (plan.model) await setModel(plan.model);
      if (plan.mode) await call('session/set_mode', { sessionId, modeId: plan.mode }).catch(() => {});
      emit(`${C.dim}─ ready${C.off}\n`);
      if (queue.length) prompt(queue.shift());
    } catch (e) {
      emit(`${C.red}ACP: ${e.message}${C.off}\n${errTail ? `${C.dim}${errTail.slice(-1200)}${C.off}\n` : ''}`);
    }
  })();

  child.on('exit', (code) => {
    exited = true;
    for (const p of pending.values()) p.no(new Error('The agent exited'));
    pending.clear();
    if (file) try { fs.unlinkSync(file); } catch {}
    for (const f of exitFns) try { f({ exitCode: code ?? 0 }); } catch {}
  });
  child.on('error', (e) => { emit(`${C.red}${e.message}${C.off}\n`); });

  return {
    pid: child.pid, process: kind, acp: true,
    get sessionId() { return sessionId; },
    onData: (f) => { dataFns.add(f); return { dispose: () => dataFns.delete(f) }; },
    onExit: (f) => { exitFns.add(f); return { dispose: () => exitFns.delete(f) }; },
    write, prompt,
    resize: (c) => { width = c || width; },
    kill: () => { try { child.stdin.end(); } catch {} try { child.kill('SIGTERM'); } catch {} setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 3000); },
  };
}
