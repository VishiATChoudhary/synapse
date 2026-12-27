// Renderer: owns the slot model (project → worktree → slot → stack of sessions), draws the
// sidebar, the deck of cards, the terminals and the fan-out tree. PTYs live in the main process.
import { Terminal } from '../node_modules/@xterm/xterm/lib/xterm.mjs';
import { FitAddon } from '../node_modules/@xterm/addon-fit/lib/addon-fit.mjs';
import { SearchAddon } from '../node_modules/@xterm/addon-search/lib/addon-search.mjs';
import { allThemes, CURSORS, currentLook, flipLook, FONTS, paint, setCustomThemes, setLook, termOptions, themeOf, xtermTheme } from './looks.js';
import { ACTIONS, COMMANDS, comboOf, match as matchShortcut, pretty, setShortcuts, shortcuts, usable } from './shortcuts.js';
import { createActivityView } from '../../public/activity.mjs';
import { playSound, DONE_SOUNDS } from './sounds.js';

const $ = (s) => document.querySelector(s);
// Windows has no ⌘: the app's shortcuts are Ctrl+Shift+key there (Alt adds what ⇧ adds on a Mac), and every
// title and hint written with Mac glyphs is rewritten to say so (winKeys below)
const WIN = navigator.userAgent.includes('Windows');
const FINDER = WIN ? 'Explorer' : navigator.userAgent.includes('Mac') ? 'Finder' : 'file manager';
const revealItem = (dir) => ({ label: `Open in ${FINDER}`, run: () => synapse.files.reveal(dir).catch((e) => toast(e.message, true)) });
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

// Small inline SVGs inherit the current theme and need no image dependency.
function gitIcon(kind) {
  const paths = {
    branch: '<circle cx="5" cy="4" r="2"/><circle cx="5" cy="16" r="2"/><circle cx="15" cy="4" r="2"/><path d="M5 6v8m10-8c0 5-10 2-10 8"/>',
    worktree: '<path d="M3 4h5l2 3h7v10H3zM7 11h6m-3-3v6"/>',
    remote: '<path d="M5 14a4 4 0 0 1 0-8 5 5 0 0 1 9-1 4.5 4.5 0 0 1 1 9M10 10v8m-3-3 3 3 3-3"/>',
    OPEN: '<circle cx="5" cy="4" r="2"/><circle cx="5" cy="16" r="2"/><circle cx="15" cy="16" r="2"/><path d="M5 6v8m10 0V8c0-3-3-4-5-4m2-2-2 2 2 2"/>',
    CLOSED: '<circle cx="5" cy="4" r="2"/><circle cx="5" cy="16" r="2"/><path d="M5 6v8m7-10 5 5m0-5-5 5m2 3v4"/>',
    MERGED: '<circle cx="5" cy="4" r="2"/><circle cx="5" cy="16" r="2"/><circle cx="15" cy="4" r="2"/><path d="M5 6v8m0-7c0 5 10 2 10-1"/>',
    trash: '<path d="M3 5h14M8 5V2h4v3M5 5l1 13h8l1-13M8 8v7m4-7v7"/>',
    clone: '<path d="M10 3v9m-4-4 4 4 4-4M4 14v2a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1v-2"/>',
    folder: '<path d="M2.5 5.5a1 1 0 0 1 1-1h4l2 2h7a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1h-13a1 1 0 0 1-1-1z"/>',
    plus: '<path d="M10 4v12M4 10h12"/>',
    library: '<rect x="3" y="3" width="6" height="6" rx="1.5"/><rect x="11" y="3" width="6" height="6" rx="1.5"/><rect x="3" y="11" width="6" height="6" rx="1.5"/><rect x="11" y="11" width="6" height="6" rx="1.5"/>',
    list: '<path d="M7 5h10M7 10h10M7 15h10M3 5h.01M3 10h.01M3 15h.01"/>',
  };
  const icon = el('span', 'git-icon');
  icon.innerHTML = `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[kind] || paths.branch}</svg>`;
  return icon;
}
// a project's picture (its GitHub owner's, from the GUI server) over a coloured letter, as in the GUI sidebar
function projectBadge(dir, name) {
  let h = 0; for (const c of String(dir || name)) h = (h * 31 + c.charCodeAt(0)) % 360; // the GUI's hueOf, so the colours match
  const b = el('span', 'proj-badge', String(name || '?').slice(0, 1).toUpperCase());
  b.style.setProperty('--badge', `oklch(70% 0.13 ${h})`);
  let origin = ''; try { origin = workspaceFrame.src ? new URL(workspaceFrame.src).origin : ''; } catch {}
  if (origin && dir) {
    const img = el('img'); img.alt = ''; img.loading = 'lazy'; img.referrerPolicy = 'no-referrer';
    img.onload = () => b.classList.add('has-img'); img.onerror = () => img.remove();
    img.src = `${origin}/api/avatar?${new URLSearchParams({ dir })}`; b.append(img);
  }
  return b;
}
const prStatuses = new Map();
function prBadge(pr) {
  const badge = gitIcon(pr.state);
  badge.classList.add('pr-status', pr.state.toLowerCase());
  badge.title = `PR #${pr.number} · ${pr.state.toLowerCase()}`;
  badge.setAttribute('role', 'img'); badge.setAttribute('aria-label', badge.title);
  return badge;
}

// ---------------------------------------------------------------- model

const M = {
  projects: [],   // from main: { key, label, path, color, worktrees: [{ path, branch, name }] }
  agents: {},     // ptyId -> { synapseId, name, kind, status }
  unread: {},     // synapseId -> count
  talks: [],      // open agent talk conversations, both sides: { id, role, peerName, peerHandle, target, targetName, ... }
  profiles: {},
  slots: [],      // { id, worktree, sessions: [Session], path: [sessionId] }
  collapsed: new Set(), // hidden child branches; sessions keep running
  layouts: [],    // split trees: slot id leaves, or { direction, first, second }
  focused: null,  // slot id
  open: new Set(),// collapsed projects are not in here
  demo: false,
};
let nextId = 1;
// Session: { id, pty, kind, title, question, parent, status, exited, term, fit, el }

const slot = (id) => M.slots.find((s) => s.id === id);
const focusedSlot = () => slot(M.focused);
const sess = (s, id) => s.sessions.find((x) => x.id === id);
const children = (s, id) => s.sessions.filter((x) => x.parent === id);
const top = (s) => s && sess(s, s.path[s.path.length - 1]);
const root = (s) => s.sessions.find((x) => x.parent == null);
const worktreeOf = (p) => { for (const pr of M.projects) for (const w of pr.worktrees) if (w.path === p) return { project: pr, worktree: w }; return null; };

function focusPath(s, id) {
  const path = [];
  for (let cur = id; cur != null; cur = sess(s, cur)?.parent) path.unshift(cur);
  s.path = path;
  for (const id of path) M.collapsed.delete(id);
}

function selectSession(s, id = top(s)?.id) {
  M.focused = s.id;
  if (id != null) focusPath(s, id);
  closeCanvas();
  render();
  if (workspaceOpen && top(s)) workspacePost({ type: 'synapse:desktop-navigate', view: 'session', id: `desktop-${top(s).key}` });
  if (!workspaceOpen && $('#modal').hidden && !fanOpen) top(s)?.term.focus();
}

function statusOf(x) {
  if (x.exited) return 'exited';
  if (x.kind === 'shell') return 'shell';
  const a = M.agents[x.pty];
  if (!a) return 'idle';
  const st = agentWorking(a) ? 'working' : a.status === 'waiting' || a.status === 'needs_input' ? 'waiting' : 'idle';
  // an agent that has worked and gone quiet is done: its square lights green until it starts again
  return st === 'idle' && x.ran ? 'done' : st;
}
const agentWorking = (a) => a.status === 'busy' || a.status === 'working' || a.status === 'running';

// ---------------------------------------------------------------- terminals

// the terminal's colours come from the chosen theme (looks.js)
const termTheme = () => xtermTheme();
paint();

// Paths in a terminal ("app/main.mjs:12", "~/notes.md", "Update(src/x.ts)") underline once Synapse confirms they
// exist in the session's folder; ⌘-click (Ctrl-click on Windows) opens one beside the terminal (public/file.html)
const FILE_RE = /(?<![\w/.:@-])~?\/?[\w.@+-]+(?:\/[\w.@+-]+)*\/?(?::\d+(?:[-:]\d+)?|#L\d+(?:-L?\d+)?)?/g;
const looksLikeFile = (t) => t.length > 2 && (t.includes('/') || /\.[A-Za-z]\w{0,7}(?::\d|#L|$)/.test(t)) && !/^\/+$/.test(t) && !/^\d+(\.\d+)+$/.test(t);
const pathSeen = new Map(); // cwd + path -> true, or the time it was missing (asked again a few seconds later)
const linkMod = (e) => (WIN ? e.ctrlKey : e.metaKey);
async function pathsExist(cwd, paths) {
  const ask = paths.filter((p) => { const v = pathSeen.get(cwd + '\0' + p); return v !== true && !(v > Date.now() - 5000); });
  if (ask.length) {
    const found = await synapse.files.exists(cwd, ask).catch(() => ({}));
    for (const p of ask) pathSeen.set(cwd + '\0' + p, found[p] ? true : Date.now());
  }
  return paths.filter((p) => pathSeen.get(cwd + '\0' + p) === true);
}
function pathLinks(term, cwd) {
  const cell = term.buffer.active.getNullCell();
  return {
    async provideLinks(y, callback) {
      const buf = term.buffer.active;
      // a long path wraps: read the whole wrapped line, cell by cell so wide characters keep columns right
      let start = y - 1, end = y - 1;
      while (start > 0 && buf.getLine(start)?.isWrapped) start--;
      while (buf.getLine(end + 1)?.isWrapped) end++;
      let text = '';
      const at = [];
      for (let r = start; r <= end; r++) {
        const line = buf.getLine(r);
        for (let c = 0; line && c < line.length; c++) {
          if (!line.getCell(c, cell)?.getWidth()) continue;
          const ch = cell.getChars() || ' ';
          text += ch; for (let i = 0; i < ch.length; i++) at.push([r, c]);
        }
      }
      const hits = [...text.matchAll(FILE_RE)].map((m) => ({ i: m.index, t: m[0].replace(/[.,;:)]+$/, '') }))
        .filter((m) => looksLikeFile(m.t) && at[m.i][0] <= y - 1 && at[m.i + m.t.length - 1][0] >= y - 1);
      if (!hits.length) return callback(undefined);
      const ok = new Set(await pathsExist(cwd(), [...new Set(hits.map((m) => m.t))]));
      callback(hits.filter((m) => ok.has(m.t)).map((m) => {
        const [r0, c0] = at[m.i], [r1, c1] = at[m.i + m.t.length - 1];
        return {
          range: { start: { x: c0 + 1, y: r0 + 1 }, end: { x: c1 + 1, y: r1 + 1 } }, text: m.t,
          decorations: { underline: true, pointerCursor: true },
          activate: (e, t) => { if (linkMod(e)) openFile(t, cwd(), term); },
        };
      }));
    },
  };
}
// links a program prints itself (OSC 8): files open beside the terminal, web pages in the browser
const termLinks = (cwd, term) => ({
  allowNonHttpProtocols: true,
  activate: (e, uri) => {
    if (!linkMod(e)) return;
    if (/^file:/.test(uri)) openFile(decodeURIComponent(new URL(uri).pathname), cwd(), term());
    else if (/^https?:/.test(uri)) window.open(uri);
  },
});
// each tab keeps its own file: the pane shows the file opened from the tab in front, and switching back finds it as it
// was left (scroll, zoom, unsaved typing)
const files = new Map(); // session -> { frame, wide }
// files and folders dropped on a terminal type their paths into it, quoted like Terminal.app does, so Claude, Codex
// and the rest get them as if pasted (an image path dropped on Claude attaches the image)
const shellQuote = (p) => (/^[\w@%+=:,./~-]+$/.test(p) ? p : WIN ? `"${p}"` : `'${p.replace(/'/g, "'\\''")}'`);
function dropPaths(wrap, term) {
  const files = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  wrap.addEventListener('dragover', (e) => { if (!files(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; wrap.classList.add('drop-on'); });
  wrap.addEventListener('dragleave', (e) => { if (!wrap.contains(e.relatedTarget)) wrap.classList.remove('drop-on'); });
  wrap.addEventListener('drop', (e) => {
    wrap.classList.remove('drop-on');
    if (!files(e)) return;
    e.preventDefault();
    const paths = [...e.dataTransfer.files].map((f) => synapse.pathForFile(f)).filter(Boolean);
    if (!paths.length) return;
    term.paste(`${paths.map(shellQuote).join(' ')} `);
    term.focus();
  });
}
let fileBase = null;
// GitHub owner pictures for projects come from the local server (it reads each checkout's origin)
let avatarBase = null; const avatarMiss = new Set();
synapse.canvas().then((url) => { avatarBase = url; try { render(); } catch {} }).catch(() => {});
const ownerOf = (term) => { for (const s of M.slots) for (const x of s.sessions) if (x.term === term) return x; return null; };
async function openFile(target, cwd, term) {
  const x = ownerOf(term);
  if (!x) return;
  try {
    const base = await (fileBase ||= synapse.canvas().catch((e) => { fileBase = null; throw e; }));
    let f = files.get(x);
    if (!f) {
      const frame = el('iframe', 'file-frame');
      frame.title = 'File'; frame.allow = 'clipboard-write';
      $('#file-pane').appendChild(frame);
      files.set(x, f = { frame, wide: false });
    }
    f.frame.src = new URL(`file?${new URLSearchParams({ path: target, cwd: cwd || '', theme: document.documentElement.dataset.theme, ...(f.wide ? { wide: '1' } : {}) })}`, base).href;
    syncFile();
  } catch (e) { toast(e.message, true); }
}
function syncFile() {
  const live = new Set(M.slots.flatMap((s) => s.sessions));
  for (const [x, f] of files) if (!live.has(x)) { f.frame.remove(); files.delete(x); }
  const cur = workspaceOpen ? null : files.get(top(focusedSlot()));
  for (const f of files.values()) f.frame.hidden = f !== cur;
  $('#file-pane').hidden = !cur;
  $('.work').classList.toggle('file-wide', !!cur?.wide);
}
function closeFile(x) {
  files.get(x)?.frame.remove();
  files.delete(x);
  syncFile();
  top(focusedSlot())?.term.focus();
}
addEventListener('message', (ev) => {
  const [x, f] = [...files].find(([, f]) => f.frame.contentWindow === ev.source) || [];
  if (!f) return;
  if (ev.data?.type === 'synapse:file-close') closeFile(x);
  if (ev.data?.type === 'synapse:file-wide') { f.wide = !!ev.data.wide; syncFile(); }
  // comments from the file pane: typed into this tab's agent and sent
  if (ev.data?.type === 'synapse:file-comments') {
    const reply = (r) => ev.source?.postMessage({ type: 'synapse:file-comments-result', ...r }, '*');
    const text = String(ev.data.text || '').slice(0, 12000);
    if (x.exited || x.kind === 'shell' || !text.trim()) return reply({ ok: false, error: x.kind === 'shell' ? 'this tab is a shell, not an agent' : 'this session has ended' });
    Promise.resolve(synapse.pty.submit(x.pty, text)).then(() => reply({ ok: true }), (e) => reply({ ok: false, error: e.message }));
  }
});
// the pane's width follows its left edge and is kept for next time
{
  const pane = $('#file-pane'), saved = +localStorage.getItem('synapse-file-width');
  if (saved) pane.style.setProperty('--file-w', `${saved}px`);
  $('#file-grip').addEventListener('pointerdown', (e) => {
    e.preventDefault();
    $('#file-grip').setPointerCapture(e.pointerId);
    pane.classList.add('dragging');
    const right = pane.getBoundingClientRect().right;
    const move = (m) => pane.style.setProperty('--file-w', `${Math.round(right - m.clientX)}px`);
    const up = () => {
      pane.classList.remove('dragging');
      $('#file-grip').removeEventListener('pointermove', move);
      localStorage.setItem('synapse-file-width', String(Math.round(pane.getBoundingClientRect().width)));
    };
    $('#file-grip').addEventListener('pointermove', move);
    $('#file-grip').addEventListener('pointerup', up, { once: true });
  });
}

async function makeSession(s, { kind, title, question = null, parent = null, key = null, spawn }) {
  const wrap = el('div', 'term');
  $('#stage').appendChild(wrap);
  const term = new Terminal({
    ...termOptions(), allowProposedApi: true, scrollback: 5000, macOptionIsMeta: true, linkHandler: termLinks(() => s.worktree, () => term),
  });
  const search = new SearchAddon();
  term.loadAddon(search);
  term.registerLinkProvider(pathLinks(term, () => s.worktree));
  dropPaths(wrap, term);
  const fit = new FitAddon();
  term.loadAddon(fit);
  // measure while shown: a hidden element makes fit() fall back to 80x24, and the pty would start at that size
  const wasVisible = wrap.classList.contains('visible');
  wrap.classList.add('visible');
  term.open(wrap);
  // app shortcuts pass through; the macOS editing keys xterm drops or mis-sends become their readline
  // bytes (⌘⌫ clears the line, ⌘← / ⌘→ jump to its ends); everything else goes to the pty as is
  term.attachCustomKeyEventHandler((e) => {
    if (e.type === 'keydown' && matchShortcut(e)) return false; // the user's own shortcuts (shortcuts.js) never reach the pty
    // Shells keep Enter; agents receive the enhanced-keyboard newline sequence, also when one runs inside a shell tab
    // (claude typed at the prompt): the shell tab asks which program is in front
    if (e.type === 'keydown' && e.key === 'Enter' && e.shiftKey && !e.metaKey && !e.altKey && !e.ctrlKey && !e.isComposing) {
      e.preventDefault();
      if (kind !== 'shell') term.input('\x1b[13;2u');
      else foreground(term).then((fg) => term.input(!fg || SHELL_RE.test(fg.split(/\s+/)[0]) ? '\r' : '\x1b[13;2u'));
      return false;
    }
    if (e.type === 'keydown' && agentKey(e)) return false; // ⌃1-9 launch agents, never reach the pty
    // ⌥ is meta, except where the layout types ASCII with it (German ⌥L is @, ⌥5 is [): send that character
    if (!WIN && e.type === 'keydown' && e.altKey && !e.metaKey && !e.ctrlKey && /^[!-~]$/.test(e.key)) {
      e.preventDefault(); term.input(e.key); return false;
    }
    if (WIN && e.type === 'keydown' && e.ctrlKey && !e.altKey) { // Windows terminal habits: Ctrl+V pastes, Ctrl+Shift+C/V copy and paste
      if (!e.shiftKey && e.code === 'KeyV') return false; // the browser's paste event reaches xterm
      if (e.shiftKey && e.code === 'KeyC') { e.preventDefault(); const sel = term.getSelection(); if (sel) navigator.clipboard.writeText(sel); return false; }
      if (e.shiftKey && e.code === 'KeyV') { e.preventDefault(); navigator.clipboard.readText().then((t) => t && term.paste(t)); return false; }
      if (!e.shiftKey && e.code === 'KeyC' && term.hasSelection()) { e.preventDefault(); navigator.clipboard.writeText(term.getSelection()); term.clearSelection(); return false; }
    }
    if (!appMod(e) || e.type !== 'keydown') return true;
    if (APP_KEYS.has(keyName(e))) return false;
    const bytes = (WIN ? !e.altKey : !e.shiftKey && !e.altKey && !e.ctrlKey) && META_EDIT[e.key];
    if (!bytes) return true;
    e.preventDefault(); term.input(bytes); return false;
  });
  fit.fit();
  if (!wasVisible) wrap.classList.remove('visible'); // renderStage() decides what is shown
  let pty, pid;
  let account = '';
  try { ({ id: pty, pid, account = '' } = await spawn(term.cols, term.rows)); }
  catch (error) { term.dispose(); wrap.remove(); throw error; }
  synapse.pty.resize(pty, term.cols, term.rows); // whatever the spawner defaulted to, the pty and the view agree from the first frame
  const x = { id: nextId++, key: /^[\w-]{1,80}$/.test(key || '') ? key : crypto.randomUUID(), pty, pid, account, updatedAt: Date.now(), activeAt: Date.now(), kind, title, question, parent, exited: false, term, fit, search, el: wrap };
  search.onDidChangeResults((r) => { if (finder?.x === x) finder.count(r); });
  // a terminal shown inside the GUI (docked) is already the one the page shows: clicking it selects nothing
  wrap.addEventListener('pointerdown', () => { if (M.focused !== s.id && !x.docked) selectSession(s, x.id); });
  wrap.addEventListener('focusin', () => { if (M.focused !== s.id && !x.docked) selectSession(s, x.id); });
  term.onData(sforkFilter(() => x));
  term.onResize(({ cols, rows }) => synapse.pty.resize(pty, cols, rows));
  s.sessions.push(x);
  focusPath(s, x.id);
  return x;
}

synapse.pty.onData(({ id, data }) => { for (const s of M.slots) for (const x of s.sessions) if (x.pty === id) { x.updatedAt = Date.now(); x.term.write(data); watchTrust(x); } });

// Claude Code and Codex ask whether to trust a folder they have not worked in before ("No, exit" is the default).
// Agents started from Synapse trust their folder by themselves: for the first two minutes of a session, a trust
// question on its screen is answered with its "Yes" option (arrow keys to it, then Enter), once.
const TRUSTING = new Set(['claude', 'codex']);
function watchTrust(x) {
  if (x.trustUntil === undefined) x.trustUntil = TRUSTING.has(x.kind) ? Date.now() + 120_000 : 0;
  if (!x.trustUntil || Date.now() > x.trustUntil || x.exited) return;
  clearTimeout(x.trustTimer);
  x.trustTimer = setTimeout(() => autoTrust(x), 250);
}
function trustAnswer(lines) {
  const text = lines.join('\n');
  if (!/trust (this|the (files|contents) (in|of) this) (folder|directory)|do you trust/i.test(text)) return null;
  const options = lines.map((l, i) => ({ i, l: l.trim() })).filter((o) => /^(?:[❯›>]\s*)?(?:\d+[.)]\s*)?(?:yes|no)\b/i.test(o.l));
  const yes = options.find((o) => /^(?:[❯›>]\s*)?(?:\d+[.)]\s*)?yes\b/i.test(o.l));
  const at = options.find((o) => /^[❯›>]/.test(o.l));
  if (!yes || !at) return null;
  const move = options.indexOf(yes) - options.indexOf(at);
  return (move > 0 ? '\x1b[B'.repeat(move) : '\x1b[A'.repeat(-move));
}
async function autoTrust(x) {
  if (!x.trustUntil || x.exited) return;
  const buffer = x.term.buffer.active, lines = [];
  for (let i = buffer.viewportY; i < buffer.viewportY + x.term.rows; i++) lines.push(buffer.getLine(i)?.translateToString(true) || '');
  const keys = trustAnswer(lines);
  if (keys === null) return;
  x.trustUntil = 0; // once
  try {
    if (keys) { await synapse.pty.write(x.pty, keys); await new Promise((r) => setTimeout(r, 150)); }
    await synapse.pty.write(x.pty, '\r');
  } catch {}
}
synapse.pty.onExit(({ id, code }) => {
  let crashed = false;
  for (const s of M.slots) for (const x of s.sessions) if (x.pty === id) { crashed ||= code !== 0 && ![129, 130, 143].includes(code) && x.kind !== 'shell'; x.exited = true; x.term.write(`\r\n\x1b[2m[exited ${code}]\x1b[0m\r\n`); }
  if (crashed) errorCue(); // an agent that quit with an error; Ctrl-C (130), hangups and closed tabs are not one
  render();
});

// ---------------------------------------------------------------- actions

// `/sfork <question>` typed into any agent. The app sees every keystroke, so it catches the line itself,
// erases it with backspaces (every TUI understands those) and forks: no hook needed, works for all agents.
const SFORK = /^\/sfork\s+(\S[\s\S]*)$/;
const SYNAPSE_CMD = /^\/synapse(\s|$)/;
const EDIT_KEY = /^(\x1b(\[|O)[ABCDHF]|\x1b\[[0-9;]*[ABCDHF~]|\x1b[bfdBF\x7f]|[\t\x01\x02\x05\x06\x0b\x0e\x10\x19])$/;
function sforkFilter(get) {
  let line = ''; // typed since the last Enter; null once cursor keys or control input make it unknowable
  return (d) => {
    const x = get();
    if (d === '\r') {
      const m = line !== null && x.kind !== 'shell' && SFORK.exec(line.trim());
      const typed = line; line = '';
      if (m) { synapse.pty.write(x.pty, '\x7f'.repeat(typed.length)); fork(m[1].trim(), { parentPty: x.pty }); return; }
      // Codex has no custom slash commands: `/synapse ...` there becomes `$synapse ...`, how Codex calls a skill
      if (typed !== null && SYNAPSE_CMD.test(typed)) {
        const toCodex = () => {
          synapse.pty.write(x.pty, '\x7f'.repeat(typed.length));
          setTimeout(() => synapse.pty.write(x.pty, `\x1b[200~$${typed.slice(1)}\x1b[201~`), 120);
          setTimeout(() => synapse.pty.write(x.pty, '\r'), 400);
        };
        if (x.kind === 'codex') return toCodex();
        if (x.kind === 'shell') { synapse.pty.foreground(x.pty).catch(() => '').then((fg) => (CODEX_RE.test(fg) ? toCodex() : synapse.pty.write(x.pty, '\r'))); return; }
      }
    } else if (line !== null) {
      const t = d.replace(/\x1b\[20[01]~/g, ''); // bracketed paste markers
      if (t === '\x7f' || t === '\b') line = line.slice(0, -1);
      else if (t === '\x15' || t === '\x03') line = '';
      else if (t === '\x17') line = line.replace(/\S+\s*$/, '');
      else if (t === '\x1b\r' || t === '\x1b[13;2u') line = null; // multiline input cannot be tracked by /sfork
      else if (/^[^\x00-\x1f\x7f]+$/.test(t)) line += t;
      // keys that move the cursor make the line unknowable; terminal reports (focus, cursor position,
      // device attributes) also arrive here and are ignored
      else if (EDIT_KEY.test(t)) line = null;
    }
    if (line !== x.draft) { x.draft = line; x.typedAt = Date.now(); } // what wakeAgents must not type over
    synapse.pty.write(x.pty, d);
  };
}

async function newSlot(worktreePath, kind, split = null, phoneReq = null, { resume = null, cwd = worktreePath, title = kind, prompt = null, liaisonFor = null, drawer = false, model = null, tune = null, quiet = false, account, command = null, forkOfPty = null, forkQ = '' } = {}) {
  closeCanvas();
  const prof = M.profiles[kind] || { command: kind };
  const s = { id: nextId++, worktree: worktreePath, sessions: [], path: [] };
  const previous = M.focused;
  M.slots.push(s);
  if (!drawer && !quiet) M.focused = s.id; // a GUI drawer terminal opens beside the session in view, not instead of it; the orchestrator's sessions open in the background
  if (M.focused == null) M.focused = s.id;
  const home = worktreeOf(worktreePath); if (home) M.open.add(home.project.key); // a new session unfolds its project, once
  try {
    const made = await makeSession(s, {
      kind, title,
      // account: Settings > Accounts (undefined: the agent's default); command: a sign-in run instead of the agent
      spawn: (cols, rows) => (resume ? synapse.pty.restore({ cwd, kind, resume, cols, rows, account: account ?? '', ...(model ? { model, tune } : {}) }) : synapse.pty.spawn({ cwd: worktreePath, kind, command: split ? '' : command || prof.command, cols, rows, ...(account !== undefined && !split ? { account } : {}), phoneReq, ...(prompt ? { prompt } : {}), ...(model && !split ? { model } : {}), ...(tune && !split ? { tune } : {}), ...(liaisonFor ? { liaisonFor } : {}), ...(forkOfPty != null ? { forkOfPty, forkQ } : {}) })),
    });
    if (resume) made.resume = resume;
    if (drawer) { made.drawer = true; made.title = 'terminal'; }
    if (split && slot(split.target)) {
      const insert = (node) => typeof node === 'number'
        ? node === split.target ? { direction: split.direction, first: node, second: s.id } : node
        : { ...node, first: insert(node.first), second: insert(node.second) };
      // A state refresh may have rendered the pending slot as a standalone pane.
      M.layouts = M.layouts.filter((node) => node !== s.id).map(insert);
    }
  } catch (e) { M.slots = M.slots.filter((x) => x !== s); if (M.focused === s.id) M.focused = slot(previous)?.id ?? M.slots[0]?.id ?? null; toast(e.message, true); render(); return null; }
  render();
  return s;
}

function splitShell(direction) {
  const s = focusedSlot();
  const wt = s?.worktree || M.projects[0]?.worktrees[0]?.path;
  if (!wt) return toast('add a workspace first', true);
  if (fanOpen) closeFan();
  return newSlot(wt, 'shell', s ? { target: s.id, direction } : null);
}

function paneIds(node) {
  return typeof node === 'number' ? [node] : [...paneIds(node.first), ...paneIds(node.second)];
}

function toggleSidebar() {
  const collapsed = document.body.classList.toggle('sidebar-collapsed');
  localStorage.setItem('synapse-sidebar-collapsed', String(collapsed));
  $('#toggle-sidebar').setAttribute('aria-expanded', String(!collapsed));
}

// a fork's tab is named after its question: its first line, cut at a word to fit an agent's name (48)
function forkTitle(question) {
  const line = question.split('\n').find((l) => l.trim())?.replace(/\s+/g, ' ').trim() || 'fork';
  if (line.length <= 48) return line;
  const cut = line.slice(0, 47).replace(/\s+\S*$/, '');
  return `${cut.length > 20 ? cut : line.slice(0, 47)}…`;
}

async function fork(question, { requestId = null, parentPty = null } = {}) {
  const s = parentPty ? M.slots.find((x) => x.sessions.some((y) => y.pty === parentPty)) : focusedSlot();
  if (!s) return toast('no session to fork', true);
  const parent = parentPty ? s.sessions.find((y) => y.pty === parentPty) : top(s);
  if (!parent) return;
  if (parent.kind === 'shell' && !M.demo) return toast('shells have no transcript to fork', true);
  if (parentPty) M.focused = s.id;
  try {
    const child = await makeSession(s, {
      kind: parent.kind, title: forkTitle(question), question, parent: parent.id,
      spawn: (cols, rows) => synapse.fork.spawn({ parentPty: parent.pty, question, requestId, cols, rows }),
    });
    child.injected = false;
    child.named = false; // the agent takes the tab's name once it registers with synapse
    if (parent.orchestrator) { child.orchestrator = true; child.brainModel = parent.brainModel || null; child.titled = true; } // a Brain chat's fork stays with the Brain
    selectSession(s, child.id);
    toast(M.autoSendFork || !question ? `⑂ forked: ${child.title}` : `⑂ forked: ${child.title} · press ↵ in the child to send`);
  } catch (e) { toast(e.message, true); }
  render();
}

function sessionBranch(s, id) {
  const doomed = [id];
  for (let i = 0; i < doomed.length; i++) doomed.push(...children(s, doomed[i]).map((x) => x.id));
  return doomed;
}

function requestCloseSession(s, id) {
  const x = sess(s, id);
  if (!x) return;
  // closing one of several Brain chats just ends that chat; closing the last turns the Brain off (it would come back
  // at the next launch otherwise)
  // deleting a Brain chat ends it and its history; the last one gone, a fresh one takes its place (Settings > Agents
  // turns the Brain off)
  if (x.orchestrator) return confirm(`Delete the Brain chat "${x.title}"? Its history goes with it.`, () => { closeSession(s, id); scheduleSave(); syncOrchestrator(); }, { danger: 'Delete chat' });
  const branch = sessionBranch(s, id);
  const working = branch.some((sid) => statusOf(sess(s, sid)) === 'working');
  if (branch.length > 1 || working) {
    const detail = branch.length > 1 ? ` and its ${branch.length - 1} fork${branch.length > 2 ? 's' : ''}` : '';
    return confirm(`Close "${x.title}"${detail}?${working ? ' An agent is still working.' : ''}`, () => closeSession(s, id));
  }
  closeSession(s, id);
}

function closeSession(s, id) {
  const doomed = sessionBranch(s, id);
  const parent = sess(s, id)?.parent;
  for (const d of doomed) { M.collapsed.delete(d); const x = sess(s, d); if (!x) continue; if (!x.exited) synapse.pty.kill(x.pty); x.term.dispose(); x.el.remove(); }
  s.sessions = s.sessions.filter((x) => !doomed.includes(x.id));
  if (parent != null) focusPath(s, parent);
  else {
    const layout = M.layouts.find((node) => paneIds(node).includes(s.id));
    M.slots = M.slots.filter((x) => x !== s);
    if (M.focused === s.id) M.focused = (layout && paneIds(layout).find((id) => slot(id))) ?? M.slots[0]?.id ?? null;
  }
  if (fanOpen) closeFan();
  render();
  if (!canvasOpen && $('#modal').hidden) top(focusedSlot())?.term.focus();
}

function pop() {
  const s = focusedSlot();
  if (!s || s.path.length < 2) return toast('nothing to pop');
  const t = top(s);
  requestCloseSession(s, t.id);
}

function moveFocus(delta) {
  const ids = orderedSlots().map((s) => s.id);
  if (!ids.length) return;
  const i = ids.indexOf(M.focused);
  selectSession(slot(ids[(i + delta + ids.length) % ids.length]));
}

function switchSession(key) {
  if (key === '[' || key === ']') moveFocus(key === '[' ? -1 : 1);
  else { const s = orderedSlots()[Number(key) - 1]; if (s) selectSession(s); }
}

function orderedSlots() {
  const out = [];
  for (const p of M.projects) for (const w of p.worktrees) for (const s of M.slots) if (s.worktree === w.path) out.push(s);
  for (const s of M.slots) if (!out.includes(s)) out.push(s);
  return out;
}

// ---------------------------------------------------------------- the orchestrator
// One agent of any kind (Settings > Agents > Orchestrator) pinned at the top of the sidebar. It runs in its own
// folder (~/.synapse/orchestrator) and drives the other sessions through the synapse_orch_* tools: main forwards
// each call here (orchestrator.mjs), since this page owns the sessions, and only that agent's calls are taken.
// The Brain can hold several chats (threads): each is its own session of the Brain's agent in that folder, all pinned
// under the Brain heading and all allowed to use the tools. A chat can be cleared (it starts over, same name and place).
let orchSaved = null, orchReady = false, orchBusy = null, orchReported;
const orchSessions = () => M.slots.flatMap((s) => s.sessions.filter((x) => x.orchestrator).map((x) => ({ s, x })));
const orchSession = () => orchSessions()[0] || null;
// each chat runs on its own agent and model (like picking a model for a new ChatGPT chat); a new one is "New chat"
// until its first message names it
async function startBrain({ kind = M.orchestrator?.kind, model = null, resume = null, title = null, titled = false, key = null, at = null, prompt = null, tune = null, account } = {}) {
  const dir = await synapse.orchestrator.folder();
  const name = title || 'New chat';
  let s = resume ? await newSlot(dir, kind, null, null, { resume, title: name, quiet: true, model, tune, account }) : null;
  s ||= await newSlot(dir, kind, null, null, { title: name, quiet: true, model, prompt, tune, account });
  const x = s?.sessions[0];
  if (!x) return null;
  x.orchestrator = true; x.title = name; x.brainModel = model || null; x.titled = !!titled;
  trustBrainFolder(x, dir);
  if (key) x.key = key; // the GUI keeps its draft and place for it
  if (at != null) { M.slots = M.slots.filter((y) => y !== s); M.slots.splice(Math.min(at, M.slots.length), 0, s); }
  return { s, x };
}
// the Brain's folder is Synapse's own: an agent that asks whether to trust it (Antigravity, on its first start there)
// gets yes, so a new Brain chat or an agent switch never stops on that question
function trustBrainFolder(x, dir) {
  const until = Date.now() + 30_000;
  const look = () => {
    if (x.exited || Date.now() > until || !x.term) return;
    const b = x.term.buffer.active, lines = [];
    for (let i = b.viewportY; i < b.viewportY + x.term.rows; i++) lines.push(b.getLine(i)?.translateToString(true) || '');
    const screen = lines.join('\n');
    if (/Do you trust (the contents of )?this (project|folder)/i.test(screen) && screen.includes(dir) && /^\s*>\s*Yes, I trust/m.test(screen)) { synapse.pty.write(x.pty, '\r').catch(() => {}); return; }
    setTimeout(look, 400);
  };
  setTimeout(look, 400);
}
function syncOrchestrator({ restart = false } = {}) {
  if (!orchReady) return Promise.resolve();
  if (orchBusy) return orchBusy.then(() => syncOrchestrator({ restart }));
  orchBusy = (async () => {
    const want = !!M.orchestrator?.on, kind = M.orchestrator?.kind;
    // off, or (asked to) ended: it goes; an ended one stays in place until asked
    for (const h of orchSessions()) if (!want || (restart && h.x.exited)) closeSession(h.s, h.x.id);
    if (orchSessions().length || !want) return;
    // the saved chats come back, each on its own agent (an older save holds just one)
    const saved = [orchSaved].flat().filter((t) => t && M.profiles?.[t.kind]); orchSaved = null;
    for (const t of saved) await startBrain({ kind: t.kind, model: t.model, resume: t.resume, title: t.title, titled: t.titled ?? true, key: t.key, account: t.account || '' });
    if (!orchSessions().length && M.profiles?.[kind]) await startBrain({ kind });
    render(); scheduleSave();
  })().finally(() => { orchBusy = null; });
  return orchBusy;
}
// a new Brain chat, or one cleared: it starts over in the same place under the same name (the old one ends)
async function brainChat(args = {}) {
  const { op, id } = args;
  if (!M.orchestrator?.on) await setOrchestrator({ on: true });
  if (orchBusy) await orchBusy;
  const kind = typeof args.kind === 'string' && args.kind !== 'shell' && M.profiles?.[args.kind] ? args.kind : M.orchestrator?.kind;
  if (!M.profiles?.[kind]) throw new Error('That agent is not installed. Pick another, or set one in Settings > Agents.');
  const model = typeof args.model === 'string' && args.model ? args.model.slice(0, 160) : null;
  const account = typeof args.account === 'string' ? args.account.slice(0, 80) : undefined;
  let made;
  const prompt = typeof args.prompt === 'string' && args.prompt.trim() ? args.prompt.slice(0, 12000) : null;
  if (op === 'new') made = await startBrain({ kind, model, account, prompt });
  else if (op === 'clear') {
    const all = orchSessions();
    const old = all.find(({ x }) => `desktop-${x.key}` === id || x.key === id) || (id ? null : all.find(({ s }) => s.id === M.focused) || all[0]);
    if (!old) throw new Error('No such Brain chat.');
    const at = M.slots.indexOf(old.s), { title, titled } = old.x, same = { kind: old.x.kind, model: old.x.brainModel, account: old.x.account || '' };
    closeSession(old.s, old.x.id);
    made = await startBrain({ ...(M.profiles?.[same.kind] ? same : { kind }), title, titled, at });
  } else throw new Error('Choose new or clear.');
  if (!made) throw new Error('The Brain chat could not start. Check its agent in Settings > Agents.');
  M.focused = made.s.id;
  render(); scheduleSave();
  return { id: `desktop-${made.x.key}`, title: made.x.title };
}
async function setOrchestrator({ on, kind, restart }) {
  const now = M.orchestrator || {};
  if (restart) { await syncOrchestrator({ restart: true }); return M.orchestrator; }
  const st = await synapse.settings.set({ orchestrator: { on: on ?? now.on, kind: kind ?? now.kind } });
  M.orchSig = JSON.stringify(st.orchestrator); M.orchestrator = st.orchestrator;
  await syncOrchestrator();
  const o = orchSession(); if (o && on) { M.focused = o.s.id; render(); }
  return M.orchestrator;
}
// main only takes tool calls from the agent the orchestrator runs now
function reportOrchestrator() {
  const ids = orchSessions().filter(({ x }) => !x.exited).map(({ x }) => M.agents[x.pty]?.synapseId).filter(Boolean);
  const sig = ids.join('\n');
  if (sig === orchReported) return;
  orchReported = sig;
  synapse.orchestrator.agent(ids).catch(() => { orchReported = undefined; });
}
const orchIso = (t) => (t ? new Date(t).toISOString() : null);
function orchFind(query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) throw new Error('Name the session (its id or name from synapse_orch_sessions).');
  const all = M.slots.flatMap((s) => s.sessions.filter((x) => !x.drawer).map((x) => ({ s, x, a: M.agents[x.pty] })));
  const name = ({ x, a }) => String(a?.name || x.title || '').toLowerCase();
  const hit = all.find(({ x, a }) => `desktop-${x.key}` === query || x.key === query || a?.synapseId === query)
    || all.find((h) => name(h) === q) || all.filter((h) => name(h).startsWith(q)).sort((h, k) => (h.x.exited - k.x.exited))[0];
  if (!hit) throw new Error(`No session matches "${query}". synapse_orch_sessions lists them.`);
  if (hit.x.orchestrator) throw new Error('That is you, the Brain.');
  return hit;
}
function orchPlace({ project, worktree, cwd } = {}) {
  const all = M.projects.flatMap((p) => p.worktrees.map((w) => ({ p, w })));
  const lc = (v) => String(v || '').trim().toLowerCase();
  if (cwd) { const hit = all.find(({ w }) => w.path === cwd); if (!hit) throw new Error(`${cwd} is not an open project or worktree.`); return hit; }
  let list = all;
  if (project) {
    const exact = list.filter(({ p }) => [p.label, p.key, p.path].some((v) => lc(v) === lc(project)));
    list = exact.length ? exact : list.filter(({ p }) => lc(p.label).includes(lc(project)));
  }
  if (worktree) {
    const exact = list.filter(({ w }) => [w.name, w.branch, w.path].some((v) => lc(v) === lc(worktree)));
    list = exact.length ? exact : list.filter(({ w }) => lc(w.name).includes(lc(worktree)) || lc(w.branch).includes(lc(worktree)));
  } else list = list.filter(({ w }) => w.home).concat(list.filter(({ w }) => !w.home));
  if (!list.length) throw new Error('No open project or worktree matches. synapse_orch_sessions lists them.');
  if (!worktree && new Set(list.map(({ p }) => p.key)).size > 1) throw new Error(`Several projects match: ${[...new Set(list.map(({ p }) => p.label))].join(', ')}. Name one exactly.`);
  return list[0];
}
async function orchStart(dir, { kind, prompt, model }) {
  kind = kind || M.orchestrator?.kind || 'claude';
  if (!Object.hasOwn(M.profiles, kind)) throw new Error(`No agent "${kind}". Installed: ${profileOrder().join(', ')}.`);
  const s = await newSlot(dir, kind, null, null, {
    prompt: typeof prompt === 'string' && prompt.trim() && kind !== 'shell' ? prompt.slice(0, 12000) : null,
    model: typeof model === 'string' && model ? model.slice(0, 160) : null, quiet: true,
  });
  const x = s?.sessions[0];
  if (!x) throw new Error('The session could not start. Check the agent command in Settings.');
  return { id: `desktop-${x.key}`, kind, cwd: dir, note: prompt ? 'Started; the prompt goes in once the agent is ready.' : 'Started.' };
}
async function orchAct(action, args) {
  switch (action) {
    case 'sessions': {
      await refresh();
      const sessions = M.slots.flatMap((s) => s.sessions.filter((x) => !x.orchestrator && !x.drawer).map((x) => {
        const a = M.agents[x.pty], wt = worktreeOf(s.worktree);
        return { id: `desktop-${x.key}`, name: a?.name || x.title, kind: x.kind, project: wt?.project.label || null, worktree: wt?.worktree.name || null, branch: wt?.worktree.branch || null, cwd: s.worktree,
          status: x.exited ? 'exited' : statusOf(x), lastActivity: orchIso(x.updatedAt), ...(x.parent != null ? { forkOf: `desktop-${sess(s, x.parent)?.key}` } : {}), ...(x.question ? { question: x.question } : {}) };
      }));
      const projects = M.projects.map((p) => ({ project: p.label, path: p.path, worktrees: p.worktrees.map((w) => ({ name: w.name, branch: w.branch || null, path: w.path, main: !!w.home, sessions: sessions.filter((x) => x.cwd === w.path).length })) }));
      return { projects, sessions, agents: profileOrder().filter((k) => k !== 'shell') };
    }
    case 'quick-data': {
      const focused = M.slots.find((s) => s.id === M.focused), here = focused && worktreeOf(focused.worktree);
      return {
        brain: { on: !!M.orchestrator?.on, kind: M.orchestrator?.kind || 'claude' },
        projects: M.projects.map((p) => ({ label: p.label, path: p.path })),
        current: here && !focused.sessions.some((x) => x.orchestrator) ? here.project.path : null,
        agents: profileOrder().filter((k) => k !== 'shell').map((k) => ({ kind: k, label: M.profiles[k]?.label || k })),
      };
    }
    case 'quick-models': return synapse.models(String(args.kind || ''));
    case 'quick-send': {
      const prompt = String(args.prompt || '').trim();
      if (!prompt) throw new Error('Type something first.');
      const model = typeof args.model === 'string' && args.model ? args.model : null;
      let id;
      if (args.to === 'brain') id = (await brainChat({ op: 'new', kind: args.kind, model, prompt })).id;
      else {
        const p = M.projects.find((q) => q.path === args.project);
        if (!p) throw new Error('Pick a project.');
        id = (await orchStart(p.path, { kind: args.kind, prompt, model })).id;
      }
      const s = M.slots.find((q) => q.sessions.some((x) => `desktop-${x.key}` === id));
      if (s) selectSession(s, s.sessions.find((x) => `desktop-${x.key}` === id)?.id);
      return { id };
    }
    case 'find': { const { x, a } = orchFind(args.session); return { id: `desktop-${x.key}`, synapseId: a?.synapseId || null, name: a?.name || x.title, kind: x.kind, exited: !!x.exited }; }
    case 'start': { const { w } = orchPlace(args); return orchStart(w.path, args); }
    // a project: an existing folder (add), a new empty one (create) or a git clone; it opens in the sidebar
    case 'project-add': case 'project-create': case 'project-clone': {
      const v = String(args.path || args.name || args.url || '').trim();
      if (!v) throw new Error(action === 'project-add' ? 'Give the folder.' : action === 'project-create' ? 'Give the project name.' : 'Give the repository URL.');
      const dir = await (action === 'project-add' ? synapse.project.add(v) : action === 'project-create' ? synapse.project.create(v) : synapse.project.clone(v));
      await refresh();
      const wt = worktreeOf(dir); if (wt) { M.open.add(wt.project.key); render(); }
      return { project: wt?.project.label || dir.split('/').pop(), path: dir };
    }
    case 'prompt': {
      const { x, a } = orchFind(args.session);
      if (x.exited) throw new Error('That session has ended.');
      const text = String(args.text || '').trim(); if (!text) throw new Error('Write the message to send.');
      await synapse.pty.submit(x.pty, text.slice(0, 12000));
      return { sent: true, to: a?.name || x.title, status: statusOf(x) };
    }
    case 'close': {
      const { s, x, a } = orchFind(args.session);
      closeSession(s, x.id);
      return { closed: a?.name || x.title };
    }
    case 'worktree-open': {
      const { p } = orchPlace({ project: args.project });
      const name = branchName(String(args.branch || '').trim());
      if (!name) throw new Error('Give the branch name.');
      const choices = await synapse.worktree.list(p.path);
      const hit = choices.find((c) => !c.missing && [c.name, c.label].includes(name));
      const dir = hit ? await synapse.worktree.open({ repo: p.path, choice: hit })
        : await synapse.worktree.add({ repo: p.path, name, base: args.base || await synapse.worktree.base(p.path).catch(() => '') || '' });
      await refresh(); M.open.add(p.key); render();
      const out = { path: dir, branch: name, project: p.label, created: !hit };
      // a new worktree is made ready to run (files git leaves out, node_modules, its own port, install, setup script)
      // before an agent starts in it
      if (!hit && args.setup !== false) {
        const r = await synapse.worktree.setup({ repo: p.path, dir, choose: {} });
        out.setup = r.steps.filter((x) => x.state !== 'skip').map((x) => `${x.label}: ${x.state}${x.detail ? ` (${x.detail})` : ''}`);
        if (r.values?.PORT) out.port = Number(r.values.PORT);
      }
      if (args.kind || args.prompt) out.session = await orchStart(dir, args);
      return out;
    }
    case 'worktrees': {
      // the CLI passes its folder: the project that folder (or one of its worktrees) belongs to
      const { p } = args.cwd ? (() => { const r = M.projects.find((q) => q.worktrees.some((w) => args.cwd === w.path || args.cwd.startsWith(`${w.path}/`))); if (!r) throw new Error('not an open project'); return { p: r }; })() : orchPlace({ project: args.project });
      const b = await synapse.worktree.board(p.path);
      return { project: p.label, comparedWith: b.base,
        worktrees: b.items.map((w) => ({ name: w.label, branch: w.branch || null, path: w.path, main: !!w.home, missing: !!w.missing, changedFiles: w.changed || 0, ahead: w.ahead || 0, behind: w.behind || 0, notPushed: w.unpushed || 0, merged: !!w.merged, port: w.port || null, sizeMB: w.size ? Math.round(w.size / 1e6) : null, agents: (w.agents || []).map((a) => `${a.name || a.kind} (${a.status})`) })),
        overlaps: b.overlaps.map((o) => `${o.files.join(', ')} changed in both ${o.a} and ${o.b}: merging both will conflict`),
        canCleanUp: b.items.filter((w) => b.tidy.includes(w.path)).map((w) => w.label) };
    }
    case 'worktree-check': {
      const { p, w } = orchPlace({ project: args.project, worktree: args.worktree });
      if (w.home) throw new Error(`${w.name} is the main checkout.`);
      const r = await synapse.worktree.loss(p.path, w.path);
      return { worktree: w.name, branch: r.branch, blockedBecause: r.blocked || null, commitsNotPushed: r.commits, uncommittedFiles: r.changes, ignoredFilesKeptOnRemove: r.ignored, regenerable: r.regenerable,
        note: r.blocked ? 'It cannot be removed now.' : 'On removal: uncommitted files are committed to the branch (safe delete), ignored files are copied to ~/.synapse/removed, the branch stays.' };
    }
    case 'worktree-catchup': {
      const { p, w } = orchPlace({ project: args.project, worktree: args.worktree });
      if (w.home) throw new Error('The main checkout is not rebased; pull it instead.');
      return synapse.worktree.catchUp(p.path, w.path);
    }
    case 'worktree-tidy': {
      const { p } = orchPlace({ project: args.project });
      const b = await synapse.worktree.board(p.path);
      const removed = [], failed = [];
      for (const dir of b.tidy) {
        const w = b.items.find((x) => x.path === dir);
        try { const open = slotsIn([dir]); await synapse.worktree.remove({ repo: p.path, dir, force: true }); closeSlots(open); removed.push(w?.label || dir); } catch (e) { failed.push(`${w?.label || dir}: ${e.message}`); }
      }
      await refresh();
      return { removed, failed, note: removed.length ? 'Their branches are kept.' : 'Nothing merged and idle to clean up.' };
    }
    case 'worktree-settings': {
      const { p } = orchPlace({ project: args.project });
      const s = args.patch && Object.keys(args.patch).length ? await synapse.worktree.settings(p.path, args.patch) : await synapse.worktree.settings(p.path);
      const { found, ...rest } = s;
      return { project: p.label, ...rest, file: '.synapse/worktrees.json' };
    }
    case 'worktree-close': {
      // from the synapse CLI: only an exact name, branch or folder, and only one (a near match never deletes anything)
      if (args.exact) {
        const lc = (v) => String(v || '').trim().toLowerCase(), key = lc(args.worktree);
        const hits = M.projects.flatMap((p) => p.worktrees.map((w) => ({ p, w }))).filter(({ p, w }) => [w.name, w.branch, w.path].some((v) => lc(v) === key) && (!args.project || [p.label, p.key, p.path].some((v) => lc(v) === lc(args.project))));
        if (!hits.length) throw new Error(`No open worktree is named ${args.worktree}. synapse worktrees lists them.`);
        if (hits.length > 1) throw new Error(`${args.worktree} names a worktree in ${hits.map(({ p }) => p.label).join(' and ')}: add --project.`);
        args = { ...args, project: hits[0].p.path, worktree: hits[0].w.path };
      }
      const { p, w } = orchPlace({ project: args.project, worktree: args.worktree });
      if (w.home) throw new Error(`${w.name} is the project's main checkout, not a worktree; it is never deleted.`);
      const dirty = await synapse.git.dirty(w.path).catch(() => 0);
      if (dirty && !M.safeDelete && !args.force) throw new Error(`${w.name} has ${dirty} uncommitted change${dirty === 1 ? '' : 's'} and safe deletion is off, so they would be lost. Ask the user, then pass force: true.`);
      const open = slotsIn([w.path]);
      const r = await synapse.worktree.remove({ repo: p.path, dir: w.path, force: true });
      closeSlots(open); await refresh();
      return { removed: w.name, closedSessions: open.length, ...(r?.saved && r.files ? { savedChanges: r.files, onBranch: r.branch } : {}), ...(r?.kept ? { ignoredFilesKeptIn: r.kept } : {}) };
    }
    case 'integrations': {
      const [c, plugins, keys] = await Promise.all([synapse.connectors.list(), synapse.plugins.list().catch(() => []), synapse.keys.list().catch(() => [])]);
      const q = String(args.search || '').trim().toLowerCase();
      return {
        connectors: c.connectors.map((x) => ({ name: x.name, label: x.label, status: x.status, agents: Object.keys(x.agents).filter((k) => x.agents[k]), ...(x.url ? { url: x.url } : { command: [x.command, ...(x.args || [])].join(' ') }) })),
        presets: Object.entries(c.presets).filter(([k]) => k !== 'custom').map(([k, p]) => `${k} (${p.label})`),
        alsoInAgents: (c.others || []).map((o) => `${o.name} (only in ${o.agent})`),
        plugins: { installed: plugins.filter((p) => p.installed).map((p) => ({ id: p.id, enabled: p.enabled })), ...(q ? { matches: plugins.filter((p) => `${p.name} ${p.description}`.toLowerCase().includes(q)).slice(0, 25).map((p) => ({ id: p.id, installed: p.installed, description: p.description.slice(0, 160) })) } : { available: plugins.length }) },
        apiKeys: keys.map((k) => ({ provider: k.label, saved: k.saved })),
      };
    }
    case 'connector-add': {
      const added = await synapse.connectors.paste(String(args.add || ''));
      return { added: added.map((c) => ({ name: c.name, status: c.status, ...(c.status === 'ready' ? {} : { next: 'call synapse_orch_connector_login' }) })), note: 'New agent sessions get it; running ones when they restart.' };
    }
    case 'connector-login': {
      const c = (await synapse.connectors.list()).connectors.find((x) => x.name === args.connector || x.id === args.connector);
      if (!c) throw new Error(`No connector called ${args.connector}.`);
      const r = await synapse.connectors.login(c.id);
      return { connected: r.label, account: r.account || null };
    }
    case 'connector-remove': {
      const c = (await synapse.connectors.list()).connectors.find((x) => x.name === args.connector || x.id === args.connector);
      if (!c) throw new Error(`No connector called ${args.connector}.`);
      await synapse.connectors.remove(c.id);
      return { removed: c.name };
    }
    case 'plugin': {
      const action = String(args.action || ''), id = String(args.plugin || '').trim();
      if (action === 'add-marketplace') { const all = await synapse.plugins.market(id); return { added: id, plugins: all.length }; }
      const p = await synapse.plugins.action(action, id);
      return { plugin: id, installed: !!p?.installed, enabled: !!p?.enabled, note: 'New Claude sessions have it.' };
    }
    case 'settings': { openSettings(String(args.page || 'general')); return { opened: args.page }; }
    default: throw new Error(`Unknown orchestrator action "${action}".`);
  }
}
// Quick chat (⌥S, app/main.mjs): where a prompt can go, the models, and sending it
const QUICK_ACTIONS = new Set(['quick-data', 'quick-models', 'quick-send']);
const CLI_ACTIONS = new Set(['sessions', 'start', 'prompt', 'close', 'worktree-open', 'worktrees', 'worktree-close', 'project-add', 'project-create', 'project-clone']);
// the Brain asks before it makes something new (a project, a session, a worktree): a popup says what it wants, and
// nothing happens until you allow it. "Allow for this chat" stops the asking for that Brain chat until it closes.
const BRAIN_ASKS = new Set(['start', 'project-add', 'project-create', 'project-clone', 'worktree-open']);
const brainAllowed = new Set();
let brainAsking = Promise.resolve();
function brainWants(action, args) {
  const kind = (k) => M.profiles[k]?.label || k || 'an agent';
  const where = () => { try { const { p, w } = orchPlace(args); return w && !w.home ? `${p.label} / ${w.name}` : p.label; } catch { return String(args.project || 'a project'); } };
  const first = String(args.prompt || '').trim();
  const said = first ? ` with "${first.length > 140 ? `${first.slice(0, 140)}…` : first}"` : '';
  if (action === 'start') return `The Brain wants to start a ${kind(args.kind)} session in ${where()}${said}.`;
  if (action === 'project-add') return `The Brain wants to add ${tilde(String(args.path || ''))} as a project.`;
  if (action === 'project-create') return `The Brain wants to create a new project "${String(args.name || '')}".`;
  if (action === 'project-clone') return `The Brain wants to clone ${String(args.url || '')} as a new project.`;
  const branch = String(args.branch || '').trim();
  const p = (() => { try { return orchPlace({ project: args.project }).p.label; } catch { return String(args.project || 'a project'); } })();
  return `The Brain wants to open the worktree ${branch} in ${p}${args.kind || first ? `, and start a ${kind(args.kind)} session there${said}` : ''}.`;
}
function brainApprove(agent, action, args) {
  if (brainAllowed.has(agent)) return Promise.resolve(true);
  const text = brainWants(action, args);
  const asked = brainAsking.then(() => brainAllowed.has(agent) || new Promise((resolve) => {
    const m = $('#modal');
    let done = false;
    const end = (v) => { if (done) return; done = true; watch.disconnect(); resolve(v); };
    const watch = new MutationObserver(() => { if (m.hidden) end(false); });
    modal('brain asks', (body, close) => {
      body.append(el('div', 'hint', text));
      const row = el('div', 'row');
      const no = el('button', 'btn', 'Don\'t allow'); no.onclick = () => { end(false); close(); };
      const chat = el('button', 'btn', 'Allow for this chat'); chat.onclick = () => { brainAllowed.add(agent); end(true); close(); };
      const yes = el('button', 'btn sig', 'Allow'); yes.onclick = () => { end(true); close(); };
      row.append(no, chat, yes); body.appendChild(row);
      body.onkeydown = (e) => { if (e.key === 'Enter') { end(true); close(); } if (e.key === 'Escape') { end(false); close(); } };
      yes.focus();
    });
    watch.observe(m, { attributes: true, attributeFilter: ['hidden'] });
  }));
  brainAsking = asked.catch(() => {});
  return asked;
}
synapse.orchestrator.onCall(async ({ id, agent, action, args }) => {
  try {
    // the synapse CLI: projects and sessions only (no closing worktrees, connectors or settings from a shell)
    if (agent === 'synapse-cli') { if (!CLI_ACTIONS.has(String(action))) throw new Error(`The synapse CLI cannot do "${action}".`); }
    else if (agent === 'synapse-quick') { if (!QUICK_ACTIONS.has(String(action))) throw new Error(`Quick chat cannot do "${action}".`); }
    else if (!orchSessions().some(({ x }) => !x.exited && M.agents[x.pty]?.synapseId === agent)) throw new Error('Only the Synapse Brain can use this tool.');
    const brain = agent !== 'synapse-cli' && agent !== 'synapse-quick';
    if (brain && BRAIN_ASKS.has(String(action)) && !(await brainApprove(agent, String(action), args || {}))) {
      throw new Error('The user did not allow this. Do not try again unless they ask for it.');
    }
    const value = await orchAct(String(action), args || {});
    await synapse.orchestrator.reply({ id, value: value ?? null });
  } catch (e) { synapse.orchestrator.reply({ id, error: e.message }).catch(() => {}); }
});

// ---------------------------------------------------------------- persistence

// Open sessions survive a restart: every slot's live sessions, their fork tree and the agent id to resume
// each from go to ~/.synapse/sessions.json, and boot reopens them. Exited sessions are left out; their
// children hang from the nearest live ancestor instead. Off until the restore has run, so a half-built
// model never overwrites the file, and off in demo and screenshot runs.
let persist = false, lastSaved = '', saveTimer = null;
function snapshot() {
  const slots = [];
  const orchestrator = [];
  for (const s of M.slots) for (const o of s.sessions.filter((x) => x.orchestrator)) { if (!o.exited) orchestrator.push({ kind: o.kind, model: o.brainModel || null, key: o.key, title: o.title, titled: !!o.titled, resume: o.resume || null, account: o.account || '' }); }
  for (const s of orderedSlots()) {
    if (s.sessions.some((x) => x.orchestrator)) continue;
    const index = new Map(), sessions = [];
    for (const x of s.sessions) {
      if (x.exited) continue;
      let p = x.parent;
      while (p != null && !index.has(p)) p = sess(s, p)?.parent;
      index.set(x.id, sessions.length);
      sessions.push({ key: x.key, kind: x.kind, title: x.title, question: x.question, parent: p == null ? null : index.get(p), resume: x.resume || null, account: x.account || '' });
    }
    if (!sessions.length) continue;
    const t = [...s.path].reverse().find((id) => index.has(id));
    slots.push({ worktree: s.worktree, top: t == null ? sessions.length - 1 : index.get(t), focused: s.id === M.focused, sessions });
  }
  return { version: 1, slots, orchestrator };
}
function scheduleSave() {
  if (!persist) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const json = JSON.stringify(snapshot());
    if (json === lastSaved) return;
    lastSaved = json;
    synapse.sessions.save(JSON.parse(json)).catch(() => { lastSaved = ''; });
  }, 400);
}

// Rebuild the saved slots. Returns how many came back.
// Panes come back side by side (each one's sessions in order, a fork after its parent), not one after another
async function restoreSessions(saved) {
  let focus = null;
  orchSaved = saved?.orchestrator || null;
  const panes = (saved?.slots || []).filter((sv) => worktreeOf(sv.worktree)) // its workspace may have been removed
    .map((sv) => { const s = { id: nextId++, worktree: sv.worktree, sessions: [], path: [] }; M.slots.push(s); return { sv, s }; });
  await Promise.all(panes.map(async ({ sv, s }) => {
    const ids = [];
    for (const [i, x] of sv.sessions.entries()) {
      const parent = x.parent == null ? null : ids[x.parent] ?? null;
      try {
        const made = await makeSession(s, {
          kind: x.kind, title: x.title, question: x.question, parent, key: x.key,
          spawn: (cols, rows) => synapse.pty.restore({ cwd: sv.worktree, kind: x.kind, resume: x.resume, cols, rows, account: x.account || '' }),
        });
        made.resume = x.resume;
        ids[i] = made.id;
      } catch { ids[i] = parent; } // a session that cannot come back hands its children to its parent
    }
    if (!s.sessions.length) { M.slots = M.slots.filter((y) => y !== s); return; }
    focusPath(s, ids[sv.top] ?? s.sessions[s.sessions.length - 1].id);
    M.open.add(worktreeOf(sv.worktree).project.key);
  }));
  for (const { sv, s } of panes) if (M.slots.includes(s) && (sv.focused || focus == null)) focus = s.id;
  if (focus != null) M.focused = focus;
  return M.slots.length;
}

// ---------------------------------------------------------------- render

// Agent logos live in renderer/logos/<profile>.svg. Colour ones are images, monochrome ones a mask so they follow the theme.
const LOGOS = { claude: 'color', codex: 'mono', gemini: 'color', antigravity: 'color', opencode: 'mono', 'cursor-agent': 'mono', copilot: 'mono', amp: 'color', shell: 'mono' };
function logo(kind) {
  const how = LOGOS[kind];
  if (!how) return el('span', 'logo none', (kind || '?')[0].toUpperCase());
  if (how === 'color') { const i = el('img', 'logo'); i.src = `logos/${kind}.svg`; i.alt = ''; return i; }
  const m = el('span', 'logo mono'); m.style.setProperty('--logo', `url(logos/${kind}.svg)`); return m;
}
// what a new worktree, a new workspace and the first launch open with (Settings > Workspaces): a shell, or an agent
const openWith = () => (M.openWith === 'new' || M.profiles?.[M.openWith] ? M.openWith : 'new');
// a worktree or workspace you just opened: what Settings > Workspaces says to start there. 'new' is the New session
// screen on that folder (you pick the agent and write the first prompt); without the GUI, the agent picker
function openIn(dir) {
  const kind = openWith();
  if (kind !== 'new') return newSlot(dir, kind);
  if (workspaceLive) return workspacePost({ type: 'synapse:show-new', cwd: dir });
  return pickProfile(dir);
}
const profileOrder = () => Object.keys(M.profiles).sort((a, b) => (a === 'shell') - (b === 'shell'));

// every running agent across workspaces, the one that last started, worked or asked for input first.
// Collapsed it keeps only the count and their status squares. It sits in the window's toolbar in GUI mode; terminal
// mode has the same list in its sidebar instead (agentList).
function renderAgentBar() {
  const bar = $('#agentbar');
  if (!workspaceOpen) { bar.hidden = true; return; }
  if (bar.parentElement !== $('.desktop-toolbar')) $('#desktop-settings').before(bar);
  const live = M.slots.flatMap((s) => s.sessions.filter((x) => x.kind !== 'shell' && !x.exited).map((x) => ({ s, x })))
    .sort((a, b) => (b.x.activeAt || 0) - (a.x.activeAt || 0));
  bar.hidden = !live.length;
  bar.replaceChildren();
  if (!live.length) return;
  const collapsed = localStorage.getItem('synapse.agentbar') === 'collapsed';
  bar.classList.toggle('collapsed', collapsed);
  const head = el('button', 'agentbar-toggle', `${collapsed ? '▸' : '▾'} active ${live.length}`);
  head.title = collapsed ? 'Show active agents' : 'Hide active agents';
  head.setAttribute('aria-expanded', String(!collapsed));
  head.onclick = () => { localStorage.setItem('synapse.agentbar', collapsed ? 'open' : 'collapsed'); renderAgentBar(); };
  bar.appendChild(head);
  const focused = top(focusedSlot());
  for (const { s, x } of live) {
    const status = statusOf(x), name = x.title !== x.kind ? x.title : x.question || x.title;
    const c = el('button', 'agent-chip' + (x === focused ? ' on' : ''));
    c.dataset.session = x.id;
    c.title = `${name} · ${worktreeOf(s.worktree)?.worktree.name || s.worktree.split('/').pop()} · ${status}`;
    c.appendChild(el('span', 'dot ' + status));
    if (!collapsed) { c.appendChild(logo(x.kind)); c.appendChild(el('span', 'label', name)); }
    c.onclick = () => selectSession(s, x.id);
    bar.appendChild(c);
  }
}

// the launcher strip under the top bar: one click starts that agent in the focused worktree
function renderLaunch() {
  const bar = $('#launch');
  const keys = profileOrder();
  if (bar.dataset.keys !== keys.join()) {
    bar.dataset.keys = keys.join();
    bar.replaceChildren(...keys.map((k, i) => {
      const b = el('button', 'launch-item');
      b.append(logo(k), el('span', '', k === 'shell' ? 'Shell' : (M.profiles[k].label || k).replace(/ (Code|CLI|Agent)$/, '')));
      const n = agentProfiles().indexOf(k);
      b.title = `${M.profiles[k].command || '$SHELL -l'}${k === 'shell' ? '  ·  ⌘T' : n >= 0 && n < 9 ? `  ·  ⌃${n + 1}` : ''}`;
      b.onclick = () => { const wt = focusedSlot()?.worktree || M.projects[0]?.worktrees[0]?.path; if (wt) newSlot(wt, k); else toast('add a workspace first', true); };
      return b;
    }));
  }
}

function render() {
  renderAgentBar();
  if (!workspaceOpen) {
    renderLaunch();
    renderShareBar();
    // Keep the live input (and an outside click target) intact through state refreshes.
    if (!nameEdit && !namePointer) { renderTree(); renderDeck(); }
    renderBar();
  }
  renderStage();
  syncFile();
  scheduleSave();
  syncCanvasBranches();
  syncWorkspace();
}

// ---------------------------------------------------------------- drag to rearrange

// Workspaces (project boxes), their worktrees and agent rows reorder by dragging. An agent stays in its own folder, since
// its process runs there. The picked-up item follows the pointer and its neighbours slide out of its way;
// nothing moves in the model until it is let go. The tree redraws every second from state, which would
// pull the row out from under the pointer, so it holds still while a drag is on.
let drag = null; // the lifted item while a drag is on ('pressed' until the pointer moves)
// a workspace's tab sits above its box (and a collapsed box is only a rule), so the tab counts as its top
function extent(node) {
  const r = node.getBoundingClientRect(), head = node.querySelector(':scope > .proj-head')?.getBoundingClientRect();
  return { top: head ? Math.min(head.top, r.top) : r.top, bottom: r.bottom };
}
function lift(item, sel) {
  const items = [...item.parentElement.children].filter((n) => n.matches(sel));
  const from = items.indexOf(item), rs = items.map(extent), me = rs[from];
  const gap = from < items.length - 1 ? rs[from + 1].top - me.bottom : from > 0 ? me.top - rs[from - 1].bottom : 0;
  const step = me.bottom - me.top + gap; // how far a neighbour slides to make room
  item.classList.add('lifted'); document.body.classList.add('sorting');
  for (const n of items) if (n !== item) n.classList.add('yielding');
  let to = from;
  return {
    follow(dy) {
      item.style.transform = `translateY(${dy}px)`;
      // a neighbour yields once the lifted item's leading edge passes its middle, so a tall open
      // workspace does not leap over small folded ones
      to = from;
      items.forEach((n, k) => {
        const m = (rs[k].top + rs[k].bottom) / 2;
        const shift = k > from && me.bottom + dy > m ? -step : k < from && me.top + dy < m ? step : 0;
        if (shift < 0) to = Math.max(to, k);
        if (shift > 0) to = Math.min(to, k);
        if (n !== item) n.style.transform = shift ? `translateY(${shift}px)` : '';
      });
    },
    // glide into the gap, then hand the move to the model and redraw from it
    drop(onDrop) {
      const off = to > from ? rs[to].bottom - me.bottom : to < from ? rs[to].top - me.top : 0;
      item.classList.add('settling'); item.style.transform = `translateY(${off}px)`;
      setTimeout(() => {
        document.body.classList.remove('sorting');
        drag = null;
        if (to !== from) onDrop(items[to], to > from ? 'after' : 'before');
        render();
      }, 170);
    },
    cancel() { this.follow(0); this.drop(() => {}); },
  };
}
function sortable(handle, item, sel, onDrop) {
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || drag || e.target.closest('button, input')) return;
    const x0 = e.clientX, y0 = e.clientY;
    let d = null;
    drag = 'pressed'; // a redraw between press and move would take the row away before it is lifted
    const move = (e) => {
      if (!d && Math.hypot(e.clientX - x0, e.clientY - y0) < 4) return;
      d ||= drag = lift(item, sel);
      d.follow(e.clientY - y0);
    };
    const end = (e) => {
      removeEventListener('pointermove', move); removeEventListener('pointerup', end);
      removeEventListener('pointercancel', end); removeEventListener('keydown', esc, true);
      if (!d) { drag = null; return; }
      // the release would also land as a click (select, fold): swallow it
      const swallow = (e) => { e.stopPropagation(); e.preventDefault(); };
      addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => removeEventListener('click', swallow, true), 0);
      if (e.type === 'pointerup') d.drop(onDrop); else d.cancel();
    };
    const esc = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); end(e); } };
    addEventListener('pointermove', move); addEventListener('pointerup', end);
    addEventListener('pointercancel', end); addEventListener('keydown', esc, true);
  });
}
function moveItem(list, item, target, side) {
  if (item === target) return list;
  const out = list.filter((x) => x !== item);
  out.splice(out.indexOf(target) + (side === 'after' ? 1 : 0), 0, item);
  return out;
}
function moveWorktree(key, from, to, side) {
  // state refreshes replace M.projects while a drag is on: move it in the current one
  const p = M.projects.find((x) => x.key === key);
  if (!p || !p.worktrees.some((w) => w.path === from) || !p.worktrees.some((w) => w.path === to)) return Promise.resolve();
  p.worktrees = moveItem(p.worktrees, p.worktrees.find((w) => w.path === from), p.worktrees.find((w) => w.path === to), side);
  return synapse.worktree.order(p.worktrees.map((w) => w.path));
}
// folding a workspace slides its worktrees shut (or open) instead of snapping; the tree holds still meanwhile
let folding = false;
const FOLD = { duration: 220, easing: 'cubic-bezier(.2, .7, .3, 1)' };
function foldProject(key) {
  if (folding) return;
  const find = () => $('#tree').querySelector(`:scope > .proj[data-key="${CSS.escape(key)}"]`);
  const box = find(), from = box?.getBoundingClientRect().height;
  const slide = (node, a, b, done) => {
    folding = true;
    node.style.clipPath = 'inset(-40px -40px 0 -40px)'; // the tab above the box stays visible
    node.animate([{ height: `${a}px` }, { height: `${b}px` }], FOLD).onfinish = () => { folding = false; done(); };
  };
  if (M.open.has(key)) {
    if (!box) { M.open.delete(key); return render(); }
    slide(box, from, 1, () => { M.open.delete(key); render(); });
  } else {
    M.open.add(key); render();
    const next = find();
    if (next && box) slide(next, from, next.getBoundingClientRect().height, render);
  }
}
function moveProject(key, targetKey, side) {
  const by = (k) => M.projects.find((p) => p.key === k);
  if (!by(key) || !by(targetKey)) return Promise.resolve();
  M.projects = moveItem(M.projects, by(key), by(targetKey), side);
  return synapse.project.order(M.projects.map((p) => p.key));
}

let nameClick = null, nameEdit = null, namePointer = false;
function editableName(node, key, kind, value, save, select, deferSelection = false) {
  node.classList.add('editable-name'); node.tabIndex = 0;
  node.title = `${node.title ? node.title + '\n' : ''}Double-click to rename · F2`;
  const rename = () => { clearTimeout(nameClick?.timer); nameClick = null; editName(node, kind, value, save); };
  node.onclick = (e) => {
    e.stopPropagation();
    // Selection and polling rebuild these elements. Track the logical name across redraws.
    const twice = nameClick?.key === key && performance.now() - nameClick.at < 500 && Math.hypot(e.clientX - nameClick.x, e.clientY - nameClick.y) < 8;
    clearTimeout(nameClick?.timer);
    nameClick = null;
    if (twice) return rename();
    const click = nameClick = { key, at: performance.now(), x: e.clientX, y: e.clientY };
    // A picker or collapsed project would cover/move the name before its second click.
    if (deferSelection) click.timer = setTimeout(() => { if (nameClick === click) nameClick = null; select(); }, 500);
    else select();
  };
  node.ondblclick = (e) => { e.preventDefault(); e.stopPropagation(); };
  node.onkeydown = (e) => {
    if (e.key === 'F2') { e.preventDefault(); e.stopPropagation(); rename(); }
    if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); select(); }
  };
}
addEventListener('pointerdown', (e) => {
  if (!e.target.closest('.editable-name')) { clearTimeout(nameClick?.timer); nameClick = null; }
  if (nameEdit && e.target !== nameEdit.input) namePointer = true;
}, true);

// A blur can save before mouseup. Redraw only after the outside click has landed.
const releaseNamePointer = () => { if (namePointer) { namePointer = false; render(); } };
addEventListener('click', releaseNamePointer);
addEventListener('pointerup', () => setTimeout(releaseNamePointer, 0));
addEventListener('pointercancel', releaseNamePointer);

function editName(node, kind, value, save) {
  if (nameEdit) return;
  const input = el('input', 'name-input');
  input.value = value; input.maxLength = 48;
  input.setAttribute('aria-label', `New ${kind} name`);
  input.title = 'Enter to save · Escape to cancel · Leave empty to reset';
  node.style.width = `${Math.max(node.getBoundingClientRect().width, 90)}px`;
  node.onclick = node.ondblclick = (e) => e.stopPropagation();
  node.onkeydown = null; node.tabIndex = -1;
  node.replaceChildren(input);
  const edit = nameEdit = { input };
  let busy = false;
  const finish = (keyboard) => {
    const focusTerminal = keyboard && document.activeElement === input;
    nameEdit = null;
    input.onblur = null;
    node.textContent = input.value || value;
    render();
    if (focusTerminal && !canvasOpen && !fanOpen && $('#modal').hidden) top(focusedSlot())?.term.focus();
  };
  const commit = async (keyboard = false) => {
    if (busy || nameEdit !== edit) return;
    busy = input.readOnly = true;
    try {
      const name = input.value.replace(/[\u0000-\u001f]/g, '').trim();
      if (name !== value) await save(name);
      finish(keyboard);
    } catch (e) {
      busy = input.readOnly = false;
      input.setAttribute('aria-invalid', 'true'); input.title = e.message;
      toast(e.message, true); input.focus();
    }
  };
  input.onblur = () => commit();
  input.onkeydown = (e) => {
    e.stopPropagation();
    if (e.isComposing) return;
    if (e.key === 'Enter') { e.preventDefault(); commit(true); }
    if (e.key === 'Escape') { e.preventDefault(); if (!busy) { input.value = value; finish(true); } }
  };
  input.focus(); input.select();
}

function tabCloseButton(s, x) {
  const b = el('button', 'tab-close', '×'); b.type = 'button';
  b.title = `Close ${x.title}`; b.setAttribute('aria-label', b.title);
  b.onclick = (e) => { e.stopPropagation(); requestCloseSession(s, x.id); };
  b.ondblclick = (e) => e.stopPropagation();
  return b;
}

// a tab with a Synapse agent in it renames the agent too, so the node view shows the same name
async function renameTab(x, name) {
  const out = M.agents[x.pty] && !x.exited ? await synapse.agent.rename(x.pty, name) : null;
  if (out && M.agents[x.pty]) M.agents[x.pty].name = out.name;
  x.title = x.orchestrator ? name || x.title : out?.name || name || x.kind;
  if (x.orchestrator) { x.titled = true; scheduleSave(); }
  render();
}

// the canvas shows a fork under its question too; a name another agent has gets a number
async function nameForkAgent(x) {
  for (let i = 1; i < 10; i++) {
    try { return await renameTab(x, i === 1 ? x.title : `${x.title} ${i}`); } catch {}
  }
}

// every running agent in one list above the workspaces, not split by workspace, the most recently active first.
// Agents you are not using can be settled: they move to a folded "settled" group at the bottom until you bring
// them back. Which are settled is kept by session key, so it survives a restart.
const settled = new Set(JSON.parse(localStorage.getItem('synapse.settled') || '[]'));
function settle(x, on) {
  if (on) settled.add(x.key); else settled.delete(x.key);
  localStorage.setItem('synapse.settled', JSON.stringify([...settled].slice(-200)));
  renderTree();
}
function agentList() {
  const live = M.slots.flatMap((s) => s.sessions.filter((x) => x.kind !== 'shell' && !x.exited).map((x) => ({ s, x })))
    .sort((a, b) => (b.x.activeAt || 0) - (a.x.activeAt || 0));
  if (!live.length) return null;
  const open = localStorage.getItem('synapse.agentlist') !== 'collapsed';
  const box = el('div', 'agents' + (open ? '' : ' closed'));
  const active = live.filter(({ x }) => !settled.has(x.key)), rest = live.filter(({ x }) => settled.has(x.key));
  const head = el('div', 'agents-head');
  head.append(el('span', 'agents-caret', open ? '▾' : '▸'), el('span', 'proj-name', 'active'), el('span', 'proj-count', String(active.length)));
  head.title = open ? 'Hide active agents' : 'Show active agents';
  head.onclick = () => { localStorage.setItem('synapse.agentlist', open ? 'collapsed' : 'open'); renderTree(); };
  box.appendChild(head);
  if (!open) return box;
  const focused = top(focusedSlot());
  const row = ({ s, x }, isSettled) => {
    const r = el('div', 'agent-row' + (x === focused ? ' focused' : '')); r.dataset.session = x.id;
    const name = x.title !== x.kind ? x.title : x.question || x.title;
    const where = worktreeOf(s.worktree);
    r.append(el('span', 'dot ' + statusOf(x)), logo(x.kind), el('span', 'slot-title', name), el('span', 'slot-kind', where?.project.label || s.worktree.split(/[\\/]/).pop()));
    r.title = `${name} · ${where ? `${where.project.label} / ${where.worktree.name}` : s.worktree} · ${statusOf(x)}`;
    const b = el('button', 'agent-settle', isSettled ? '↑' : '–');
    b.title = b.ariaLabel = isSettled ? `Bring ${name} back` : `Settle ${name}: move it to settled`;
    b.onclick = (e) => { e.stopPropagation(); settle(x, !isSettled); };
    r.appendChild(b);
    r.onclick = () => selectSession(s, x.id);
    return r;
  };
  for (const a of active) box.appendChild(row(a, false));
  if (rest.length) {
    const showSettled = localStorage.getItem('synapse.settledOpen') === 'open';
    const sh = el('div', 'agents-settled', `${showSettled ? '▾' : '▸'} settled ${rest.length}`);
    sh.title = showSettled ? 'Hide settled agents' : 'Show settled agents';
    sh.onclick = () => { localStorage.setItem('synapse.settledOpen', showSettled ? 'closed' : 'open'); renderTree(); };
    box.appendChild(sh);
    if (showSettled) for (const a of rest) box.appendChild(row(a, true));
  }
  return box;
}

// a session named after its folder would repeat the checkout row above it: say what runs in it instead
const slotTitle = (s, t, w) => (!t ? 'gone' : t.title === w.name && s.path.length < 2 ? (M.profiles[t.kind]?.label || t.kind) : t.title);
function renderTree() {
  const tree = $('#tree');
  if (drag || folding) return;
  tree.replaceChildren();
  const cur = focusedSlot();
  const asking = askingTalks(), placed = new Set();
  let n = 0;
  const agents = agentList();
  if (agents) tree.appendChild(agents);
  for (const p of M.projects) {
    const box = el('div', 'proj' + (M.open.has(p.key) ? '' : ' closed')); box.dataset.key = p.key;
    const head = el('div', 'proj-head');
    const sw = el('span', 'swatch'); sw.style.background = p.color;
    const home = (p.worktrees.find((w) => w.home) || p.worktrees[0])?.path;
    if (avatarBase && home && !avatarMiss.has(home)) { // the project's GitHub owner picture, square like the rest
      const img = el('img', 'swatch-img'); img.alt = ''; img.referrerPolicy = 'no-referrer';
      img.onload = () => sw.classList.add('has-img');
      img.onerror = () => { avatarMiss.add(home); img.remove(); };
      img.src = new URL(`api/avatar?${new URLSearchParams({ dir: home })}`, avatarBase).href;
      sw.append(img);
    }
    const live = M.slots.filter((s) => p.worktrees.some((w) => w.path === s.worktree)).length;
    const pn = el('span', 'proj-name', p.label);
    const toggleProject = () => foldProject(p.key);
    editableName(pn, `project:${p.key}`, 'workspace', p.label, async (name) => { await synapse.project.rename(p.key, name); await refresh(); }, toggleProject, true);
    head.append(sw, pn, el('span', 'proj-count', String(live || p.worktrees.length)));
    const add = el('button', 'proj-add', '+'); add.title = 'open branch or worktree'; add.setAttribute('aria-label', add.title);
    add.onclick = (e) => { e.stopPropagation(); promptWorktree(p); };
    head.appendChild(add);
    head.onclick = toggleProject;
    sortable(head, box, '.proj', (t, side) => moveProject(p.key, t.dataset.key, side).catch((e) => toast(e.message, true)));
    box.appendChild(head);
    if (M.open.has(p.key)) {
      for (const w of p.worktrees) {
        const wt = el('div', 'wt'); wt.dataset.path = w.path;
        const wh = el('div', 'wt-head' + (cur?.worktree === w.path ? ' cur' : ''));
        // the repo's own folder shows as ⌂ + branch; a worktree as ⎇ + folder (· branch when they differ)
        const home = w.home;
        const label = home ? (w.branch || w.name) : w.branch && w.branch !== w.name ? `${w.name} · ${w.branch}` : w.name;
        const wn = el('span', 'wt-name', label); wn.title = `${w.path}\n${w.branch}`;
        wh.append(home ? el('span', 'wt-glyph', '⌂') : gitIcon('worktree'), wn);
        if (w.protected) { const lock = el('span', 'wt-lock', 'read only'); lock.title = 'protected: agents here only read and pull, and change code on a new branch in a worktree of its own'; wh.appendChild(lock); }
        const pr = prStatuses.get(w.path); if (pr) wh.appendChild(prBadge(pr));
        if (!home) wh.appendChild(deleteWorktreeButton(p, w));
        const first = M.slots.find((s) => s.worktree === w.path);
        const selectWorktree = () => { if (first) selectSession(first); else pickProfile(w.path); };
        editableName(wn, `worktree:${w.path}`, 'worktree', w.name, async (name) => { await synapse.worktree.rename(w.path, name); await refresh(); }, selectWorktree, !first);
        const wa = el('button', 'wt-add', '+'); wa.title = 'new session here';
        wa.onclick = (e) => { e.stopPropagation(); pickProfile(w.path); };
        wh.appendChild(wa);
        wh.onclick = selectWorktree;
        sortable(wh, wt, '.wt', (t, side) => moveWorktree(p.key, w.path, t.dataset.path, side).catch((e) => toast(e.message, true)));
        wt.appendChild(wh);
        for (const s of M.slots.filter((s) => s.worktree === w.path)) {
          n++;
          const t = top(s);
          const row = el('div', 'slot' + (s.id === M.focused ? ' focused' : '')); row.dataset.slot = s.id;
          const tn = el('span', 'slot-title', slotTitle(s, t, w));
          if (t) editableName(tn, `tab:${t.id}`, 'tab', t.title, (name) => renameTab(t, name), () => selectSession(s));
          row.append(el('span', 'dot ' + (t ? statusOf(t) : 'exited')), logo(t?.kind), tn);
          const a = t && M.agents[t.pty];
          const unread = a && M.unread[a.synapseId];
          if (unread) row.appendChild(el('span', 'slot-unread', `✉${unread}`));
          if (s.path.length > 1) row.appendChild(el('span', 'slot-depth', `⑂${s.path.length}`));
          if (t && t.title !== t.kind) row.appendChild(el('span', 'slot-kind', t.kind));
          if (t) row.appendChild(tabCloseButton(s, t));
          row.title = `⌘${n}`;
          row.onclick = () => selectSession(s);
          sortable(row, row, '.slot', (t, side) => { M.slots = moveItem(M.slots, s, slot(Number(t.dataset.slot)), side); });
          wt.appendChild(row);
          // a friend's agent asking one of this slot's agents: a row per open conversation under it
          const ids = new Set(s.sessions.map((x) => M.agents[x.pty]?.synapseId).filter(Boolean));
          for (const c of asking) if (ids.has(c.target) && !placed.has(c.id)) { placed.add(c.id); wt.appendChild(extRow(c)); }
        }
        box.appendChild(wt);
      }
    }
    tree.appendChild(box);
  }
  // asked agents that run outside the app (or are closed: a fork answers from the transcript) get a box of their own
  const rest = asking.filter((c) => !placed.has(c.id));
  if (rest.length) {
    const box = el('div', 'ext-box'), head = el('div', 'proj-head'), wt = el('div', 'wt');
    head.append(el('span', 'swatch ext-swatch'), el('span', 'proj-name', 'agent talk'), el('span', 'proj-count', String(rest.length)));
    const byTarget = new Map();
    for (const c of rest) { if (!byTarget.has(c.target)) byTarget.set(c.target, []); byTarget.get(c.target).push(c); }
    for (const list of byTarget.values()) {
      const of = el('div', 'slot ext-of');
      of.append(el('span', 'dot idle'), el('span', 'slot-title', list[0].targetName || 'agent'), el('span', 'slot-kind', 'outside the app'));
      of.title = 'This agent is not open in the app. Its answers come from a fork of its conversation.';
      wt.append(of, ...list.map(extRow));
    }
    box.append(head, wt);
    tree.appendChild(box);
  }
}

// open conversations where a friend's agent asks one of mine
const askingTalks = () => (M.talks || []).filter((c) => c.role === 'owner');
const peerHandle = (c) => (c.peerHandle ? `@${c.peerHandle}` : c.peerName || 'a friend');
const TALK_LIVE = { answering: 'answering', queued: 'queued' };
function extRow(c) {
  const row = el('div', 'ext' + (c.live === 'answering' ? ' busy' : '')); row.dataset.conv = c.id;
  row.append(avatar({ name: c.peerName, handle: c.peerHandle }, 'av ext-av'), el('span', 'badge ext-badge', `asked by ${peerHandle(c)}`));
  if (TALK_LIVE[c.live]) row.append(el('span', 'slot-kind', TALK_LIVE[c.live]));
  row.title = `${c.peerName || peerHandle(c)}'s ${c.askerName || 'agent'} asks your ${c.targetName || 'agent'} · ${c.asked} question${c.asked === 1 ? '' : 's'}\nclick to open the conversation`;
  row.onclick = (e) => { e.stopPropagation(); openTalk(c.id); };
  return row;
}

// All visible branches stay in the tab strip. Hover never opens or replaces it.
function visibleSessions(s, parent = null) {
  return children(s, parent).flatMap((x) => M.collapsed.has(x.id) ? [] : [x, ...visibleSessions(s, x.id)]);
}

function expandChildrenButton(s, x) {
  const hidden = children(s, x.id).filter((child) => M.collapsed.has(child.id));
  if (!hidden.length) return null;
  const b = el('button', 'expand-children', `+${hidden.length}`);
  b.title = b.ariaLabel = `Expand children of ${x.title}`;
  b.onclick = (e) => { e.stopPropagation(); setChildrenCollapsed(s, hidden, false); };
  return b;
}

function renderDeck() {
  const deck = $('#deck'), scroll = deck.scrollLeft;
  deck.replaceChildren();
  const s = focusedSlot();
  if (!s) return;
  for (const x of visibleSessions(s)) {
    const c = el('div', 'card' + (x === top(s) ? ' top' : ''));
    c.dataset.session = x.id;
    const tn = el('span', 'label', x.title !== x.kind ? x.title : x.question || x.title);
    tn.title = x.question || x.title;
    editableName(tn, `tab:${x.id}`, 'tab', x.title, (name) => renameTab(x, name), () => selectSession(s, x.id));
    c.appendChild(el('span', 'dot ' + statusOf(x)));
    if (x.parent == null) c.appendChild(logo(x.kind));
    c.appendChild(tn);
    c.title = x.question || x.kind;
    const expand = expandChildrenButton(s, x);
    if (expand) c.appendChild(expand);
    c.appendChild(tabCloseButton(s, x));
    if (x.parent != null) c.prepend(el('span', 'q', '⑂'));
    c.onclick = () => selectSession(s, x.id);
    c.oncontextmenu = (e) => sessionContextMenu(e, s, x);
    deck.appendChild(c);
  }
  deck.scrollLeft = scroll;
  const active = String(top(s)?.id);
  if (deck.dataset.active !== active) deck.querySelector('.card.top')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  deck.dataset.active = active;
}

function setChildrenCollapsed(s, targets, collapsed) {
  for (const x of targets) {
    if (collapsed) M.collapsed.add(x.id);
    else for (const id of sessionBranch(s, x.id)) M.collapsed.delete(id);
  }
  if (collapsed) for (const x of targets) {
    const child = M.agents[x.pty]?.synapseId, parent = M.agents[sess(s, x.parent)?.pty]?.synapseId;
    if (child && parent) linkToParent(child, parent, x.title);
  }
  // If the current session was hidden, return to the nearest visible ancestor.
  const visible = new Set(visibleSessions(s).map((x) => x.id));
  const current = [...s.path].reverse().find((id) => visible.has(id));
  if (current != null) focusPath(s, current);
  render();
  if (fanOpen) openFan(true);
  else if (!canvasOpen && $('#modal').hidden) top(focusedSlot())?.term.focus();
}

// collapsing a child links it to its parent on demand: the parent can read it, nothing is pushed into its prompt
async function linkToParent(child, parent, name) {
  try { if (await synapse.fork.link(child, parent)) toast(`⇠ the parent can read "${name}" when it needs to`); }
  catch (e) { toast(e.message, true); }
}

function sessionActions(s, x) {
  const kids = children(s, x.id);
  const items = [{ label: 'Fork child', run: () => promptFork(s, x) }];
  if (kids.some((k) => !M.collapsed.has(k.id))) items.push({ label: 'Collapse all children', run: () => setChildrenCollapsed(s, kids, true) });
  if (kids.some((k) => M.collapsed.has(k.id))) items.push({ label: 'Expand all children', run: () => setChildrenCollapsed(s, kids, false) });
  for (const child of kids) {
    const hidden = M.collapsed.has(child.id);
    items.push({ label: `${hidden ? 'Expand' : 'Collapse'} child: ${child.question || child.title}`, run: () => setChildrenCollapsed(s, [child], !hidden) });
  }
  if (x.parent != null) items.push({ label: 'Collapse this child', run: () => setChildrenCollapsed(s, [x], true) });
  return items;
}

function sessionContextMenu(e, s, x) {
  e.preventDefault(); e.stopPropagation();
  contextMenu([...sessionActions(s, x), '-', { label: 'Close branch', danger: true, run: () => requestCloseSession(s, x.id) }], e.clientX, e.clientY);
}

function syncCanvasBranches() {
  const hidden = [];
  for (const s of M.slots) {
    const visible = new Set(visibleSessions(s).map((x) => x.id));
    for (const x of s.sessions) if (!visible.has(x.id) && M.agents[x.pty]) hidden.push(M.agents[x.pty].synapseId);
  }
  tellCanvas({ action: 'session-visibility', hidden });
}

let shownSession = null;
function renderStage() {
  const prune = (node) => {
    if (typeof node === 'number') return slot(node) ? node : null;
    const first = prune(node.first), second = prune(node.second);
    return first == null ? second : second == null ? first : { ...node, first, second };
  };
  M.layouts = M.layouts.map(prune).filter((node) => node != null);
  const known = new Set(M.layouts.flatMap(paneIds));
  for (const sl of M.slots) if (!known.has(sl.id)) M.layouts.push(sl.id);
  const s = focusedSlot();
  const t = top(s);
  const layout = M.layouts.find((node) => paneIds(node).includes(s?.id));
  const visible = [];
  $('#empty').hidden = !!t;
  $('#stage').classList.toggle('exited', !!t?.exited);
  $('#stage').classList.toggle('split', layout != null && typeof layout !== 'number');
  for (const sl of M.slots) for (const x of sl.sessions) {
    if (x.docked) continue;
    x.el.classList.remove('visible');
    x.el.classList.toggle('active', x === t);
  }
  const place = (node, left = 0, upper = 0, width = 100, height = 100) => {
    if (typeof node === 'number') {
      const x = top(slot(node));
      if (!x || x.docked) return;
      Object.assign(x.el.style, { left: `${left}%`, top: `${upper}%`, width: `${width}%`, height: `${height}%` });
      x.el.classList.add('visible'); visible.push(x);
    } else if (node.direction === 'right') {
      place(node.first, left, upper, width / 2, height);
      place(node.second, left + width / 2, upper, width / 2, height);
    } else {
      place(node.first, left, upper, width, height / 2);
      place(node.second, left, upper + height / 2, width, height / 2);
    }
  };
  if (layout != null) place(layout);
  // grab focus only when a different session comes to the front, so the 1 s state refresh never steals it from a dialog
  const changed = t !== shownSession; shownSession = t;
  if (t) requestAnimationFrame(() => { for (const x of visible) if (x.el.isConnected) x.fit.fit(); if (!workspaceOpen && changed && top(focusedSlot()) === t && t.el.isConnected && !nameEdit && $('#modal').hidden && !fanOpen && !canvasOpen) t.term.focus(); });
}

function renderBar() {
  const s = focusedSlot();
  const t = top(s);
  const a = t && M.agents[t.pty];
  const left = [];
  if (a) {
    const ins = M.edges?.filter((e) => e.to === a.synapseId).map((e) => e.fromName) || [];
    const outs = M.edges?.filter((e) => e.from === a.synapseId).map((e) => e.toName) || [];
    left.push(`◉ ${a.name}`);
    if (ins.length) left.push(`⇠ ${ins.join(', ')}`);
    if (outs.length) left.push(`⇢ ${outs.join(', ')}`);
    if (M.unread[a.synapseId]) left.push(`<span class="sig">✉ ${M.unread[a.synapseId]} unread</span>`);
  } else if (t) left.push(t.kind === 'shell' ? '$ shell' : `${t.kind} · not registered with synapse yet`);
  $('#bar-left').innerHTML = left.join('   ·   ');
  $('#bar-right').textContent = t && t.kind !== 'shell' ? 'type /sfork <question> to fork without touching this context' : '';
}

// ---------------------------------------------------------------- fan-out

const CARD_W_PAD = 60, CARD_H = 56, GAP_X = 32, GAP_Y = 64;
let fanOpen = false;

function measure(label) {
  const c = document.createElement('canvas').getContext('2d');
  c.font = '13px Geist, system-ui';
  return Math.min(300, Math.ceil(c.measureText(label).width)) + CARD_W_PAD;
}

function layoutTree(s) {
  const w = new Map();
  const label = (x) => x.title;
  const width = (x) => {
    if (w.has(x.id)) return w.get(x.id);
    const own = measure(label(x));
    const kids = children(s, x.id).filter((k) => !M.collapsed.has(k.id));
    const kw = kids.reduce((a, k) => a + width(k), 0) + GAP_X * Math.max(0, kids.length - 1);
    const v = Math.max(own, kw);
    w.set(x.id, v);
    return v;
  };
  const nodes = [];
  const place = (x, x0, depth) => {
    const span = width(x);
    const own = measure(label(x));
    nodes.push({ x, left: x0 + (span - own) / 2, top: depth * (CARD_H + GAP_Y), w: own, label: label(x) });
    let cx = x0;
    for (const k of children(s, x.id).filter((k) => !M.collapsed.has(k.id))) { place(k, cx, depth + 1); cx += width(k) + GAP_X; }
  };
  const r = root(s);
  if (r) place(r, 0, 0);
  const totalW = r ? width(r) : 0;
  const totalH = nodes.reduce((a, n) => Math.max(a, n.top + CARD_H), 0);
  return { nodes, totalW, totalH };
}

function openFan(refresh = false) {
  const s = focusedSlot();
  if (!s || (fanOpen && !refresh)) return;
  fanOpen = true;
  const fan = $('#fan'), inner = $('#fan-inner');
  fan.hidden = false;
  inner.replaceChildren();
  const { nodes, totalW, totalH } = layoutTree(s);
  const ox = Math.max(32, (inner.clientWidth - totalW) / 2), oy = Math.max(96, (inner.clientHeight - totalH) / 2);
  const wt = worktreeOf(s.worktree);
  $('#fan-meta').textContent = `${wt ? `${wt.project.label} / ${wt.worktree.name}` : ''}  ·  ${s.sessions.length} sessions  ·  depth ${s.path.length}`;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  inner.appendChild(svg);
  const deckRects = new Map(workspaceOpen ? [] : [...$('#deck').querySelectorAll('.card')].map((c, i) => [Number(c.dataset.session), c.getBoundingClientRect()]));
  const fanRect = inner.getBoundingClientRect();
  for (const n of nodes) {
    const x = n.x;
    const onPath = s.path.includes(x.id);
    const c = el('div', 'fcard' + (onPath ? ' on-path' : '') + (x.id === s.path[s.path.length - 1] ? ' top' : '') + (x.injected ? ' injected' : ''));
    c.style.left = `${ox + n.left}px`; c.style.top = `${oy + n.top}px`; c.style.width = `${n.w}px`;
    const q = el('div', 'fq'); q.append(el('span', 'dot ' + statusOf(x)), el('span', '', n.label));
    c.append(q, el('div', 'fm', x.parent == null ? `${x.kind} · root` : x.question || `${x.kind} · ${statusOf(x)}`));
    c.title = x.question || x.kind;
    c.dataset.session = x.id;
    c.oncontextmenu = (e) => sessionContextMenu(e, s, x);
    const expand = expandChildrenButton(s, x);
    if (expand) q.appendChild(expand);
    if (x.parent == null) c.appendChild(el('span', 'tab', 'parent'));
    else if (x.id === s.path[s.path.length - 1]) c.appendChild(el('span', 'tab', 'on top'));
    const fx = el('button', 'fx', '×'); fx.title = 'close this branch';
    fx.onclick = (e) => { e.stopPropagation(); requestCloseSession(s, x.id); };
    c.appendChild(fx);
    c.onclick = () => { closeFan(); selectSession(s, x.id); };
    // FLIP: cards on the deck fly from the deck, others grow out of their parent
    const from = deckRects.get(x.id) || (x.parent != null && nodes.find((m) => m.x.id === x.parent) && null);
    if (from) {
      c.style.transition = 'none';
      c.style.transform = `translate(${from.left - fanRect.left - (ox + n.left)}px, ${from.top - fanRect.top - (oy + n.top)}px) scale(.7)`;
    } else if (x.parent != null) {
      const p = nodes.find((m) => m.x.id === x.parent);
      c.style.transition = 'none';
      c.style.transform = `translate(${p.left - n.left}px, ${p.top - n.top}px) scale(.6)`; c.style.opacity = '0';
    }
    inner.appendChild(c);
    requestAnimationFrame(() => requestAnimationFrame(() => { c.style.transition = ''; c.style.transform = ''; c.style.opacity = ''; }));
  }
  // connectors
  for (const n of nodes) {
    if (n.x.parent == null) continue;
    const p = nodes.find((m) => m.x.id === n.x.parent);
    const x1 = ox + p.left + p.w / 2, y1 = oy + p.top + CARD_H, x2 = ox + n.left + n.w / 2, y2 = oy + n.top;
    const mid = y1 + (y2 - y1) / 2;
    const onPath = s.path.includes(n.x.id) && s.path.includes(p.x.id);
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', `M${x1},${y1} V${mid} H${x2} V${y2 - (n.x.parent != null && x2 !== x1 ? 0 : 0)}`);
    if (onPath) path.classList.add('on-path');
    svg.appendChild(path);
    if (onPath) {
      const r = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      r.setAttribute('x', x2 - 4); r.setAttribute('y', y2 - 4); r.setAttribute('width', 8); r.setAttribute('height', 8); r.classList.add('end');
      svg.appendChild(r);
    }
  }
}
function closeFan() { fanOpen = false; $('#fan').hidden = true; if (workspaceOpen) workspaceFrame.focus(); else top(focusedSlot())?.term.focus(); }
$('#fan-esc').onclick = closeFan;
$('#fan').addEventListener('click', (e) => { if (e.target === $('#fan') || e.target === $('#fan-inner')) closeFan(); });


// ---------------------------------------------------------------- modals

function modal(title, build) {
  const m = $('#modal'), body = $('#modal-body');
  $('#modal-title').textContent = title;
  m.querySelector('.modal-card').dataset.kind = title;
  body.replaceChildren();
  body.onkeydown = null;
  const close = () => { m.hidden = true; if (workspaceOpen) workspaceFrame.focus(); else top(focusedSlot())?.term.focus(); };
  $('#modal-x').onclick = close;
  build(body, close);
  m.hidden = false;
  const inp = body.querySelector('input, textarea'); if (inp) inp.focus();
}
$('#modal').addEventListener('click', (e) => { if (e.target === $('#modal')) { $('#modal').hidden = true; } });

// multiline: a textarea that grows with its text; Enter submits, ⇧Enter is a newline
function promptText(title, hint, placeholder, onOk, { multiline = false } = {}) {
  modal(title, (body, close) => {
    const inp = el(multiline ? 'textarea' : 'input'); inp.placeholder = placeholder;
    if (multiline) { inp.rows = 1; inp.oninput = () => { inp.style.height = 'auto'; inp.style.height = `${inp.scrollHeight + 1}px`; }; }
    body.append(inp, el('div', 'hint', hint));
    inp.onkeydown = (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (inp.value.trim()) { close(); onOk(inp.value.trim()); } }
      if (e.key === 'Escape') close();
    };
  });
}
function confirm(text, onOk, { danger = 'Close' } = {}) {
  modal('sure?', (body, close) => {
    body.append(el('div', 'hint', text));
    const row = el('div', 'row');
    const no = el('button', 'btn', 'Keep'); no.onclick = close;
    const yes = el('button', 'btn danger', danger); yes.onclick = () => { close(); onOk(); };
    row.append(no, yes); body.appendChild(row);
    body.onkeydown = (e) => { if (e.key === 'Enter') { close(); onOk(); } if (e.key === 'Escape') close(); };
    yes.focus();
  });
}
function pickProfile(worktreePath) {
  modal('new session', (body, close) => {
    const wt = worktreeOf(worktreePath);
    body.appendChild(el('div', 'hint', `in ${wt ? `${wt.project.label} / ${wt.worktree.name}` : worktreePath} · 1-9 to launch · profiles live in ~/.synapse/app.json`));
    // agents first (1 claude, 2 codex, ...), the plain shell last; a digit launches straight away
    const keys = profileOrder();
    let sel = 0;
    const opts = keys.map((k, i) => {
      const o = el('div', 'opt' + (i === sel ? ' sel' : ''));
      o.append(el('span', 'n', i < 9 ? String(i + 1) : ''), logo(k), el('span', 'k', M.profiles[k].label || k), el('span', 'c', M.profiles[k].command || '$SHELL -l'));
      o.onclick = () => { close(); newSlot(worktreePath, k); };
      body.appendChild(o);
      return o;
    });
    // an agent that talks with friends' agents for the one on screen; theirs keep working, a copy of each answers
    if (M.profiles.claude) {
      const o = el('div', 'opt friend-opt');
      o.append(el('span', 'n', 'F'), logo('claude'), el('span', 'k', 'ask a friend'), el('span', 'c', "talk with a friend's agents, they are never interrupted"));
      o.onclick = () => { close(); askFriend(worktreePath); };
      body.appendChild(o);
      opts.push(o); keys.push('friend');
    }
    const launch = (k) => (k === 'friend' ? askFriend(worktreePath) : newSlot(worktreePath, k));
    body.tabIndex = 0; body.focus();
    body.onkeydown = (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { opts[sel].classList.remove('sel'); sel = (sel + (e.key === 'ArrowDown' ? 1 : keys.length - 1)) % keys.length; opts[sel].classList.add('sel'); }
      if (e.key === 'Enter') { close(); launch(keys[sel]); }
      if ((e.key === 'f' || e.key === 'F') && !e.metaKey && keys.includes('friend')) { close(); launch('friend'); }
      if (/^[1-9]$/.test(e.key) && !e.metaKey && keys[e.key - 1] && keys[e.key - 1] !== 'friend') { close(); newSlot(worktreePath, keys[e.key - 1]); }
      if (e.key === 'Escape') close();
    };
  });
}
// ---------------------------------------------------------------- ask a friend
// ⌘N, ask a friend: a new Claude tab, the liaison, that talks with a friend's agents for the agent on screen. It
// reads them and asks them with synapse_ask, which a tool-less copy of their agent answers on their machine, so
// their own sessions are never interrupted. It works for the agent on screen (it may ask what is shared with that
// one), and that agent sees the liaison's conversation through a link, so the answers reach your work.
// Friends' agents in this workspace come first; if none is shared, ask a friend to share theirs, or share yours.
const sameWork = (a, wt) => { const p = String(a.project || '').toLowerCase(); return !!p && !!wt && [wt.project.label, wt.worktree.name].some((x) => String(x || '').toLowerCase() === p); };
function liaisonPrompt({ forAgent, targets, workspace, waitingOn }) {
  const who = targets.length ? targets.map((t) => `${t.ask}${t.mode === 'talk' ? '' : ' (read only for now)'}`).join(', ') : '';
  return [
    `You are a liaison: you talk with my friends' coding agents for me${forAgent ? ` and for my agent "${forAgent.name}"` : ''}. Their agents are busy with their own work and must never be interrupted.`,
    'Rules: only use synapse_read and synapse_ask with their agents (synapse_ask is answered by a tool-less copy, their live session never sees it). Never synapse_send to them, never edit files or run commands that change anything.',
    forAgent ? `My agent "${forAgent.name}" sees this conversation through a link, so write findings plainly: what they are doing, decisions, files and interfaces that touch ours, open questions.` : '',
    who ? `Their agents: ${who}. Start with synapse_peers, then synapse_read each one and give me a short summary of what they are working on in ${workspace || 'this workspace'}. Then wait for my questions.`
      : `Nothing is shared yet: I asked ${waitingOn} to share their agents in ${workspace || 'this workspace'}. Check synapse_peers now and then (every few minutes, when I ask) and tell me once something arrives; then read it and summarise.`,
  ].filter(Boolean).join('\n\n');
}
// It acts for the agent on screen when the friend shared with that one, else for the agent of mine they shared with
// (the friend's machine answers only that one); the agent on screen can then still read the liaison on demand.
async function startLiaison(worktreePath, { targets = [], owner, waitingOn = null }) {
  const mine = openAgent(), wt = worktreeOf(worktreePath), workspace = wt?.project.label || '';
  const shares = (id) => targets.length && targets.every((t) => t.receivers?.some((r) => r.id === id));
  let forAgent = mine;
  if (targets.length && !(mine && shares(mine.id))) {
    const rid = targets[0].receivers?.[0]?.id;
    const local = rid && ((await synapse.requests.agents().catch(() => [])) || []).find((a) => a.id === rid);
    if (rid) forAgent = { id: rid, name: local?.name || 'agent' };
  }
  const prompt = liaisonPrompt({ forAgent, targets, workspace, waitingOn });
  const s = await newSlot(worktreePath, 'claude', null, null, { title: `ask ${owner}`, prompt, liaisonFor: forAgent ? { id: forAgent.id, name: forAgent.name } : null });
  if (s && mine && forAgent && forAgent.id !== mine.id) synapseIdOf(s).then((id) => id && synapse.fork.link(id, mine.id)).catch(() => {});
  return s;
}
// the liaison's own synapse id, once it shows up (a new Claude session registers after its first prompt)
async function synapseIdOf(s, ms = 45_000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 700))) {
    const id = s && M.agents[top(s)?.pty]?.synapseId;
    if (id) return id;
  }
  return null;
}
async function askFriend(worktreePath) {
  const wt = worktreeOf(worktreePath), workspace = wt?.project.label || 'this workspace';
  const mine = openAgent();
  modal('ask a friend', async (body, close) => {
    body.appendChild(el('div', 'hint', `in ${workspace}${mine ? ` · for ${mine.name}` : ''} · their agents keep working: a copy of each answers`));
    const box = el('div', 'friend-pick'); body.appendChild(box);
    box.appendChild(el('div', 'hint', 'loading…'));
    let agents = [];
    try { agents = (await synapse.friends.agents()) || []; } catch {}
    const ppl = await loadPeople(true);
    box.replaceChildren();
    const rows = [];
    const row = (label, sub, run, cls = '') => {
      const o = el('div', `opt ${cls}`);
      o.append(el('span', 'n', rows.length < 9 ? String(rows.length + 1) : ''), el('span', 'k', label), el('span', 'c', sub));
      o.onclick = () => { close(); run(); };
      box.appendChild(o); rows.push({ o, run });
      return o;
    };
    const section = (t) => box.appendChild(el('div', 'friend-sec', t));
    // which of their agents I may reach: shared with me (the agent on screen, or any of mine)
    const reach = (a) => ({ ...a, mode: a.receivers.some((r) => r.mode === 'talk') ? 'talk' : 'sync' });
    const here = agents.filter((a) => sameWork(a, wt)).map(reach), elsewhere = agents.filter((a) => !sameWork(a, wt)).map(reach);
    const byOwner = (list) => [...list.reduce((m, a) => m.set(a.owner, [...(m.get(a.owner) || []), a]), new Map())];
    if (here.length) {
      section(`their agents in ${workspace}`);
      for (const [owner, list] of byOwner(here)) {
        if (list.length > 1) row(`all of ${owner}'s (${list.length})`, list.map((a) => a.name).join(', '), () => startLiaison(worktreePath, { targets: list, owner }));
        for (const a of list) row(`${a.name}@${owner}`, `${a.kind} · ${a.status === 'busy' ? 'working' : a.status} · ${a.mode === 'talk' ? 'read and ask' : 'read only'}`, () => startLiaison(worktreePath, { targets: [a], owner }));
      }
    }
    if (elsewhere.length) {
      section(here.length ? 'shared with you elsewhere' : `nobody shares agents in ${workspace} yet; shared elsewhere`);
      for (const [owner, list] of byOwner(elsewhere)) row(`${owner}: ${list.length} agent${list.length > 1 ? 's' : ''}`, list.map((a) => `${a.name} (${a.project || '?'})`).join(', '), () => startLiaison(worktreePath, { targets: list, owner }));
    }
    // nobody shares here (or someone else should): ask a friend for theirs, or share the agent on screen with them
    if (!ACC.user) { box.appendChild(el('div', 'hint', 'Sign in (Settings, friends) to ask a friend to share their agents.')); }
    else {
      section(`ask a friend to share their ${workspace} agents`);
      const ask = async (p) => {
        const to = p.handle || p.id, name = personName(p);
        const s = await startLiaison(worktreePath, { owner: name, waitingOn: name });
        // the share goes to the liaison itself, so it lands where the conversation is; else to the agent on screen
        const id = (await synapseIdOf(s)) || mine?.id;
        if (!id) return toast(`could not send the request: the new agent did not register in time`, true);
        try { await synapse.requests.ask(to, id, `agents in ${workspace}`, `${ACC.user.name || 'A friend'} would like to ask your ${workspace} agents a few questions. A copy answers; your sessions are not interrupted.`); toast(`asked ${name} to share their ${workspace} agents`); }
        catch (e) { toast(e.message, true); }
      };
      for (const p of ppl) row(`ask ${personName(p)}`, `${p.handle ? `@${p.handle} · ` : ''}they pick which agents to share, you hear when they accept`, () => ask(p));
      if (mine) for (const p of ppl) row(`share ${mine.name} with ${personName(p)}`, 'read and ask: their agent can ask yours, yours keeps working', async () => {
        try { await synapse.requests.offer(p.handle || p.id, mine.id, 'talk'); toast(`offered ${mine.name} to ${personName(p)}`); } catch (e) { toast(e.message, true); }
      }, 'quiet');
      const add = el('input'); add.placeholder = 'invite someone new: their handle or email, Enter';
      add.onkeydown = async (e) => {
        e.stopPropagation();
        if (e.key === 'Escape') return close();
        if (e.key !== 'Enter' || !add.value.trim()) return;
        add.disabled = true;
        try { const p = await synapse.people.add(add.value.trim()); peopleAt = 0; close(); await ask(p?.person || p?.trusted || p || { handle: add.value.trim() }); }
        catch (err) { toast(err.message, true); add.disabled = false; }
      };
      box.appendChild(add);
    }
    if (!rows.length && !ACC.user) box.appendChild(el('div', 'hint', 'No friend shares an agent with you yet.'));
    let sel = 0; rows[0]?.o.classList.add('sel');
    body.tabIndex = 0; body.focus();
    body.onkeydown = (e) => {
      if (e.key === 'Escape') return close();
      if (!rows.length) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { rows[sel].o.classList.remove('sel'); sel = (sel + (e.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length; rows[sel].o.classList.add('sel'); rows[sel].o.scrollIntoView({ block: 'nearest' }); }
      if (e.key === 'Enter') { close(); rows[sel].run(); }
      if (/^[1-9]$/.test(e.key) && !e.metaKey && rows[e.key - 1]) { close(); rows[e.key - 1].run(); }
    };
  });
}

function deleteWorktreeButton(project, w, after) {
  const button = el('button', 'wt-delete');
  button.appendChild(gitIcon('trash'));
  button.title = `Delete worktree ${w.label || w.name || w.branch}`;
  button.setAttribute('aria-label', button.title);
  button.disabled = !!w.locked || !!w.missing;
  if (w.locked) button.title = 'Worktree is locked';
  button.onclick = (e) => { e.stopPropagation(); removeWorktreeWithReport(project, w, after); };
  return button;
}


// ---------------------------------------------------------------- worktrees that work (app/worktree-setup.mjs)
// The board: every worktree of a project at a glance; setup that makes a new one ready to run; removal that shows
// what would be lost first and never pulls a folder out from under a working agent.
const fmtSize = (b) => (b == null ? '' : b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 1e6 ? `${Math.round(b / 1e6)} MB` : `${Math.max(1, Math.round(b / 1e3))} KB`);
const wtChip = (text, tone = '') => el('span', `wt-chip ${tone}`, text);
const agentOfDir = (dir) => M.slots.find((s) => s.worktree === dir && top(s)?.kind !== 'shell');
function openWorktreeDir(project, dir) {
  M.open.add(project.key);
  const here = M.slots.filter((s) => s.worktree === dir), agent = here.find((s) => top(s)?.kind !== 'shell');
  if (agent || (here[0] && openWith() !== 'new')) selectSession(agent || here[0]); else openIn(dir);
}

// the steps of a new worktree's setup, live; it opens when they are done (or on Open anyway after a failure)
function setupWorktreeThenOpen(project, dir, choose, forNew = false) {
  // from ⌘N: back to the New session screen, now in the new worktree, with what you typed still there
  const go = () => (forNew && workspaceLive ? workspacePost({ type: 'synapse:show-new', cwd: dir }) : openWorktreeDir(project, dir));
  // only the quick steps (files, port): no progress to watch, it opens at once
  if (!choose.modules && !choose.install && !choose.script) {
    synapse.worktree.setup({ repo: project.path, dir, choose }).catch((e) => toast(`Setup: ${e.message}`, true)).finally(go);
    return;
  }
  let steps = [], done = false, off = null;
  modal('setting up', (body, close) => {
    const list = el('ol', 'wt-steps'), hint = el('div', 'hint', dir.replace(/^\/Users\/[^/]+/, '~')), row = el('div', 'row');
    const open = el('button', 'btn sig', 'Open'); open.disabled = true;
    open.onclick = () => { close(); go(); };
    row.append(open); body.append(hint, list, row);
    const draw = () => {
      list.replaceChildren(...steps.filter((s) => s.state !== 'skip').map((s) => {
        const li = el('li', `wt-step ${s.state}`);
        li.append(el('span', 'wt-dot'), el('span', 'wt-step-t', s.label), el('span', 'wt-step-d', s.detail || ''));
        return li;
      }));
      if (!steps.length) list.append(el('li', 'wt-step run', 'Starting…'));
    };
    draw();
    off = synapse.worktree.onSetupStep((e) => { if (e.dir === dir) { steps = e.steps; if (!$('#modal').hidden) draw(); } });
    synapse.worktree.setup({ repo: project.path, dir, choose }).then((r) => {
      steps = r.steps; done = true; draw(); off?.();
      const failed = steps.filter((s) => s.state === 'fail');
      open.disabled = false;
      if (!failed.length) { setTimeout(() => { if (!$('#modal').hidden && body.contains(list)) { close(); go(); } }, 500); }
      else { open.textContent = 'Open anyway'; hint.textContent = `${failed.map((s) => s.label).join(', ')} failed. The worktree is there; the agent can finish it.`; hint.classList.add('err'); }
    }, (e) => { off?.(); open.disabled = false; open.textContent = 'Open anyway'; hint.textContent = e.message; hint.classList.add('err'); });
  });
}

// the New worktree dialog's Setup part: what will be done, from the project's settings
async function setupChoices(project, box) {
  let s; try { s = await synapse.worktree.settings(project.path); } catch { box.hidden = true; return () => ({}); }
  const rows = [
    ['copy', 'Copy files git leaves out', s.include.join(', ') || 'nothing set', s.include.length > 0, s.include.length > 0],
    ['modules', 'Clone node_modules', 'copy-on-write from the main checkout; can take a while on a big project', !!s.cloneModules, true],
    ['runtime', 'Its own port' + (s.database ? ' and database' : ''), `PORT from ${s.portFrom}${s.database ? ` · database ${s.database}` : ''}${s.compose ? ' · compose project' : ''}, in .env.local`, true, true],
    ['install', 'Install dependencies', s.install || 'none found', !!s.install && !!s.runInstall, !!s.install],
    ['script', 'Run the setup script', s.setup || 'none (add .synapse/setup.sh)', !!s.setup && !!s.runScript, !!s.setup],
  ];
  // one line saying what will be done; open it to change a step
  const head = el('button', 'wt-setup-h'); head.type = 'button'; head.setAttribute('aria-expanded', 'false');
  const summary = el('span', 'wt-setup-sum');
  head.append(el('b', '', 'Setup'), summary, el('span', 'wt-setup-chev', '⌄'));
  const edit = el('button', 'wt-link', 'Settings'); edit.type = 'button'; edit.onclick = () => worktreeSettings(project);
  const list = el('div', 'wt-setup-list'); list.hidden = true;
  head.onclick = () => { list.hidden = !list.hidden; head.setAttribute('aria-expanded', String(!list.hidden)); box.classList.toggle('open', !list.hidden); };
  const short = { copy: '.env files', modules: 'node_modules', runtime: 'own port', install: 'install', script: 'setup script' };
  const boxes = {};
  const paintSummary = () => { const on = Object.entries(boxes).filter(([, c]) => c.checked).map(([k]) => short[k]); summary.textContent = on.length ? on.join(' · ') : 'nothing, a plain checkout'; summary.title = 'node_modules, install and the setup script are off unless you turn them on (Settings or here)'; };
  for (const [id, label, sub, on, can] of rows) {
    const l = el('label', 'wt-check' + (can ? '' : ' off')), c = el('input'); c.type = 'checkbox'; c.checked = on; c.disabled = !can;
    c.onchange = paintSummary;
    const t = el('span'); t.append(el('b', '', label), el('small', '', sub));
    l.append(c, t); list.append(l); boxes[id] = c;
  }
  const foot = el('div', 'wt-setup-foot'); foot.append(el('span', '', s.saved ? 'From .synapse/worktrees.json' : 'Found in this project'), edit);
  list.append(foot);
  box.replaceChildren(head, list);
  paintSummary();
  return () => Object.fromEntries(Object.entries(boxes).map(([k, c]) => [k, c.checked]));
}

function worktreeSettings(project) {
  modal('worktree settings', async (body, close) => {
    body.append(el('div', 'hint', 'Loading…'));
    let s; try { s = await synapse.worktree.settings(project.path); } catch (e) { body.replaceChildren(el('div', 'hint err', e.message)); return; }
    const field = (label, value, mono = true) => { const l = el('label', 'wt-field'), i = el('input'); i.value = value ?? ''; if (mono) i.className = 'mono'; l.append(el('span', '', label), i); return [l, i]; };
    const [inc, incI] = field('Files to copy into each new worktree (git leaves them out)', s.include.join(', '));
    const [ins, insI] = field('Install', s.install), [set, setI] = field('Setup script (in the repo)', s.setup);
    const [prt, prtI] = field('Ports from', String(s.portFrom)), [db, dbI] = field('Database name ({project}, {branch})', s.database);
    const two = (a, b) => { const d = el('div', 'wt-two'); d.append(a, b); return d; };
    const check = (label, on) => { const l = el('label', 'wt-check'), c = el('input'); c.type = 'checkbox'; c.checked = on; l.append(c, el('span', '', label)); return [l, c]; };
    const [cl, clC] = check('Clone node_modules copy-on-write (macOS; can take a while on a big project)', !!s.cloneModules);
    const [ri, riC] = check('Run the install command on every new worktree', !!s.runInstall);
    const [rs, rsC] = check('Run the setup script on every new worktree', !!s.runScript);
    const [co, coC] = check('A compose project per worktree', !!s.compose);
    const [td, tdC] = check('Offer to remove merged, idle worktrees', s.tidyMerged !== false);
    const row = el('div', 'row'), save = el('button', 'btn sig', 'Save'), hint = el('div', 'hint', `Saved in ${project.label}/.synapse/worktrees.json, so everyone on the project gets the same setup.`);
    save.onclick = async () => {
      try {
        await synapse.worktree.settings(project.path, { include: incI.value, install: insI.value.trim(), setup: setI.value.trim(), portFrom: Number(prtI.value) || 3001, database: dbI.value.trim(), cloneModules: clC.checked, runInstall: riC.checked, runScript: rsC.checked, compose: coC.checked, tidyMerged: tdC.checked });
        close(); toast('Worktree settings saved');
      } catch (e) { hint.textContent = e.message; hint.classList.add('err'); }
    };
    row.append(save);
    body.replaceChildren(inc, two(ins, set), two(prt, db), el('div', 'hint', 'By default a new worktree is ready at once: files copied, its own port. These take longer:'), cl, ri, rs, co, td, hint, row);
  });
}

// what deleting a worktree would lose, then Save and remove (or why it cannot go now)
async function removeWorktreeWithReport(project, w, after) {
  const name = w.label || w.name || w.branch || w.path.split('/').pop();
  modal(`remove ${name}?`, async (body, close) => {
    body.append(el('div', 'hint', 'Checking what would be lost…'));
    let r; try { r = await synapse.worktree.loss(project.path, w.path); } catch (e) { body.replaceChildren(el('div', 'hint err', e.message)); return; }
    const sessions = M.slots.filter((s) => s.worktree === w.path);
    const items = el('ul', 'wt-loss');
    const item = (n, tone, title, sub) => { const li = el('li'); li.append(el('span', `wt-k ${tone}`, String(n)), (() => { const t = el('span'); t.append(el('b', '', title), el('small', '', sub)); return t; })()); items.append(li); };
    if (r.commits.length) item(r.commits.length, 'bad', `Commit${r.commits.length === 1 ? '' : 's'} not pushed anywhere`, `${r.commits.slice(0, 3).join(' · ')}${r.commits.length > 3 ? ' …' : ''} · kept on branch ${r.branch || '(new branch)'}`);
    if (r.changes.length) item(r.changes.length, 'warn', `Changed file${r.changes.length === 1 ? '' : 's'} not committed`, `${r.changes.slice(0, 4).join(', ')}${r.changes.length > 4 ? ` +${r.changes.length - 4}` : ''}${M.safeDelete ? ' · committed to the branch first' : ' · lost (safe delete is off)'}`);
    if (r.ignored.length) item(r.ignored.length, 'warn', `File${r.ignored.length === 1 ? '' : 's'} git leaves out, not in the main checkout`, `${r.ignored.slice(0, 4).join(', ')}${r.ignored.length > 4 ? ` +${r.ignored.length - 4}` : ''} · copied to ~/.synapse/removed first`);
    if (r.regenerable.length) item('✓', 'ok', 'Things that can be made again', `${r.regenerable.slice(0, 4).join(', ')} · safe to delete`);
    if (!items.children.length) item('✓', 'ok', 'Nothing would be lost', 'Everything here is committed and pushed');
    const row = el('div', 'row'), keep = el('button', 'btn', 'Keep'), go = el('button', 'btn danger', r.commits.length || r.changes.length || r.ignored.length ? 'Save and remove' : 'Remove');
    keep.onclick = close;
    if (r.blocked) {
      const note = el('div', 'wt-note'); note.append(el('b', '', 'Not now: '), document.createTextNode(`${r.blocked}. Stop it or let it finish first; removing now would pull the folder out from under it.`));
      body.replaceChildren(note, items, row);
      go.disabled = true;
      const there = agentOfDir(w.path);
      if (there) { const g = el('button', 'btn', 'Go to the agent'); g.onclick = () => { close(); selectSession(there); }; row.append(g); }
    } else body.replaceChildren(items, row);
    if (sessions.length && !r.blocked) body.insertBefore(el('div', 'hint', `${sessions.length} session${sessions.length === 1 ? '' : 's'} in it will close.`), row);
    go.onclick = async () => {
      go.disabled = true;
      try {
        const out = await synapse.worktree.remove({ repo: project.path, dir: w.path, force: true });
        for (const s of sessions) closeSession(s, root(s).id);
        prStatuses.delete(w.path);
        close(); await refresh();
        toast(`Worktree ${name} removed; branch kept${savedNote(out)}${out?.kept ? ' · ignored files kept in ~/.synapse/removed' : ''}.`);
        after?.();
      } catch (e) { go.disabled = false; toast(e.message, true); }
    };
    row.append(keep, go);
  });
}

// the board
function openWorktreeBoard(project) {
  modal('worktrees', (body, close) => {
    let board = null, busy = false;
    const head = el('div', 'wt-board-head'), banners = el('div', 'wt-banners'), table = el('div', 'wt-table'), row = el('div', 'row');
    const settings = el('button', 'btn', 'Settings'), add = el('button', 'btn sig', 'New worktree');
    settings.onclick = () => worktreeSettings(project);
    add.onclick = () => promptWorktree(project, 'new');
    row.append(settings, add);
    body.append(head, banners, table, row);
    const draw = () => {
      const items = board.items, total = items.reduce((n, w) => n + (w.size || 0), 0);
      head.replaceChildren(el('b', '', project.label), el('span', '', `${items.length} worktree${items.length === 1 ? '' : 's'} · ${fmtSize(total)} · compared with ${board.base}`));
      banners.replaceChildren();
      if (board.tidy.length) {
        const b = el('div', 'wt-banner info'), p = el('p'), go = el('button', 'btn', `Clean up ${board.tidy.length}`);
        const free = items.filter((w) => board.tidy.includes(w.path)).reduce((n, w) => n + (w.size || 0), 0);
        p.append(el('b', '', `${board.tidy.length} worktree${board.tidy.length === 1 ? ' is' : 's are'} done`), document.createTextNode(` (merged or never used, idle, nothing unsaved). Removing frees ${fmtSize(free)}; branches are kept.`));
        go.onclick = async () => {
          if (busy) return; busy = true; go.disabled = true;
          let n = 0;
          for (const dir of board.tidy) { try { await synapse.worktree.remove({ repo: project.path, dir, force: true }); n++; } catch (e) { toast(e.message, true); } }
          busy = false; toast(`${n} worktree${n === 1 ? '' : 's'} removed; branches kept.`); await refresh(); load();
        };
        b.append(p, go); banners.append(b);
      }
      for (const o of board.overlaps) {
        const b = el('div', 'wt-banner warn'), p = el('p');
        p.append(el('b', '', 'Overlap: '), el('code', '', o.files.slice(0, 3).join(', ') + (o.files.length > 3 ? ` +${o.files.length - 3}` : '')), document.createTextNode(` ${o.files.length === 1 ? 'is' : 'are'} changed in `), el('b', '', o.a), document.createTextNode(' and '), el('b', '', o.b), document.createTextNode('. Merging both will conflict.'));
        b.append(p); banners.append(b);
      }
      // auto clean up: the same policy as Settings > Cleanup, for every project
      const gc = board.gc || {};
      const auto = el('div', 'wt-auto');
      const sw = (label, on, save) => { const l = el('label', 'wt-auto-sw'), c = el('input'); c.type = 'checkbox'; c.checked = on; c.onchange = () => save(c.checked); l.append(c, el('span', '', label)); return l; };
      const saveGc = async (patch) => { try { const out = await synapse.settings.set({ worktreeGc: { ...gc, ...patch } }); board.gc = { ...out.worktreeGc, last: gc.last }; toast(out.worktreeGc.finished || out.worktreeGc.after ? 'Auto clean up is on' : 'Auto clean up is off'); draw(); } catch (e) { toast(e.message, true); } };
      const unused = el('select', 'wt-auto-sel');
      for (const [v, t] of [[0, 'never'], [3 * 864e5, '3 days'], [7 * 864e5, '1 week'], [14 * 864e5, '2 weeks'], [30 * 864e5, '30 days']]) { const o = el('option', '', t); o.value = String(v); unused.append(o); }
      unused.value = [0, 3, 7, 14, 30].map((d) => String(d * 864e5)).includes(String(gc.after)) ? String(gc.after) : '0';
      unused.onchange = () => saveGc({ after: Number(unused.value) });
      const unusedL = el('label', 'wt-auto-sw'); unusedL.append(el('span', '', 'Also when unused for'), unused);
      const runNow = el('button', 'wt-btn', 'Run now'); runNow.disabled = !gc.finished && !gc.after;
      runNow.onclick = async () => { runNow.disabled = true; runNow.textContent = 'Cleaning…'; try { const last = await synapse.gc.run(); const ok = last.results.filter((r) => !r.error); toast(ok.length ? `Cleaned up ${ok.length}: ${ok.map((r) => r.label).join(', ')}` : 'Nothing was due'); await refresh(); } catch (e) { toast(e.message, true); } load(); };
      const lastRun = el('span', 'wt-auto-last', gc.last ? `last run ${ago(gc.last.at)} ago` : '');
      auto.append(el('b', '', 'Auto clean up'), sw('Done worktrees (merged or never used, a day idle)', !!gc.finished, (on) => saveGc({ finished: on })), unusedL, lastRun, runNow);
      banners.append(auto);
      const rows = items.map((w) => {
        const r = el('div', 'wt-row' + (w.home ? ' home' : ''));
        const name = el('div', 'wt-name'); name.append(el('b', '', w.home ? (w.branch || 'main checkout') : (w.branch || w.label)), el('small', '', `\u200e${w.path.replace(/^\/Users\/[^/]+/, '~')}\u200e`));
        const who = el('div', 'wt-who');
        const working = w.agents.find((a) => a.working), any = w.agents[0];
        if (any) { who.append(el('span', `wt-av ${any.kind || ''}`, (any.kind || '?')[0].toUpperCase()), el('span', '', any.name || any.kind)); if (working) who.append(el('span', 'wt-live', '')); }
        else who.append(el('span', 'wt-muted', w.lastCommit ? `idle ${ago(w.lastCommit)}` : '–'));
        const st = el('div', 'wt-chips');
        if (w.missing) st.append(wtChip('folder missing', 'bad'));
        else {
          st.append(w.changed ? wtChip(`${w.changed} changed`, 'warn') : wtChip('clean', 'ok'));
          if (w.unpushed && !w.home && !w.merged) st.append(wtChip(`${w.unpushed} not pushed`, 'bad'));
          if (w.merged) st.append(w.kept ? wtChip('merged · kept working', 'plain') : w.changed ? wtChip('merged · changed since', 'plain') : wtChip('merged', 'merged'));
          if (w.fresh && !w.changed && !w.home) st.append(wtChip('never used', 'plain'));
          if (w.home) st.append(wtChip('main checkout', 'plain'));
          const pr = prStatuses.get(w.path); if (pr?.number) st.append(wtChip(`PR #${pr.number}${pr.state ? ` ${String(pr.state).toLowerCase()}` : ''}`, 'info'));
        }
        const vs = el('div', 'wt-num', w.home ? (w.behind ? `↓ ${w.behind}` : '') : `↑ ${w.ahead} ↓ ${w.behind}`);
        const port = el('div', 'wt-num', w.port ? String(w.port) : ''), size = el('div', 'wt-num', fmtSize(w.size));
        const acts = el('div', 'wt-acts');
        if (!w.home && !w.missing) {
          if (w.behind && !w.merged) {
            const up = el('button', 'wt-btn', 'Catch up'); up.title = `Rebase onto ${board.base}; changes not committed come along`;
            up.disabled = !!working;
            up.onclick = async () => { up.disabled = true; up.textContent = 'Catching up…'; try { const res = await synapse.worktree.catchUp(project.path, w.path); toast(res.ok ? `${w.branch} is up to date with ${board.base}` : res.error, !res.ok); } catch (e) { toast(e.message, true); } load(); };
            acts.append(up);
          }
          if (w.merged && (w.kept || !w.changed)) { // with changes since, it is not shown as merged anyway
            const kb = el('button', 'wt-btn', w.kept ? 'Show merged' : 'Keep working'); kb.title = w.kept ? 'Mark it merged again in the sidebar' : 'Hide the merged mark here and in the sidebar while you keep working in it';
            kb.onclick = async () => { kb.disabled = true; try { await synapse.worktree.keep(w.path, !w.kept); workspacePost?.({ type: 'synapse:merged-changed' }); } catch (e) { toast(e.message, true); } load(); };
            acts.append(kb);
          }
          const op = el('button', 'wt-btn', 'Open'); op.onclick = () => { close(); openWorktreeDir(project, w.path); };
          const rm = el('button', 'wt-btn', 'Remove'); rm.disabled = !!working; if (working) rm.title = `${working.name || 'An agent'} is working here`;
          rm.onclick = () => removeWorktreeWithReport(project, w, () => openWorktreeBoard(project));
          acts.append(op, rm);
        } else if (!w.home) { const pr = el('button', 'wt-btn', 'Forget'); pr.onclick = () => removeWorktreeWithReport(project, w, () => openWorktreeBoard(project)); acts.append(pr); }
        r.append(name, who, st, vs, port, size, acts);
        return r;
      });
      const h = el('div', 'wt-row wt-th'); for (const t of ['Branch', 'Agent', 'Status', `vs ${board.base.split('/').pop()}`, 'Port', 'Size', '']) h.append(el('div', '', t));
      table.replaceChildren(h, ...rows);
    };
    const load = async () => {
      if (!board) table.replaceChildren(el('div', 'hint', 'Reading worktrees…'));
      try { board = await synapse.worktree.board(project.path); if (!$('#modal').hidden && body.contains(table)) draw(); }
      catch (e) { table.replaceChildren(el('div', 'hint err', e.message)); }
    };
    load();
  });
}

// letters, digits and . _ - /, never two dots or slashes in a row, no leading - . or /
const branchName = (v) => v.replace(/\s+/g, '-').replace(/[^\w./-]/g, '').replace(/\.{2,}/g, '.').replace(/\/{2,}/g, '/').replace(/^[-./]+/, '');
function promptWorktree(project, start = 'existing', { forNew = false } = {}) {
  modal('open branch or worktree', (body, close) => {
    const setupBox = el('div', 'wt-setup'); let chosen = () => ({});
    setupChoices(project, setupBox).then((f) => { chosen = f; });
    const seg = el('div', 'seg'), inp = el('input'), list = el('div', 'lib branch-list');
    const hint = el('div', 'hint'), row = el('div', 'row');
    const fetch = el('button', 'btn', 'Fetch remotes'), go = el('button', 'btn sig', 'Create branch');
    // where a new branch starts: any remote branch (the remote's default one first picked), a local branch, or HEAD
    // the native select keeps the value (and the tests' hook); people use the searchable picker drawn over it
    const from = el('div', 'branch-from'), fromSel = el('select'), fromBtn = el('button', 'from-pick'), fromPop = el('div', 'from-pop');
    const fromFind = el('input', 'from-find'), fromList = el('div', 'from-list');
    fromSel.setAttribute('aria-label', 'Create the branch from'); fromSel.hidden = true; fromSel.tabIndex = -1;
    fromBtn.type = 'button'; fromBtn.setAttribute('aria-haspopup', 'listbox'); fromBtn.setAttribute('aria-expanded', 'false');
    fromFind.type = 'search'; fromFind.placeholder = 'Search branches'; fromFind.setAttribute('aria-label', 'Search branches to start from');
    fromList.setAttribute('role', 'listbox'); fromPop.hidden = true; fromPop.append(fromFind, fromList);
    from.append(el('span', 'from-k', 'From'), fromBtn, fromSel, fromPop);
    let fromItems = [], fromAt = 0;
    const kindOf = (v) => (!v ? 'HEAD' : [...fromSel.querySelectorAll('optgroup')].find((g) => [...g.children].some((o) => o.value === v))?.label || 'local');
    const chevron = () => { const c = el('span', 'from-chev'); c.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg>'; return c; };
    const showFrom = () => { const v = fromSel.value; fromBtn.replaceChildren(gitIcon(kindOf(v) === 'remote' ? 'remote' : 'branch'), el('span', 'k', v || 'current HEAD'), el('span', 'c', kindOf(v) === 'HEAD' ? '' : kindOf(v)), chevron()); };
    const drawFrom = () => {
      const q = fromFind.value.trim().toLowerCase();
      fromItems = [...fromSel.options].filter((o) => !q || o.textContent.toLowerCase().includes(q)).map((o) => ({ value: o.value, label: o.textContent, group: o.parentElement.tagName === 'OPTGROUP' ? o.parentElement.label : '' }));
      fromAt = Math.max(0, Math.min(fromAt, fromItems.length - 1));
      fromList.replaceChildren();
      let last = null;
      fromItems.forEach((it, i) => {
        if (it.group !== last) { last = it.group; if (it.group) fromList.append(el('div', 'from-group', it.group === 'remote' ? 'Remote' : 'Local')); else fromList.append(el('div', 'from-rule')); }
        const b = el('button', 'from-item' + (i === fromAt ? ' sel' : '') + (it.value === fromSel.value ? ' on' : ''));
        b.type = 'button'; b.setAttribute('role', 'option'); b.setAttribute('aria-selected', String(it.value === fromSel.value));
        b.append(gitIcon(it.group === 'remote' ? 'remote' : 'branch'), el('span', 'k', it.label));
        if (it.value === fromSel.value) { const t = el('span', 'tick'); t.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5 10 17l9-10"/></svg>'; b.append(t); }
        b.onmousedown = (e) => e.preventDefault();
        b.onclick = () => chooseFrom(it.value);
        fromList.append(b);
      });
      if (!fromItems.length) fromList.append(el('div', 'from-empty', 'No branch matches.'));
    };
    const openFrom = (open) => {
      fromPop.hidden = !open; fromBtn.setAttribute('aria-expanded', String(open)); from.classList.toggle('open', open);
      if (open) { fromFind.value = ''; fromAt = Math.max(0, [...fromSel.options].findIndex((o) => o.value === fromSel.value)); drawFrom(); fromFind.focus(); fromList.querySelector('.sel')?.scrollIntoView({ block: 'nearest' }); }
    };
    const chooseFrom = (v) => { fromSel.value = v; fromSel.dispatchEvent(new Event('change')); openFrom(false); };
    fromBtn.onclick = () => openFrom(fromPop.hidden);
    fromFind.oninput = () => { fromAt = 0; drawFrom(); };
    fromFind.onkeydown = (e) => {
      e.stopPropagation();
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && fromItems.length) { e.preventDefault(); fromAt = (fromAt + (e.key === 'ArrowDown' ? 1 : fromItems.length - 1)) % fromItems.length; drawFrom(); fromList.querySelector('.sel')?.scrollIntoView({ block: 'nearest' }); }
      if (e.key === 'Enter') { e.preventDefault(); if (fromItems[fromAt]) chooseFrom(fromItems[fromAt].value); }
      if (e.key === 'Escape') { e.preventDefault(); openFrom(false); inp.focus(); }
    };
    fromFind.onblur = () => setTimeout(() => { if (!from.contains(document.activeElement)) openFrom(false); }, 0);
    let base = null;
    inp.setAttribute('aria-label', 'Search branches and worktrees');
    let mode = start, choices = [], matches = [], sel = 0, busy = false, generation = 0;
    const alive = () => body.contains(inp) && !$('#modal').hidden;
    const fail = (e) => { hint.textContent = e.message; hint.classList.add('err'); };
    const pick = async (choice) => {
      if (busy || choice?.missing) return;
      busy = true; go.disabled = fetch.disabled = inp.disabled = true;
      try {
        const dir = choice ? await synapse.worktree.open({ repo: project.path, choice }) : await synapse.worktree.add({ repo: project.path, name: inp.value.trim(), base: fromSel.value });
        if (!choice) { const what = chosen(); if (alive()) close(); await refresh(); M.open.add(project.key); return setupWorktreeThenOpen(project, dir, what, forNew); }
        if (choice?.pr) prStatuses.set(dir, choice.pr);
        if (alive()) close(); await refresh(); M.open.add(project.key);
        // already open there: its agent, rather than a shell (a shell's only view is its terminal)
        const here = M.slots.filter(s => s.worktree === dir), agent = here.find(s => top(s)?.kind !== 'shell');
        if (agent || (here[0] && openWith() !== 'new')) selectSession(agent || here[0]); else await openIn(dir);
      } catch (e) { fail(e); }
      finally { busy = false; go.disabled = fetch.disabled = inp.disabled = false; }
    };
    const draw = () => {
      list.replaceChildren();
      const query = inp.value.trim().toLowerCase();
      matches = choices.filter(w => [w.name, w.label, w.path].some(v => v?.toLowerCase().includes(query)));
      sel = Math.min(sel, Math.max(0, matches.length - 1));
      if (!matches.length) list.appendChild(el('div', 'hint', 'No matching branches or worktrees.'));
      matches.forEach((w, i) => {
        const option = el('div', 'branch-option' + (i === sel ? ' sel' : ''));
        const open = el('button', 'opt branch-open'); open.disabled = !!w.missing;
        const type = w.kind === 'worktree' ? (w.home ? 'repository' : 'worktree') : w.kind;
        open.append(gitIcon(w.kind), el('span', 'k', w.label), el('span', 'c', `${type}${w.added ? ' · open' : ''}${w.locked ? ' · locked' : ''}${w.missing ? ' · missing' : ''}`));
        open.title = w.path || w.ref;
        if (w.pr) open.appendChild(prBadge(w.pr));
        open.onclick = () => pick(w);
        option.appendChild(open);
        if (w.kind === 'worktree' && !w.home) option.appendChild(deleteWorktreeButton(project, w, () => promptWorktree(project)));
        list.appendChild(option);
      });
    };
    const fillFrom = () => {
      const keep = fromSel.value || base || '';
      const group = (label, names) => {
        if (!names.length) return null;
        const g = document.createElement('optgroup'); g.label = label;
        for (const n of names) { const o = document.createElement('option'); o.value = n; o.textContent = n; g.appendChild(o); }
        return g;
      };
      const uniq = (xs) => [...new Set(xs)].sort((a, b) => (b === base) - (a === base) || a.localeCompare(b)); // the remote's default branch first
      const remote = uniq(choices.filter(w => w.kind === 'remote').map(w => w.name));
      const local = uniq(choices.filter(w => w.kind === 'local' || (w.kind === 'worktree' && w.branch)).map(w => w.kind === 'local' ? w.name : w.branch));
      const head = document.createElement('option'); head.value = ''; head.textContent = 'current HEAD';
      fromSel.replaceChildren(...[group('remote', remote), group('local', local), head].filter(Boolean));
      fromSel.value = [...fromSel.options].some(o => o.value === keep) ? keep : '';
      showFrom();
      if (mode === 'new') hint.textContent = `Create a branch and worktree from ${fromSel.value || 'the current HEAD'}.`;
    };
    fromSel.onchange = () => { showFrom(); if (mode === 'new') { hint.textContent = `Create a branch and worktree from ${fromSel.value || 'the current HEAD'}.`; hint.classList.remove('err'); } inp.focus(); };
    const load = async () => {
      const request = ++generation;
      try {
        const [loaded, start] = await Promise.all([synapse.worktree.list(project.path), base === null ? synapse.worktree.base(project.path).catch(() => '') : base]);
        if (!alive() || request !== generation) return;
        if (base === null) base = start || '';
        choices = loaded; draw(); fillFrom();
        if (mode === 'existing') { hint.textContent = '↑↓ and Enter to open. Fetch remotes to see new remote branches.'; hint.classList.remove('err'); }
        const result = await synapse.worktree.prs(project.path, loaded);
        if (!alive() || request !== generation) return;
        choices.forEach((w, i) => { w.pr = result.statuses[i]; if (w.path) prStatuses.set(w.path, w.pr); });
        draw(); render();
        if (result.error && mode === 'existing') hint.textContent = result.error;
      } catch (e) { if (alive()) fail(e); }
    };
    const set = (value) => {
      if (busy) return;
      mode = value; inp.value = ''; sel = 0; openFrom(false);
      for (const b of seg.children) b.classList.toggle('on', b.dataset.mode === mode);
      list.hidden = mode !== 'existing'; from.hidden = go.hidden = setupBox.hidden = mode !== 'new';
      inp.placeholder = mode === 'existing' ? 'Search local, remote, and worktrees…' : 'New branch name';
      inp.setAttribute('aria-label', mode === 'existing' ? 'Search branches and worktrees' : 'New branch name');
      hint.textContent = mode === 'existing' ? '↑↓ and Enter to open. Fetch remotes to see new remote branches.' : `Create a branch and worktree from ${fromSel.value || 'the current HEAD'}.`;
      hint.classList.remove('err'); draw(); inp.focus();
    };
    for (const [value, label] of [['existing', 'Existing'], ['new', 'New branch']]) {
      const b = el('button', '', label); b.dataset.mode = value; b.prepend(gitIcon(value === 'new' ? 'plus' : 'list')); b.onclick = () => set(value); seg.appendChild(b);
    }
    fetch.onclick = async () => {
      if (busy) return;
      busy = true; fetch.disabled = true; hint.textContent = 'Fetching remotes…';
      try { await synapse.worktree.fetch(project.path); await load(); } catch (e) { fail(e); }
      finally { busy = false; fetch.disabled = false; }
    };
    go.onclick = () => { if (inp.value.trim()) pick(); };
    inp.oninput = () => {
      // a new branch name takes only what git accepts: a space becomes -, anything else is dropped as it is typed
      if (mode === 'new') {
        const at = inp.selectionStart, clean = branchName(inp.value);
        if (clean !== inp.value) { const cut = inp.value.length - clean.length; inp.value = clean; inp.selectionStart = inp.selectionEnd = Math.max(0, at - cut); }
      }
      sel = 0; draw();
    };
    inp.onkeydown = (e) => {
      if (busy) return;
      if (mode === 'existing' && ['ArrowDown', 'ArrowUp'].includes(e.key) && matches.length) {
        e.preventDefault(); sel = (sel + (e.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length;
        draw(); list.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
      }
      if (e.key === 'Enter') { e.preventDefault(); if (mode === 'new') go.click(); else if (matches[sel]) pick(matches[sel]); }
      if (e.key === 'Escape') close();
    };
    const all = el('button', 'btn', 'All worktrees'); all.onclick = () => openWorktreeBoard(project);
    row.append(all, fetch, go); body.append(seg, inp, from, setupBox, list, hint, row); set(mode);
    hint.textContent = 'Loading branches and worktrees…';
    // modal() makes the dialog visible after this callback.
    queueMicrotask(load);
  });
}
function promptFork(s = focusedSlot(), t = top(s)) {
  if (!t) return toast('no session to fork', true);
  const send = M.autoSendFork ? 'it is sent right away' : 'it waits in the child\'s prompt for you to send';
  promptText('⑂ fork', `a child of "${t.title}" with its full context · ${send} · ⇧↵ newline`, 'what do you want to dig into?', (q) => { if (fanOpen) closeFan(); fork(q, { parentPty: t.pty }); }, { multiline: true });
}
// Add a workspace by cloning, opening a folder, creating a repo, or choosing from the library.
const WS_MODES = {
  clone: { label: 'Clone', hint: 'Clones into ~/.synapse/workspaces. GitHub, GitLab or any git URL.', placeholder: 'https://github.com/owner/repo' },
  open: { label: 'Open folder', hint: 'Any repo, worktree or folder on this Mac. Enter adds a typed path.', placeholder: '~/code/repo' },
  new: { label: 'New', hint: 'Makes ~/.synapse/workspaces/<name> as a new git repo.', placeholder: 'my-project' },
  library: { label: 'Library', hint: 'Your workspaces and any folder on this Mac. ↑↓ and Enter.', placeholder: 'Search your workspaces and folders' },
};
let onCloneLine = null;
synapse.project.onCloneProgress((line) => onCloneLine?.(line));
// "+ workspace": select the library when it has entries, else clone.
async function promptProject(mode) {
  const home = M.home || '';
  let lib = [];
  try { lib = await synapse.project.library(); } catch {}
  mode ||= lib.length ? 'library' : 'clone';
  modal('add workspace', (body, close) => {
    const seg = el('div', 'seg');
    const list = el('div', 'lib');
    const inp = el('input');
    const hint = el('div', 'hint');
    const row = el('div', 'row');
    const browse = el('button', 'btn', 'Choose folder…');
    const go = el('button', 'btn sig');
    let busy = false, sel = 0, matches = lib;
    // folders anywhere in your home folder that match (asked as you type), under your library's own matches
    let found = [], findTimer = null, findSeq = 0;
    const findFolders = (query) => {
      clearTimeout(findTimer);
      const seq = ++findSeq;
      if (!query) { found = []; return; }
      findTimer = setTimeout(async () => {
        let res = []; try { res = await synapse.project.find(query); } catch {}
        if (seq !== findSeq || mode !== 'library') return;
        const known = new Set(lib.map((w) => w.path));
        found = res.filter((f) => !known.has(f.path)).map((f) => ({ path: f.path, name: f.name, label: f.name, added: f.added, git: f.git, found: true }));
        renderLib();
      }, 120);
    };
    const done = async (dir) => {
      onCloneLine = null; close(); await refresh();
      const wt = worktreeOf(dir); if (wt) M.open.add(wt.project.key);
      toast(`workspace ${dir.split('/').pop()} added`); openIn(dir);
    };
    // a library entry: add it, or go to it if it is already in the sidebar
    const pick = async (w) => {
      if (busy) return;
      if (!w.added) {
        busy = true;
        try { await done(await synapse.project.add(w.path)); } catch (e) { busy = false; hint.textContent = e.message; hint.classList.add('err'); }
        return;
      }
      close();
      const wt = worktreeOf(w.path); if (wt) M.open.add(wt.project.key);
      const first = M.slots.find((x) => x.worktree === w.path);
      if (first) selectSession(first); else pickProfile(w.path);
    };
    const renderLib = () => {
      list.replaceChildren();
      const query = inp.value.trim().toLowerCase();
      matches = [...lib.filter((w) => [w.label, w.name, w.path].some((v) => v?.toLowerCase().includes(query))), ...(query ? found : [])];
      if (!matches.length) return list.appendChild(el('div', 'hint', query ? 'No matching workspaces or folders.' : lib.length ? 'No matching workspaces.' : 'nothing here yet. clone or create a repo, or add a folder: it gets linked here'));
      matches.forEach((w, i) => {
        if (w.found && !matches[i - 1]?.found) list.appendChild(el('div', 'lib-head', 'On this Mac'));
        const o = el('div', 'opt' + (i === sel ? ' sel' : ''));
        const shown = home && w.path.startsWith(home) ? `~${w.path.slice(home.length)}` : w.path;
        o.append(projectBadge(w.path, w.label || w.name), el('span', 'k', w.label || w.name), el('span', 'c', shown));
        if (w.added) o.append(el('span', 'tag', 'In sidebar'));
        o.title = w.added ? 'already in the sidebar: click to go there' : w.path;
        o.onclick = () => pick(w);
        list.appendChild(o);
      });
    };
    const cycle = (back) => { const ks = Object.keys(WS_MODES); set(ks[(ks.indexOf(mode) + (back ? ks.length - 1 : 1)) % ks.length]); };
    const set = (m) => {
      mode = m;
      for (const b of seg.children) b.classList.toggle('on', b.dataset.m === m);
      const isLib = m === 'library';
      row.hidden = isLib; list.hidden = !isLib;
      inp.type = isLib ? 'search' : 'text';
      inp.setAttribute('aria-label', isLib ? 'Search library' : WS_MODES[m].label);
      inp.value = ''; inp.placeholder = WS_MODES[m].placeholder; hint.textContent = WS_MODES[m].hint; hint.classList.remove('err');
      go.textContent = { clone: 'Clone', open: 'Add', new: 'Create' }[m] || '';
      browse.hidden = m !== 'open';
      if (isLib) { sel = 0; renderLib(); }
      inp.focus();
    };
    for (const m of Object.keys(WS_MODES)) {
      const b = el('button', '', WS_MODES[m].label); b.dataset.m = m; b.prepend(gitIcon({ clone: 'clone', open: 'folder', new: 'plus', library: 'library' }[m]));
      b.onclick = () => !busy && set(m);
      seg.appendChild(b);
    }
    onCloneLine = (line) => { if (busy) hint.textContent = line; };
    const submit = async () => {
      const v = inp.value.trim();
      if (busy || !v) return;
      busy = true; go.disabled = inp.disabled = true;
      hint.classList.remove('err'); if (mode === 'clone') hint.textContent = 'cloning…';
      try { await done(await (mode === 'clone' ? synapse.project.clone(v) : mode === 'new' ? synapse.project.create(v) : synapse.project.add(v))); }
      catch (e) { busy = false; go.disabled = inp.disabled = false; hint.textContent = e.message; hint.classList.add('err'); inp.focus(); }
    };
    browse.onclick = async () => {
      try { const dir = await synapse.project.pick(); if (dir) await done(dir); } catch (e) { hint.textContent = e.message; hint.classList.add('err'); }
    };
    go.onclick = submit;
    inp.oninput = () => { if (mode === 'library') { sel = 0; findFolders(inp.value.trim()); renderLib(); list.scrollTop = 0; } };
    list.tabIndex = 0;
    inp.onkeydown = list.onkeydown = (e) => {
      if (mode === 'library') {
        if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && matches.length) {
          e.preventDefault(); sel = (sel + (e.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length;
          renderLib(); list.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
        }
        if (e.key === 'Enter' && matches[sel]) { e.preventDefault(); pick(matches[sel]); }
      } else if (e.key === 'Enter') submit();
      if (e.key === 'Escape' && !busy) { onCloneLine = null; close(); }
      if (e.key === 'Tab' && !busy) { e.preventDefault(); cycle(e.shiftKey); }
    };
    row.append(browse, go);
    body.append(seg, inp, list, hint, row);
    set(mode);
  });
}

// ---------------------------------------------------------------- past chats
// Claude Code, Codex and Antigravity chats from before Synapse. Importing links each CLI's session folder into ~/.synapse/history
// (app/history.mjs); the list reads them through it, and a pick resumes the chat in its own folder.
function importRows({ browse = false, remove = false } = {}) {
  const box = el('div', 'imports');
  const draw = (list) => {
    box.replaceChildren();
    for (const src of list) {
      const row = el('div', 'import' + (src.soon ? ' soon' : ''));
      row.append(logo(src.kind), el('span', 'k', src.label));
      if (src.soon) { row.append(el('span', 'c', 'coming soon')); box.append(row); continue; }
      row.append(el('span', 'c', src.found ? `${src.found} chat${src.found === 1 ? '' : 's'}` : 'none found'));
      const b = el('button', 'btn' + (src.imported ? '' : ' sig'), src.imported ? (remove ? 'unlink' : 'imported ✓') : 'import');
      b.disabled = !src.found || (src.imported && !remove);
      b.title = src.imported ? `linked from ${src.dir}${remove ? ': unlinking leaves the chats where they are' : ''}` : `links ${src.dir} into ~/.synapse/history`;
      b.onclick = async () => {
        b.disabled = true;
        try { draw(await (src.imported ? synapse.history.remove(src.kind) : synapse.history.import(src.kind))); if (!src.imported) toast(`${src.label} chats imported · ⇧⌘H opens them`); }
        catch (e) { b.disabled = false; toast(e.message, true); }
      };
      row.append(b);
      box.append(row);
    }
    if (browse && list.some((x) => x.imported)) {
      const go = el('button', 'btn', 'see my chats');
      go.onclick = () => { endOnboarding(false); openPastChats(); };
      box.append(go);
    }
  };
  box.append(el('div', 'hint', 'looking for chats…'));
  synapse.history.sources().then(draw, (e) => { box.replaceChildren(el('div', 'hint err', e.message)); });
  return box;
}

const ago = (t) => { const m = (Date.now() - t) / 60000; return m < 60 ? `${Math.max(1, Math.round(m))}m` : m < 1440 ? `${Math.round(m / 60)}h` : m < 43200 ? `${Math.round(m / 1440)}d` : new Date(t).toLocaleDateString(); };
function openPastChats() {
  modal('past chats', (body, close) => {
    const inp = el('input'), list = el('div', 'lib past-list'), hint = el('div', 'hint', 'reading your chats…');
    inp.type = 'search'; inp.placeholder = 'Search chats by what you asked or the folder…'; inp.setAttribute('aria-label', 'Search past chats');
    let all = [], matches = [], sel = 0;
    const home = M.home || '';
    const shown = (p) => (home && p.startsWith(home) ? `~${p.slice(home.length)}` : p);
    const draw = () => {
      list.replaceChildren();
      const q = inp.value.trim().toLowerCase();
      matches = (q ? all.filter((c) => c.title.toLowerCase().includes(q) || c.cwd.toLowerCase().includes(q)) : all).slice(0, 300);
      matches.forEach((c, i) => {
        const o = el('div', 'opt' + (i === sel ? ' sel' : '') + (c.missing ? ' gone' : ''));
        o.append(logo(c.kind), el('span', 'k', c.title), el('span', 'c', `\u200e${shown(c.cwd)}\u200e`), el('span', 'ago', ago(c.updatedAt))); // the marks keep the folder in order while it cuts from the left
        o.title = c.missing ? `${c.cwd} no longer exists` : `resume in ${c.cwd}`;
        o.onclick = () => pick(c);
        list.appendChild(o);
      });
      if (!matches.length && all.length) list.appendChild(el('div', 'hint', 'No matching chats.'));
    };
    const pick = async (c) => {
      if (c.missing) { hint.textContent = `${shown(c.cwd)} is gone, so this chat can't run there anymore.`; hint.classList.add('err'); return; }
      close();
      await resumeChat(c);
    };
    inp.oninput = () => { sel = 0; draw(); list.scrollTop = 0; };
    inp.onkeydown = (e) => {
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && matches.length) {
        e.preventDefault(); sel = (sel + (e.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length;
        draw(); list.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
      }
      if (e.key === 'Enter' && matches[sel]) { e.preventDefault(); pick(matches[sel]); }
      if (e.key === 'Escape') close();
    };
    body.append(inp, list, hint);
    synapse.history.past().then((chats) => {
      all = chats;
      if (!all.length) {
        hint.textContent = 'No chats imported yet. Import them here:';
        body.append(importRows());
        return;
      }
      hint.textContent = `${all.length} chats · ↑↓ enter resumes one in its folder · import more in Settings`;
      draw();
    }, (e) => { hint.textContent = e.message; hint.classList.add('err'); });
  });
}
// a past chat comes back as a tab in its own folder: that folder becomes a workspace if it is not one yet
async function resumeChat(c) {
  try {
    let wt = M.projects.flatMap((p) => p.worktrees).filter((w) => c.cwd === w.path || c.cwd.startsWith(`${w.path}/`)).sort((a, b) => b.path.length - a.path.length)[0]?.path;
    if (!wt) { wt = await synapse.project.add(c.cwd); await refresh(); }
    await newSlot(wt, c.kind, null, null, { resume: { synapseId: c.id, transcript: c.transcript }, cwd: c.cwd, title: c.title.slice(0, 40) });
  } catch (e) { toast(e.message, true); }
}

// ---------------------------------------------------------------- right-click menus
// items: { label, run, danger, sub: [items] } or '-' for a rule. Escape, a click elsewhere or losing focus closes it.
let menuEl = null;
function closeMenu() { menuEl?.remove(); menuEl = null; }
function contextMenu(items, x, y) {
  closeMenu();
  const m = el('div', 'menu'); menuEl = m;
  const rows = [];
  const build = (box, list, depth) => {
    for (const it of list) {
      if (it === '-') { box.appendChild(el('div', 'menu-rule')); continue; }
      const row = el('div', 'menu-item' + (it.danger ? ' danger' : '') + (it.sub ? ' has-sub' : ''));
      row.appendChild(el('span', 'menu-label', it.label));
      if (it.sub) { const sub = el('div', 'menu menu-sub'); build(sub, it.sub, depth + 1); row.appendChild(sub); }
      else row.onclick = (e) => { e.stopPropagation(); closeMenu(); it.run(); };
      if (!depth) rows.push({ row, it });
      box.appendChild(row);
    }
  };
  build(m, items, 0);
  document.body.appendChild(m);
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.max(0, Math.min(x, innerWidth - r.width - 8))}px`;
  m.style.top = `${Math.max(0, Math.min(y, innerHeight - r.height - 8))}px`;
  let sel = -1;
  const select = (i) => { rows[sel]?.row.classList.remove('sel'); sel = (i + rows.length) % rows.length; rows[sel].row.classList.add('sel'); };
  m.tabIndex = -1; m.focus();
  m.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === 'ArrowDown') select(sel + 1);
    if (e.key === 'ArrowUp') select(sel - 1);
    if (e.key === 'Enter' && rows[sel] && !rows[sel].it.sub) { closeMenu(); rows[sel].it.run(); }
    if (e.key === 'Escape') closeMenu();
  };
}
addEventListener('pointerdown', (e) => { if (menuEl && !menuEl.contains(e.target)) closeMenu(); }, true);
addEventListener('keydown', (e) => { if (menuEl && e.key === 'Escape') { e.stopImmediatePropagation(); closeMenu(); } }, true);
addEventListener('blur', closeMenu);

// destructive actions ask first; uncommitted changes in the folder make the question louder
const tilde = (p) => (M.home && p.startsWith(M.home) ? `~${p.slice(M.home.length)}` : p);
async function confirmDirty(cwd, question, action, onOk) {
  let dirty = 0;
  try { dirty = await synapse.git.dirty(cwd); } catch {}
  const text = dirty ? `${dirty} uncommitted change${dirty === 1 ? '' : 's'} in ${tilde(cwd)}. ${question}` : question;
  confirm(text, onOk, { danger: dirty ? `${action} anyway` : action });
}
// deleting a checkout: with safe deletion on, uncommitted work is committed to its branch first, so nothing to fear
async function confirmWorktreeDelete(w, question, onOk) {
  if (!M.safeDelete) return confirmDirty(w.path, question, 'Delete', onOk);
  let dirty = 0;
  try { dirty = await synapse.git.dirty(w.path); } catch {}
  const keep = dirty ? `${dirty} uncommitted change${dirty === 1 ? '' : 's'} will be committed to ${w.branch ? `branch ${w.branch}` : 'a new branch'} first, so nothing is lost. ` : '';
  confirm(`${keep}${question}`, onOk, { danger: 'Delete' });
}
const savedNote = (r) => (r?.saved && r.files ? ` · ${r.files} change${r.files === 1 ? '' : 's'} saved on ${r.branch}` : r?.created ? ` · kept on branch ${r.branch}` : '');
const slotsIn = (paths) => M.slots.filter((s) => paths.includes(s.worktree));
const closeSlots = (slots) => { for (const s of slots) { const r = root(s); if (r) closeSession(s, r.id); } };
// one session stack, with everything forked from it
function closeSlotAsk(s) {
  const t = top(s); if (!t) return;
  const working = !t.exited && statusOf(t) === 'working';
  confirmDirty(s.worktree, `Close "${t.title}"${working ? ', it is still working' : ''}?`, 'Close', () => closeSession(s, root(s).id));
}
// a checkout: git worktree remove, forced only after the uncommitted-changes question was answered
function removeWorktreeAsk(project, w) { removeWorktreeWithReport(project, w); }
// forget a checkout (or a whole project): app.json only, files and library links stay
// The GUI folds the project away first, then everything goes in one step: closing its sessions one by one and
// removing each checkout with its own redraw made the list jump several times.
async function removeFromSidebar(paths, label, key) {
  const open = slotsIn(paths);
  const go = async () => {
    const gui = key && workspaceOpen && workspaceLive;
    if (gui) { workspacePost({ type: 'synapse:project-leaving', key }); await new Promise((r) => setTimeout(r, 280)); }
    closeSlots(open);
    const failed = (await Promise.allSettled(paths.map((p) => synapse.project.remove(p)))).filter((r) => r.status === 'rejected');
    for (const r of failed) toast(r.reason?.message || String(r.reason), true);
    if (!failed.length) toast(`${label} removed from the sidebar · still in the library`);
    await refresh();
    if (gui) workspacePost({ type: 'synapse:project-left', key });
  };
  if (open.length) confirm(`${open.length} session${open.length === 1 ? '' : 's'} run in ${label}. Close them and remove it from the sidebar?`, go, { danger: 'Remove' });
  else go();
}
// an agent that may or may not be one of ours: ours close the normal way, others get SIGTERM by pid
function killAgentAsk(a) {
  const ptyId = Object.keys(M.agents).find((k) => M.agents[k].synapseId === a.id);
  const mine = ptyId && M.slots.find((s) => s.sessions.some((x) => x.pty === ptyId));
  if (mine) return closeSlotAsk(mine);
  if (!a.pid) return toast(`${a.name} has no pid to kill`, true);
  confirmDirty(a.cwd || '', `Kill ${a.name} (pid ${a.pid})? It runs outside this app.`, 'Kill', async () => {
    try { await synapse.agent.kill(a.pid); toast(`sent SIGTERM to ${a.name}`); } catch (e) { toast(e.message, true); }
  });
}
const agentMenu = (worktreePath) => profileOrder().map((k) => ({ label: M.profiles[k].label || k, run: () => newSlot(worktreePath, k) }));
// Which Chrome profile a workspace's agents use (Claude in Chrome, Codex's Chrome plugin): a submenu with the
// profiles Chrome has, or "agents choose". The prompt hook tells every agent working there (browsers.mjs).
async function browserItem(p) {
  const folder = p.worktrees[0]?.path || p.path;
  if (!folder) return null;
  let r;
  try { r = await synapse.browser.list([folder]); } catch { return null; }
  if (!r.profiles.length) return null;
  const cur = r.chosen[folder], name = (dir) => r.profiles.find((x) => x.dir === dir)?.name || dir;
  const pick = async (dir) => {
    try { await synapse.browser.set(folder, dir); toast(dir ? `${p.label}: agents use the ${name(dir)} Chrome profile` : `${p.label}: agents pick the browser`); }
    catch (err) { toast(err.message, true); }
  };
  const tags = (x) => [x.email, x.claude ? null : 'no Claude extension', x.codex ? null : 'no Codex extension'].filter(Boolean).join(' · ');
  return { label: cur ? `Browser: ${name(cur)}` : 'Browser', sub: [
    { label: `${cur ? '' : '✓ '}Agents choose`, run: () => pick(null) }, '-',
    ...r.profiles.map((x) => ({ label: `${x.dir === cur ? '✓ ' : ''}${x.name}${tags(x) ? `  (${tags(x)})` : ''}`, run: () => pick(x.dir) })),
    ...(cur ? ['-', { label: `Open ${name(cur)} in Chrome`, run: () => synapse.browser.open(cur).catch((err) => toast(err.message, true)) }] : []),
  ] };
}
// the sidebar: project tab, checkout row, session row, or the empty pane
$('.side').addEventListener('contextmenu', async (e) => {
  e.preventDefault();
  const slotRow = e.target.closest('.slot'), wtRow = e.target.closest('.wt'), projBox = e.target.closest('.proj');
  const p = projBox && M.projects.find((x) => x.key === projBox.dataset.key);
  const w = p && wtRow && p.worktrees.find((x) => x.path === wtRow.dataset.path);
  const s = slotRow && slot(Number(slotRow.dataset.slot));
  const items = [];
  if (s && w) {
    if (top(s)) items.push(...sessionActions(s, top(s)));
    items.push('-', { label: 'Close session', danger: true, run: () => closeSlotAsk(s) });
  } else if (w) {
    items.push({ label: 'New agent', sub: agentMenu(w.path) }, { label: 'New worktree', run: () => promptWorktree(p) }, { label: 'Worktrees…', run: () => openWorktreeBoard(p) }, revealItem(w.path));
    const b = await browserItem(p);
    items.push(...(b ? [b] : []), '-');
    items.push(w.protected
      ? { label: 'Unprotect', run: () => protectFolder(w, false) }
      : { label: 'Protect (read only)', run: () => protectFolder(w, true) });
    if (!(w.home ?? w.path === p.path)) items.push({ label: 'Remove worktree', danger: true, run: () => removeWorktreeAsk(p, w) });
    items.push({ label: 'Remove from sidebar', run: () => removeFromSidebar([w.path], w.name) });
  } else if (p) {
    const first = p.worktrees[0]?.path;
    if (first) items.push({ label: 'New agent', sub: agentMenu(first) });
    const b = await browserItem(p);
    items.push({ label: 'New worktree', run: () => promptWorktree(p) }, { label: 'Worktrees…', run: () => openWorktreeBoard(p) }, revealItem(p.path), ...(b ? [b] : []), '-', { label: 'Remove from sidebar', run: () => removeFromSidebar(p.worktrees.map((x) => x.path), p.label, p.key) });
  } else {
    items.push({ label: 'New workspace', run: () => promptProject() });
  }
  contextMenu(items, e.clientX, e.clientY);
});

// Protect a folder: its agents only read and pull, and make a new branch in a worktree of its own to change code
// (hook.mjs tells Claude and Codex, and stops Claude's edits there). New worktrees of the repo open in the sidebar.
async function protectFolder(w, on) {
  try {
    await synapse.project.protect(w.path, on);
    await refresh();
    toast(on ? `${w.name} is read only for agents · they make a worktree to change code` : `${w.name} is no longer protected`);
  } catch (e) { toast(e.message, true); }
}
synapse.project.onWorktreeOpened(({ path: dir, branch }) => { refresh(); toast(`opened worktree ${branch || dir.split('/').pop()} in the sidebar`); });

// ---------------------------------------------------------------- settings
const SHORTCUTS = [
  ['layout', [['⌘B', 'toggle sidebar'], ['⌘L', 'toggle right panel'], ['⌘D', 'split side by side'], ['⇧⌘D', 'split top and bottom']]],
  ['app', [['right-click', 'menu: agents, worktrees, remove, kill'], ['⌘T', 'shell'], ['⌃1 ⌃2 …', 'claude, codex, …'], ['⌘N', 'agent picker'], ['⇧⌘N', 'worktree'], ['⇧⌘F', 'fork'], ['⌘E', 'fork tree'], ['⌘W', 'close session'], ['⇧⌘⌫', 'pop fork'], ['⌘[ ⌘]', 'switch session'], ['⌘1-9', 'nth session'], ['⌃Tab ⌘G', 'node view'], ['⌘,', 'settings']]],
  ['terminal', [['⌘F', 'find'], ['⌘S', 'archive the chat and clear'], ['⌘⌫', 'clear line'], ['⌘← ⌘→', 'line start / end'], ['⌥⌫', 'delete word']]],
  ['node view', [['⌘F /', 'search'], ['drag ring', 'link'], ['drag', 'move agent or project'], ['dbl-click', 'rename'], ['⌘-click', 'open its session'], ['scroll', 'zoom'], ['F', 'fit'], ['A', 'arrange'], ['⌫', 'unlink'], ['esc', 'back to terminals']]],
];
// the gear in the node view asks for the same modal
addEventListener('message', (ev) => {
  if (ev.source !== $('#canvas-frame').contentWindow) return;
  if (ev.data?.type === 'synapse:ready') { canvasLive = true; sendTheme(); syncCanvasBranches(); if (pendingThread) { tellCanvas({ action: 'thread', conv: pendingThread }); pendingThread = null; } }
  if (ev.data?.type === 'synapse:settings' && $('#modal').hidden) openSettings();
  if (ev.data?.type === 'synapse:menu' && $('#modal').hidden) canvasMenu(ev.data);
});
// a conversation's thread opens in the node view's side panel: told now if the page is up, else once it says ready
let canvasLive = false, pendingThread = null;
function openTalk(id) {
  if (!$('#modal').hidden) $('#modal').hidden = true;
  closePop();
  openCanvas();
  if (workspaceOpen || canvasLive) tellCanvas({ action: 'thread', conv: id }); else pendingThread = id;
}
synapse.talks.onOpen(openTalk);
// right-click in the node view: the canvas reports what was hit, the menu is ours
const tellCanvas = (d) => workspaceOpen ? workspacePost({ type: 'synapse:canvas-action', action: d }) : $('#canvas-frame').contentWindow?.postMessage({ type: 'synapse:do', ...d }, '*');
// start an agent in a folder that may not be in the sidebar yet: add it first, so the session has a row
async function agentIn(cwd, kind) {
  try { const dir = await synapse.project.add(cwd); await refresh(); const wt = worktreeOf(dir); if (wt) M.open.add(wt.project.key); if (kind) { await newSlot(dir, kind); if (workspaceOpen && focusedSlot()) selectSession(focusedSlot()); } else toast(`${dir.split('/').pop()} added to the sidebar`); }
  catch (e) { toast(e.message, true); }
}
const agentMenuIn = (cwd) => profileOrder().map((k) => ({ label: M.profiles[k].label || k, run: () => agentIn(cwd, k) }));
function canvasMenu({ hit, agent, group, x, y, hiddenCount }, r = $('#canvas-frame').getBoundingClientRect()) {
  const items = [];
  if (hit === 'node' && agent) {
    const ptyId = Object.keys(M.agents).find((k) => M.agents[k].synapseId === agent.id);
    const mine = ptyId && M.slots.find((s) => s.sessions.some((z) => z.pty === ptyId));
    if (mine) items.push(...sessionActions(mine, mine.sessions.find((q) => q.pty === ptyId)), '-', { label: 'Open session', run: () => { const z = mine.sessions.find((q) => q.pty === ptyId); selectSession(mine, z.id); } });
    if (!mine) {
      const kids = agent.children || [];
      const collapse = (k) => { tellCanvas({ action: 'collapse-branch', id: k.id }); linkToParent(k.id, agent.id, k.name); };
      if (kids.some((k) => !k.hidden)) items.push({ label: 'Collapse all children', run: () => kids.filter((k) => !k.hidden).forEach(collapse) });
      if (kids.some((k) => k.hidden)) items.push({ label: 'Expand all children', run: () => tellCanvas({ action: 'expand-children', id: agent.id }) });
      for (const child of kids) items.push({ label: `${child.hidden ? 'Expand' : 'Collapse'} child: ${child.name}`, run: () => child.hidden ? tellCanvas({ action: 'expand-branch', id: child.id }) : collapse(child) });
      if (agent.parentId) items.push({ label: 'Collapse this child', run: () => { tellCanvas({ action: 'collapse-branch', id: agent.id }); linkToParent(agent.id, agent.parentId, agent.name); } });
    }
    if (agent.cwd) items.push({ label: 'New agent in this folder', sub: agentMenuIn(agent.cwd) });
    items.push({ label: 'Rename', run: () => tellCanvas({ action: 'rename', id: agent.id }) }, { label: 'Unlink all', run: () => tellCanvas({ action: 'unlink', id: agent.id }) }, { label: 'Hide from canvas', run: () => tellCanvas({ action: 'hide', id: agent.id }) }, '-');
    items.push({ label: mine ? 'Close session' : 'Kill agent', danger: true, run: () => killAgentAsk(agent) });
  } else if (hit === 'group' && group) {
    const p = M.projects.find((q) => q.key === (group.project || group.key));
    // a worktree's frame starts agents in that worktree, the repo's frame in its first checkout
    const inside = (w) => group.cwd === w.path || group.cwd?.startsWith(`${w.path}/`);
    const own = p?.worktrees.filter(inside).sort((x, y) => y.path.length - x.path.length)[0];
    const cwd = (own || p?.worktrees[0])?.path || group.cwd;
    if (cwd) items.push({ label: `New agent in ${group.label}`, sub: agentMenuIn(cwd) });
    if (p) items.push({ label: 'New worktree', run: () => promptWorktree(p) });
    items.push({ label: 'Rename project', run: () => tellCanvas({ action: 'rename-project', key: group.key }) }, '-');
    if (p) items.push({ label: 'Remove from sidebar', run: () => removeFromSidebar(p.worktrees.map((q) => q.path), p.label, p.key) });
    else if (group.cwd) items.push({ label: 'Add to sidebar', run: () => agentIn(group.cwd, null) });
  } else {
    items.push({ label: 'New workspace', run: () => promptProject() }, '-', { label: 'Arrange', run: () => tellCanvas({ action: 'arrange' }) }, { label: 'Fit', run: () => tellCanvas({ action: 'fit' }) });
    if (hiddenCount) items.push({ label: `Show hidden agents (${hiddenCount})`, run: () => tellCanvas({ action: 'show-hidden' }) });
  }
  if (items.length) contextMenu(items, r.left + x, r.top + y);
}
// Settings: a window of its own, sections on the left (with a search across all of them), the chosen one on the right.
// Every change saves to ~/.synapse/app.json as it is made.
// a row's badge: its first letter at once, the service's logo once main has it (site-icons.mjs, cached on disk)
const siteIcons = new Map();
const hostOf = (u) => { try { return new URL(/^[a-z]+:\/\//i.test(u) ? u : `https://${u}`).hostname.replace(/^www\./, ''); } catch { return ''; } };
function logoBadge(key, letter) {
  const b = el('span', 'login-badge', (letter || '?').toUpperCase());
  if (!key || !synapse.siteIcon) return b;
  if (!siteIcons.has(key)) siteIcons.set(key, synapse.siteIcon(key).catch(() => null));
  siteIcons.get(key).then((src) => {
    if (!src) return;
    const img = el('img'); img.alt = ''; img.decoding = 'async';
    img.onload = () => { b.textContent = ''; b.append(img); b.classList.add('has-logo'); };
    img.src = src;
  });
  return b;
}
const SETTINGS_PANES = [ // key, label, glyph, the sidebar group it sits under (like T3 Code's settings)
  ['general', 'General', '◐', ''], ['appearance', 'Appearance', '◑', ''], ['notifications', 'Notifications', '◔', ''], ['shortcuts', 'Shortcuts', '⌘', ''],
  ['agents', 'Agents', '✳', 'Agents'], ['accounts', 'Accounts', '◉', 'Agents'], ['keys', 'API keys', '⚷', 'Agents'], ['browser', 'Browser', '◎', 'Agents'], ['connectors', 'Connectors', '⌁', 'Agents'], ['plugins', 'Plugins', '⧉', 'Agents'], ['logins', 'Logins', '⚿', 'Agents'],
  ['workspaces', 'Workspaces', '▤', 'Code'], ['cleanup', 'Cleanup', '♻', 'Code'],
  ['people', 'People & agent talk', '◎', 'People'], ['phone', 'Phone', '◫', 'People'],
];
// line icons for the settings sections (the GUI's own style: 24 grid, 1.6 stroke)
const SET_ICONS = {
  general: '<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>',
  notifications: '<path d="M6 16v-5a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/>',
  agents: '<path d="M12 3.5l1.7 5L19 10l-5.3 1.6L12 17l-1.7-5.4L5 10l5.3-1.5z"/><path d="M18.5 15.5l.6 1.6 1.6.6-1.6.6-.6 1.6-.6-1.6-1.6-.6 1.6-.6z"/>',
  workspaces: '<path d="M3 7V5a2 2 0 0 1 2-2h4l3 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/>',
  cleanup: '<path d="M4 7h16M9.5 7V4.5h5V7M6 7l1 12.5a1.5 1.5 0 0 0 1.5 1.4h7a1.5 1.5 0 0 0 1.5-1.4L18 7"/><path d="M10 11v6M14 11v6"/>',
  connectors: '<path d="M9 2.5v4.5M15 2.5v4.5M6 7h12v3.5a6 6 0 0 1-12 0z"/><path d="M12 16.5v5"/>',
  plugins: '<path d="M10 3.5h4v3a2 2 0 1 0 4 0v-.5h2.5v14H17v-.5a2 2 0 1 0-4 0v.5H3.5V7H7v.5a2 2 0 1 0 4 0z"/>',
  browser: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.6 3.5 5.6 3.5 8.5s-1 5.9-3.5 8.5c-2.5-2.6-3.5-5.6-3.5-8.5s1-5.9 3.5-8.5"/>',
  keys: '<rect x="3.5" y="10" width="17" height="10.5" rx="2.5"/><path d="M7.5 10V7a4.5 4.5 0 0 1 9 0v3"/><circle cx="12" cy="15.2" r="1.3"/>',
  accounts: '<circle cx="9" cy="8.5" r="3.2"/><path d="M3.5 19c.6-3 2.8-4.8 5.5-4.8s4.9 1.8 5.5 4.8"/><path d="M15.5 5.2a3.2 3.2 0 0 1 0 6.6M17.5 14.4c1.6.7 2.6 2.2 3 4.6"/>',
  logins: '<circle cx="8" cy="15" r="4"/><path d="m11 12 9-9m-4 4 3 3m-6 0 2 2"/>',
  appearance: '<circle cx="12" cy="12" r="8.5"/><path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor" stroke="none"/>',
  shortcuts: '<path d="M9 6.5A2.5 2.5 0 1 0 6.5 9h11A2.5 2.5 0 1 0 15 6.5v11a2.5 2.5 0 1 0 2.5-2.5h-11A2.5 2.5 0 1 0 9 17.5z"/>',
  phone: '<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18h2"/>',
  people: '<circle cx="9" cy="8" r="3.2"/><path d="M3 19c.6-3.2 3-5 6-5s5.4 1.8 6 5"/><path d="M16 4.6a3.2 3.2 0 0 1 0 6.3M18 14.3c1.7.7 2.8 2.4 3 4.7"/>',
};
const setIcon = (key) => { const sp = el('span', 'set-glyph'); sp.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${SET_ICONS[key] || ''}</svg>`; return sp; };
let acctListenerOff = null; // Settings > Accounts: told when a sign-in ends
async function openSettings(start) {
  let s = {};
  try { s = await synapse.settings.get(); } catch {}
  modal('settings', (body, close) => {
    // one setting: its name and what it does on the left, its control on the right
    const row = (title, desc, ...controls) => {
      const r = el('div', 'set-row'), text = el('div', 'set-text');
      text.append(el('div', 'set-title', title)); if (desc) text.append(el('div', 'set-desc', desc));
      const ctl = el('div', 'set-ctl'); ctl.append(...controls.filter(Boolean));
      r.append(text, ctl); return r;
    };
    // an on/off switch that saves itself; a refused save puts it back
    const toggle = (checked, save) => {
      const cb = el('input', 'switch'); cb.type = 'checkbox'; cb.checked = checked; cb.setAttribute('role', 'switch');
      cb.onchange = async () => { try { await save(cb.checked, cb); } catch (e) { cb.checked = !cb.checked; toast(e.message, true); } };
      return cb;
    };
    const button = (label, onclick, cls = '') => { const b = el('button', `set-btn ${cls}`.trim(), label); b.type = 'button'; b.onclick = onclick; return b; };
    const card = (...children) => { const c = el('div', 'set-card'); c.append(...children); return c; };
    const group = (title, ...children) => { const g = el('section', 'set-group'); if (title) g.append(el('h3', 'set-group-title', title)); g.append(...children); return g; };
    const panes = {};
    // groups that search their own long lists (plugins): the Settings search asks them instead of reading what is drawn
    const searchHooks = new Map();
    const pane = (key, intro, ...groups) => { const p = el('div', 'set-pane'); p.dataset.pane = key; p.dataset.title = SETTINGS_PANES.find(([k]) => k === key)?.[1] || ''; if (intro) p.append(el('p', 'set-intro', intro)); p.append(...groups); panes[key] = p; };

    // ---- General
    const updVal = el('span', 'set-desc'), updBtn = button('Check now', null);
    const showUpd = (u) => {
      const at = `Version ${u.current || '?'}`;
      updVal.textContent = !u.enabled ? `${at} · ${u.current?.includes('-') ? 'preview build, install updates manually' : 'running from source, updates come with git pull'}`
        : u.state === 'checking' ? `${at} · checking…`
        : u.state === 'error' ? `${at} · last check failed: ${u.error}`
        : ['downloading', 'ready', 'manual', 'installing'].includes(u.state) ? `${at} · ${u.version} available`
        : `${at} · up to date`;
      updBtn.hidden = !u.enabled;
    };
    synapse.update.get().then(showUpd, () => { updVal.textContent = 'Version unknown'; });
    updBtn.onclick = async () => { updBtn.disabled = true; updVal.textContent = 'Checking…'; try { showUpd(await synapse.update.check()); } catch (e) { toast(e.message, true); } updBtn.disabled = false; };
    const updRow = row('Updates', '', updBtn); updRow.querySelector('.set-text').append(updVal);
    // the synapse command in your own terminal (terminals Synapse opens have it already)
    const cliBtn = button('Add to terminal', async () => {
      cliBtn.disabled = true;
      try { const r = await synapse.synapseCli.install(); paintCli(r); toast(r.added ? `Added to ${r.added.split('/').pop()}: open a new terminal and type synapse` : 'synapse is already in your terminal'); }
      catch (e) { toast(e.message, true); cliBtn.disabled = false; }
    });
    const cliRow = row('Command line', 'Type synapse in a terminal: synapse new, synapse sessions, synapse project add. Terminals and agents in Synapse have it already.', cliBtn);
    const paintCli = (st) => { if (st?.installed) { cliBtn.textContent = 'In your terminal'; cliBtn.disabled = true; } else if (st && !st.launcher) { cliBtn.textContent = 'Set up agents first'; cliBtn.disabled = true; } };
    synapse.synapseCli.status().then(paintCli, () => {});
    const tools = el('div', 'set-tools');
    for (const [label, title, run] of [
      ['Activity', 'Your year in code and prompts', () => showActivity(true)],
      ['Friends', 'Your trusted people, and what you share with each', () => openFriends()],
      ['Fork', 'Fork the open agent  ·  ⇧⌘F', () => promptFork()],
      ['Split right', 'Split side by side  ·  ⌘D', () => splitShell('right')],
      ['Split down', 'Split top and bottom  ·  ⇧⌘D', () => splitShell('down')],
    ]) { const b = button(label, () => { close(); setTimeout(run, 0); }); b.title = title; tools.append(b); }
    pane('general', null,
      group('Window',
        row('Open Synapse at login', 'So friends’ questions get answered while you work.', toggle(!!s.openAtLogin, async (on, cb) => { cb.checked = (await synapse.settings.set({ openAtLogin: on })).openAtLogin; toast(cb.checked ? 'Synapse opens at login' : 'Synapse no longer opens at login'); }))),
      group('Synapse', updRow, cliRow, row('Tour', 'The six steps a new install starts with.', button('Replay', () => { close(); showOnboarding(false); }))),
      group('Quick open', row('Tools', 'Activity, friends, forks and splits.', tools)));

    // ---- Notifications
    const soundSeg = el('div', 'set-seg set-seg-wrap sound-seg');
    const paintSound = (v) => soundSeg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.sound === v));
    for (const [key, label] of Object.entries(DONE_SOUNDS)) {
      const b = button(label, async () => { try { CUES.done = (await synapse.settings.set({ doneSound: key })).doneSound; paintSound(CUES.done); if (key !== 'off') playSound(key); } catch (err) { toast(err.message, true); } });
      b.dataset.sound = key; soundSeg.append(b);
    }
    paintSound(s.doneSound || 'bubbleTap');
    pane('notifications', null,
      group('When an agent finishes',
        row('Sound when done', 'Play the done sound when an agent finishes. Finished agents show in the notification stack, top right.', toggle(s.notifyDone !== false, async (on, cb) => { cb.checked = CUES.notify = (await synapse.settings.set({ notifyDone: on })).notifyDone; })),
        row('Done sound', 'Plays when an agent finishes a turn. Pick one to hear it.'), soundSeg),
      group('When something fails',
        row('Error sound', 'A low purr when something fails or an agent quits with an error.', toggle(s.errorSound !== false, async (on) => { CUES.error = (await synapse.settings.set({ errorSound: on })).errorSound; if (CUES.error) playSound('purr'); }))));

    // ---- Agents
    const setupReport = el('pre', 'setup-report'); setupReport.hidden = true;
    const setupButton = button('Set up', async () => {
      setupButton.disabled = true; setupButton.textContent = 'Setting up…';
      try { setupReport.textContent = await synapse.integrations.install(); setupReport.hidden = false; setupButton.textContent = 'Set up again'; }
      catch (e) { setupReport.textContent = e.message; setupReport.hidden = false; setupButton.textContent = 'Try again'; }
      finally { setupButton.disabled = false; }
    }, 'primary');
    const commands = el('div', 'set-commands'), commandInputs = new Map();
    for (const [kind, profile] of Object.entries(s.profiles || {})) {
      const input = el('input', 'set-input mono'); input.value = profile.command; input.spellcheck = false; input.setAttribute('aria-label', `${profile.label || kind} command`);
      const r = el('label', 'set-command'); r.append(el('span', 'set-command-name', profile.label || kind), input); commands.append(r); commandInputs.set(kind, input);
    }
    const saveCommands = button('Save commands', async () => {
      saveCommands.disabled = true;
      try { const result = await synapse.settings.set({ profiles: Object.fromEntries([...commandInputs].map(([kind, input]) => [kind, { command: input.value }])) }); M.profiles = result.profiles; render(); toast('Commands saved. New sessions use these commands.'); }
      catch (e) { toast(e.message, true); }
      finally { saveCommands.disabled = false; }
    });
    const actions = el('div', 'set-actions'); actions.append(saveCommands); commands.append(actions);
    const orchKind = el('select', 'set-input');
    for (const k of profileOrder().filter((k) => k !== 'shell')) { const o = el('option', '', M.profiles[k].label || k); o.value = k; orchKind.appendChild(o); }
    orchKind.value = s.orchestrator?.kind || 'claude'; orchKind.setAttribute('aria-label', 'Brain agent');
    orchKind.onchange = async () => { try { orchKind.value = (await setOrchestrator({ kind: orchKind.value })).kind; } catch (e) { toast(e.message, true); } };
    pane('agents', null,
      group('Brain',
        row('Brain', 'An agent pinned at the top of your sessions. It sees every session and can answer questions about them, start sessions, send them prompts, and open or close worktrees.', toggle(!!s.orchestrator?.on, async (on) => { await setOrchestrator({ on }); toast(on ? 'The orchestrator is pinned at the top of your sessions' : 'The orchestrator is off'); })),
        row('New chats on', 'Which agent a new Brain chat runs on. Each chat can pick its own agent and model when you start it.', orchKind)),
      group('Integrations', card(row('Agent integrations', 'Add Synapse tools and prompt hooks to your agents’ settings. Existing files are backed up.', setupButton), setupReport)),
      group('Commands', el('p', 'set-desc set-pad', 'The command each agent starts with. New sessions use these; running ones keep theirs.'), commands),
      group('Agent engine', row('Run Claude and OpenCode over ACP (beta)', 'New chats talk to the agent through the Agent Client Protocol instead of its terminal screen: exact working status, a real Stop, permission requests as buttons. Chats already open keep their terminal.', toggle(s.acp === true, async (on) => { await synapse.settings.set({ acp: on }); toast(on ? 'New Claude and OpenCode chats run over ACP' : 'New chats run in a terminal again'); }))),
      group('Forks', row('Send forks right away', 'Send a fork’s question at once, instead of leaving it in the child’s prompt for you to send.', toggle(!!s.autoSendFork, async (on) => { M.autoSendFork = (await synapse.settings.set({ autoSendFork: on })).autoSendFork; toast(on ? 'Forks send their question right away' : 'A fork’s question waits in its prompt for you'); }))));

    // ---- Browser: Synapse Browser (your own, ⇧⌘B) and the browser inside Synapse that agents drive
    const W = s.web || {};
    const saveWeb = async (patch) => { try { s = await synapse.settings.set({ web: patch }); return s.web; } catch (e) { toast(e.message, true); } };
    const seg = (options, value, save) => {
      const box = el('div', 'set-seg');
      const paintSeg = (v) => box.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === String(v)));
      for (const [v, label] of options) { const b = button(label, async () => { paintSeg(v); await save(v); }); b.dataset.v = String(v); box.append(b); }
      paintSeg(value); return box;
    };
    const engine = el('select', 'set-input'); engine.setAttribute('aria-label', 'Search engine');
    for (const [k, label] of [['duckduckgo', 'DuckDuckGo'], ['google', 'Google'], ['brave', 'Brave Search'], ['kagi', 'Kagi'], ['bing', 'Bing'], ['perplexity', 'Perplexity']]) { const o = el('option', '', label); o.value = k; engine.append(o); }
    engine.value = W.search || 'duckduckgo'; engine.onchange = () => saveWeb({ search: engine.value });
    const defBtn = button(s.defaultBrowser ? 'Default browser ✓' : 'Make default', async () => {
      try { const r = await synapse.web.makeDefault(); defBtn.textContent = r.isDefault ? 'Default browser ✓' : 'Confirm in the macOS dialog'; } catch (e) { toast(e.message, true); }
    }, s.defaultBrowser ? '' : 'primary');
    defBtn.disabled = !!s.defaultBrowser;
    // import from Chrome (or Arc, Brave, Edge, Dia): pick a profile, what to bring, Import
    const srcSel = el('select', 'set-input'); srcSel.setAttribute('aria-label', 'Browser profile'); srcSel.append(el('option', '', 'Looking for browsers…'));
    const what = {}, checks = el('div', 'web-checks');
    for (const [k, label] of [['passwords', 'Passwords'], ['cards', 'Payment cards'], ['cookies', 'Sign-ins (cookies)']]) {
      const l = el('label', 'web-check'), cb = el('input'); cb.type = 'checkbox'; cb.checked = true; what[k] = cb;
      const txt = el('span', '', label), n = el('small', '', ''); n.dataset.count = k; l.append(cb, txt, n); checks.append(l);
    }
    let sources = [];
    const pick = () => { const [b, p] = (srcSel.value || '').split('\u0000'); return { browser: b, profile: p, info: sources.find((x) => x.name === b)?.profiles.find((x) => x.id === p) }; };
    const paintCounts = () => { const c = pick().info?.counts || {}; checks.querySelectorAll('small').forEach((n) => { const v = c[n.dataset.count]; n.textContent = v != null ? String(v) : ''; }); };
    srcSel.onchange = paintCounts;
    synapse.web.sources().then((list) => {
      sources = list;
      srcSel.replaceChildren(...list.flatMap((b) => b.profiles.map((p) => { const o = el('option', '', `${b.name} · ${p.label}`); o.value = `${b.name}\u0000${p.id}`; return o; })));
      if (!list.length) srcSel.append(el('option', '', 'No Chrome, Arc, Brave or Edge profiles on this Mac'));
      // the profile with the most to bring first
      const best = list.flatMap((b) => b.profiles.map((p) => [`${b.name}\u0000${p.id}`, p.counts.passwords * 10 + p.counts.cards * 100 + p.counts.cookies / 100])).sort((x, y) => y[1] - x[1])[0];
      if (best) srcSel.value = best[0];
      paintCounts();
    }).catch((e) => { srcSel.replaceChildren(el('option', '', e.message)); });
    const importOut = el('div', 'set-desc web-import-out');
    const importBtn = button('Import', async () => {
      const { browser, profile } = pick();
      if (!browser) return;
      importBtn.disabled = true; importBtn.textContent = 'Importing…'; importOut.textContent = 'macOS may ask to let Synapse use the browser’s key: choose Always Allow.';
      try {
        const r = await synapse.web.import(browser, profile, { passwords: what.passwords.checked, cards: what.cards.checked, cookies: what.cookies.checked });
        const bits = [what.passwords.checked && `${r.passwords} passwords (${r.passwordsNew} new)`, what.cards.checked && `${r.cards} cards`, what.cookies.checked && `${r.cookies} sign-ins`].filter(Boolean);
        importOut.textContent = `Imported ${bits.join(', ')}.`; toast(`Imported from ${browser}: ${bits.join(', ')}`); paintCards(); paintStats();
      } catch (e) { importOut.textContent = e.message; toast(e.message, true); }
      importBtn.disabled = false; importBtn.textContent = 'Import';
    }, 'primary');
    const cardList = el('div', 'web-cards');
    const paintCards = () => synapse.web.cards().then((list) => {
      if (!list.length) { cardList.replaceChildren(el('p', 'set-desc set-pad', 'No cards yet. Import them from Chrome above.')); return; }
      cardList.replaceChildren(...list.map((c) => row(`${c.nickname || c.brand} •••• ${c.last4}`, `${c.name || 'No name'}${c.month ? ` · expires ${String(c.month).padStart(2, '0')}/${String(c.year).slice(-2)}` : ''}${c.hasCvc ? ' · security code saved' : ''}`,
        button('Remove', async () => { await synapse.web.removeCard(c.id); paintCards(); }))));
    }).catch(() => {});
    const statsOut = el('span', 'set-desc');
    const paintStats = () => synapse.web.stats().then((x) => { statsOut.textContent = `${x.cookies} cookies · ${x.awake} of ${x.tabs} open tabs awake`; }).catch(() => {});
    paintCards(); paintStats();
    const statsRow = row('In the browser now', '', button('Sign out everywhere', async () => { await synapse.web.clear('cookies'); toast('Signed out of every site in Synapse Browser'); paintStats(); }),
      button('Clear everything', async () => { await synapse.web.clear('all'); toast('Cleared cookies, site data and cache'); paintStats(); }));
    statsRow.querySelector('.set-text').append(statsOut);
    // where a link clicked in a chat or terminal opens
    const linkSel = el('select', 'set-input'); linkSel.setAttribute('aria-label', 'Open links in');
    linkSel.append(el('option', '', 'Loading…'));
    synapse.linkTargets().then(({ targets, current }) => {
      linkSel.replaceChildren(...targets.map((t) => { const o = el('option', '', t.label); o.value = t.id; return o; }));
      linkSel.value = targets.some((t) => t.id === current) ? current : 'default';
    }).catch(() => {});
    linkSel.onchange = async () => { try { s = await synapse.settings.set({ linkOpen: linkSel.value }); toast(`Links open in ${linkSel.selectedOptions[0]?.textContent}`); } catch (e) { toast(e.message, true); } };
    pane('browser', 'Synapse Browser is your own browser (⇧⌘B), with your passwords, cards and sign-ins. Below it, the browser next to each chat that agents drive.',
      group('Synapse Browser',
        row('Open Synapse Browser', 'Tabs in a sidebar, ads blocked, tabs you leave alone go to sleep. No history is kept. ⇧⌘B from anywhere.', button('Open', () => { close(); synapse.web.open(); }, 'primary')),
        row('Default browser', 'Links you click in other apps open in Synapse Browser.', defBtn),
        row('Open links in', 'Where a link you click in a chat or terminal opens: Synapse Browser, your default browser, or a browser and profile you pick.', linkSel),
        row('Tabs', 'Where the browser’s tabs sit: down the side, or across the top like most browsers.', seg([['side', 'Side'], ['top', 'Top']], W.tabsAt || 'side', (v) => saveWeb({ tabsAt: v }))),
        row('Theme', 'The browser’s sidebar and bars.', seg([['system', 'System'], ['light', 'Light'], ['dark', 'Dark']], W.theme || 'system', (v) => saveWeb({ theme: v }))),
        row('Search engine', 'What the address field searches when you type words.', engine),
        row('Block ads and trackers', 'Blocked before they load: pages are faster and lighter.', toggle(W.adblock !== false, async (on) => { await saveWeb({ adblock: on }); })),
        row('Sleep unused tabs', 'A sleeping tab frees its memory and wakes when you open it.', seg([[5, '5 min'], [15, '15 min'], [30, '30 min'], [60, '1 hour'], [0, 'Never']], W.sleepMinutes ?? 15, (v) => saveWeb({ sleepMinutes: Number(v) }))),
        row('Pop out opens in', 'A page you pop out of an agent’s browser: in Synapse Browser, in a tab group named for its project, or in a window of its own.', seg([['group', 'Project tab group'], ['window', 'Own window']], W.popOut || 'group', (v) => saveWeb({ popOut: v })))),
      group('Import from Chrome', card(
        row('Bring your browser over', 'Passwords go to Logins, cards stay encrypted in your Keychain, sign-ins keep you logged in. Everything stays on this Mac.', srcSel),
        checks, (() => { const d = el('div', 'set-actions'); d.append(importBtn); return d; })(), importOut)),
      group('Payment cards', el('p', 'set-desc set-pad', 'Filled only when you press Fill on a payment form. Agents can never read them.'), cardList),
      group('Browsing data', statsRow),
      group('Agents browsing', row('Show the browser when an agent uses it', 'When an agent opens a page, its panel switches to the Browser tab so you can watch.', toggle(s.showBrowser !== false, async (on) => { await synapse.settings.set({ showBrowser: on }); toast(on ? 'The panel shows the browser when an agent opens a page' : 'The panel stays as it is when an agent opens a page'); })),
        row('Ask before an agent opens a new site', 'Off: agents open any site without asking. Signing in with a saved login always asks.', toggle(s.browserAskSites === true, async (on) => { await synapse.settings.set({ browserAskSites: on }); toast(on ? 'Agents ask before opening a site they have not used' : 'Agents open sites without asking'); })),
        row('Agents only use the Synapse browser', 'Agents started here browse in Synapse, not in your Chrome tabs: Claude in Chrome, Playwright and similar tools are turned off for them.', toggle(s.synapseBrowserOnly !== false, async (on) => { await synapse.settings.set({ synapseBrowserOnly: on }); toast(on ? 'Agents browse in Synapse only' : 'Agents may also use your Chrome'); }))));

    // ---- Workspaces
    const opener = el('select', 'set-input');
    for (const [k, label] of [['new', 'The New session screen'], ...profileOrder().map((k) => [k, k === 'shell' ? 'A shell (terminal)' : M.profiles[k].label || k])]) { const o = el('option', '', label); o.value = k; opener.appendChild(o); }
    opener.value = s.openWith === 'new' || M.profiles?.[s.openWith] ? s.openWith : 'new'; opener.setAttribute('aria-label', 'Opening a worktree starts');
    opener.onchange = async () => { try { M.openWith = opener.value = (await synapse.settings.set({ openWith: opener.value })).openWith; } catch (e) { toast(e.message, true); } };
    pane('workspaces', null,
      group('Folders',
        row('Opening a worktree starts', 'What you get when you open a worktree (new or existing) or add a workspace: the New session screen to pick an agent and write the first prompt, a shell, or an agent right away.', opener),
        row('Link workspaces', 'Symlink workspaces added from elsewhere into ~/.synapse/workspaces, so the library can bring them back.', toggle(!!s.autoSymlink, async (on) => { await synapse.settings.set({ autoSymlink: on }); toast(on ? 'New workspaces get linked into ~/.synapse/workspaces' : 'Workspaces are no longer linked. Existing links stay.'); })),
        row('Safe worktree deletion', 'Deleting a worktree first commits its uncommitted changes (untracked files too) to its branch, so nothing is lost. Ignored files go with the folder.', toggle(s.safeWorktreeDelete !== false, async (on) => { M.safeDelete = (await synapse.settings.set({ safeWorktreeDelete: on })).safeWorktreeDelete; toast(on ? 'Deleting a worktree saves its changes to the branch first' : 'Worktrees with uncommitted changes ask before they are deleted'); }))),
      group('Past chats', card(row('Chats from before Synapse', 'Import your Claude Code, Codex and Antigravity chats and pick them up here. ⇧⌘H', button('Browse', () => { close(); openPastChats(); })), importRows({ remove: true }))));

    // ---- Cleanup: what happens to agents and worktrees you stop using. Agents are tidied by the GUI (its sidebar),
    // worktrees by the app (worktree-gc.mjs): closed, their work committed and pushed, the folder removed.
    const HR = 3_600_000, DY = 24 * HR;
    const agoText = (t) => { const d = Date.now() - t; return d < HR ? 'just now' : d < DY ? `${Math.round(d / HR)} h ago` : `${Math.round(d / DY)} days ago`; };
    const span = (ms) => ms % DY ? `${Math.round(ms / HR)} hours` : ms === DY ? '1 day' : ms % (7 * DY) ? `${ms / DY} days` : ms === 7 * DY ? '1 week' : `${ms / (7 * DY)} weeks`;
    // a choice: two to four short options are a segmented pill, more are a list. def: its default, and a changed
    // value gets a small ↺ that puts it back
    const choose = (label, value, options, save, def = undefined) => {
      if (!options.some(([v]) => String(v) === String(value))) options = [...options, [value, span(Number(value))]]; // set by hand in a file
      const wrap = el('div', 'set-choice'), reset = el('button', 'set-reset'); reset.type = 'button'; reset.title = 'Reset to default'; reset.setAttribute('aria-label', `Reset ${label} to default`);
      reset.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>';
      let was = String(value), set;
      const mark = () => { reset.hidden = def === undefined || String(def) === was; };
      const commit = async (v) => { try { await save(v); was = String(v); set(was); mark(); } catch (e) { set(was); toast(e.message, true); } };
      if (options.length <= 4 && options.every(([, t]) => t.length <= 22)) {
        const seg = el('div', 'set-seg'); seg.setAttribute('role', 'radiogroup'); seg.setAttribute('aria-label', label);
        for (const [v, text] of options) { const b = button(text, () => commit(String(v))); b.dataset.value = String(v); b.setAttribute('role', 'radio'); seg.append(b); }
        set = (v) => seg.querySelectorAll('button').forEach((b) => { b.classList.toggle('on', b.dataset.value === v); b.setAttribute('aria-checked', String(b.dataset.value === v)); });
        wrap.append(reset, seg);
      } else {
        const sel = el('select', 'set-input'); sel.setAttribute('aria-label', label);
        for (const [v, text] of options) { const o = el('option', '', text); o.value = String(v); sel.append(o); }
        set = (v) => { sel.value = v; };
        sel.onchange = () => commit(sel.value);
        wrap.append(reset, sel);
      }
      reset.onclick = () => commit(String(def));
      set(was); mark();
      return wrap;
    };
    let tidy = s.tidy || { idle: DY, archive: 3 * DY, close: 7 * DY };
    const saveTidy = async (patch) => { tidy = (await synapse.settings.set({ tidy: { ...tidy, ...patch } })).tidy; workspacePost({ type: 'synapse:tidy', tidy }); };
    let gcPolicy = s.worktreeGc || { after: 0, action: 'push', every: 6 * HR };
    const gcList = el('div', 'gc-list'), gcStatus = el('span', 'set-desc'), gcNow = button('Clean up now', null);
    const gcSummary = (last) => {
      const ok = last.results.filter((r) => !r.error).length, bad = last.results.length - ok;
      return !last.results.length ? 'nothing was due' : [ok && `${ok} cleaned up`, bad && `${bad} could not be (${last.results.find((r) => r.error).error})`].filter(Boolean).join(', ');
    };
    const drawGc = async () => {
      let p; try { p = await synapse.gc.preview(); } catch (e) { gcStatus.textContent = e.message; return; }
      const due = p.items.filter((i) => i.due && !i.reason);
      gcNow.disabled = (!p.policy.after && !p.policy.finished) || p.running;
      gcStatus.textContent = `${!p.policy.after && !p.policy.finished ? 'Off.' : due.length ? `${due.length} due now.` : 'Nothing is due.'} ${p.last ? `Last run ${agoText(p.last.at)}: ${gcSummary(p.last)}.` : 'Not run yet.'}`;
      gcList.replaceChildren(...p.items.map((i) => {
        const r = el('div', 'gc-row' + (i.due && !i.reason ? ' due' : ''));
        const fate = i.reason ? `Kept: ${i.reason}`
          : !p.policy.after ? '' : i.due ? (p.policy.action === 'push' ? 'Due: push, then remove' : 'Due: remove')
          : `In ${Math.max(1, Math.ceil((i.lastUsed + p.policy.after - Date.now()) / DY))} days`;
        const text = el('div', 'gc-text'); text.append(el('div', 'gc-name', i.label), el('div', 'gc-sub', `${i.branch || 'detached'} · used ${agoText(i.lastUsed)}`));
        r.append(text, el('span', 'gc-fate', fate)); r.title = i.dir;
        return r;
      }));
      if (!p.items.length) gcList.replaceChildren(el('p', 'set-desc set-pad', 'No worktrees in Synapse yet. Only worktrees you added are cleaned up, never a repo’s main checkout.'));
    };
    const saveGc = async (patch) => { gcPolicy = (await synapse.settings.set({ worktreeGc: { ...gcPolicy, ...patch } })).worktreeGc; drawGc(); };
    gcNow.onclick = async () => {
      gcNow.disabled = true; gcNow.textContent = 'Cleaning up…';
      try { const last = await synapse.gc.run(); toast(`Worktree cleanup: ${gcSummary(last)}`); } catch (e) { toast(e.message, true); }
      gcNow.textContent = 'Clean up now'; drawGc();
    };
    drawGc();
    const gcRow = row('Run it now', '', gcNow); gcRow.querySelector('.set-text').append(gcStatus);
    const never = [0, 'Never'];
    pane('cleanup', 'What Synapse does with agents and worktrees you have stopped using. Anything working or waiting for you is never touched.',
      group('Agents',
        row('Done turns to Idle after', 'A finished agent shows Done until then.', choose('Done turns to Idle after', tidy.idle, [[HR, '1 hour'], [6 * HR, '6 hours'], [DY, '1 day'], [3 * DY, '3 days'], never], (v) => saveTidy({ idle: Number(v) }), DY)),
        row('Unused agents go to Archived after', 'Archived agents leave the sidebar list; they come back when they work again.', choose('Archive after', tidy.archive, [[DY, '1 day'], [3 * DY, '3 days'], [7 * DY, '1 week'], [14 * DY, '2 weeks'], never], (v) => saveTidy({ archive: Number(v) }), 3 * DY)),
        row('Unused agents end after', 'A session of ours closes; one in your own terminal has its process ended. Its chat stays on disk and can be resumed from Past chats.', choose('End after', tidy.close, [[3 * DY, '3 days'], [7 * DY, '1 week'], [14 * DY, '2 weeks'], [30 * DY, '30 days'], never], (v) => saveTidy({ close: Number(v) }), 7 * DY))),
      group('Worktrees',
        row('Clean up done worktrees', 'Merged into their base or never used (no commits of their own), nothing uncommitted, a day idle: removed, the branch kept. Also on each project’s worktree board.', toggle(!!gcPolicy.finished, async (on) => { await saveGc({ finished: on }); })),
        row('Clean up worktrees unused for', 'Nothing typed, said or committed there for this long. The repo’s main checkout is never cleaned up.', choose('Clean up worktrees unused for', gcPolicy.after, [never, [DY, '1 day'], [3 * DY, '3 days'], [7 * DY, '1 week'], [14 * DY, '2 weeks'], [30 * DY, '30 days'], [90 * DY, '90 days']], (v) => saveGc({ after: Number(v) }), 0)),
        row('Cleaning up a worktree', 'Its sessions close and uncommitted work is committed to its branch first, either way. A push never forces, and never goes onto main: that goes to a synapse/parked/ branch instead.', choose('Cleaning up a worktree', gcPolicy.action, [['push', 'Push, then remove'], ['remove', 'Remove only']], (v) => saveGc({ action: v }), 'push')),
        row('Check', 'Without a remote the branch is only kept here. A push that fails leaves the worktree where it is.', choose('Check', gcPolicy.every, [[0, 'At launch'], [HR, 'Hourly'], [6 * HR, 'Every 6 h'], [DY, 'Daily']], (v) => saveGc({ every: Number(v) }), 6 * HR)),
        gcRow),
      group('Your worktrees', card(gcList)));

    // ---- Logins: website logins the Synapse browser signs in with (app/logins.mjs). You approve each sign-in; the
    // password goes from here into the page, never to the agent.
    const loginList = el('div', 'login-list');
    const drawLogins = async () => {
      let list = [];
      try { list = await synapse.logins.list(); } catch (e) { loginList.replaceChildren(el('p', 'set-desc set-pad', e.message)); return; }
      if (!list.length) { loginList.replaceChildren(el('p', 'login-empty', 'No logins yet. Add one above, and agents can sign in to that site in the Synapse browser.')); return; }
      loginList.replaceChildren(...list.sort((x, y) => x.site.localeCompare(y.site) || x.user.localeCompare(y.user)).map((l) => {
        const r = el('div', 'login-row'), badge = logoBadge(hostOf(l.site) && `site:${hostOf(l.site)}`, l.site[0]);
        const text = el('div', 'login-text'); text.append(el('div', 'login-site', l.site), el('div', 'login-user', l.user));
        r.append(badge, text);
        if (l.source === 'vault') { const tag = el('span', 'login-tag', 'Vault'); tag.title = 'From your vault (vault login ls). Change it there.'; r.append(tag); }
        else r.append(button('Remove', async () => { try { await synapse.logins.remove(l.base); toast(`Removed the login for ${l.site}`); drawLogins(); } catch (e) { toast(e.message, true); } }));
        return r;
      }));
    };
    const loginForm = el('form', 'login-form'); loginForm.autocomplete = 'off';
    const field = (label, type, placeholder, auto) => { const w = el('label', 'login-field'); const i = el('input', 'set-input'); i.type = type; i.placeholder = placeholder; i.autocomplete = auto; i.spellcheck = false; w.append(el('span', 'login-label', label), i); return [w, i]; };
    const [siteBox, siteIn] = field('Site', 'text', 'github.com', 'off');
    const [userBox, userIn] = field('Username or email', 'text', 'you@example.com', 'off');
    const [passBox, passIn] = field('Password', 'password', '••••••••', 'new-password');
    const saveLogin = el('button', 'set-btn primary', 'Save login'); saveLogin.type = 'submit';
    const loginNote = el('p', 'login-note', 'Encrypted on this Mac. Agents never see it: Synapse fills it into the page after you approve.');
    loginForm.append(siteBox, userBox, passBox, saveLogin);
    loginForm.onsubmit = async (e) => {
      e.preventDefault(); saveLogin.disabled = true;
      try {
        const saved = await synapse.logins.add({ site: siteIn.value, username: userIn.value, password: passIn.value });
        passIn.value = ''; siteIn.value = ''; userIn.value = ''; toast(`Saved the login for ${saved.site}`); drawLogins(); siteIn.focus();
      } catch (err) { toast(err.message, true); }
      finally { saveLogin.disabled = false; }
    };
    drawLogins();
    pane('logins', 'Agents sign in with these in the Synapse browser. You approve each sign-in, and the password goes into the page, never to the agent.',
      group('Add a login', card(loginForm, loginNote)),
      group('Saved logins', loginList));

    // ---- API keys: a provider's key for the agents that use it (app/api-keys.mjs). Encrypted on this Mac; new
    // sessions get it as an env var. Each agent can be turned off for a key, to keep a subscription login there.
    const keyList = el('div', 'key-list');
    const agentLabel = (k) => M.profiles?.[k]?.label || ({ claude: 'Claude Code', codex: 'Codex', 'cursor-agent': 'Cursor Agent', opencode: 'OpenCode', amp: 'Amp' })[k] || k;
    const drawKeys = async (focus) => {
      let list = [];
      try { list = await synapse.keys.list(); } catch (e) { keyList.replaceChildren(el('p', 'set-desc set-pad', e.message)); return; }
      keyList.replaceChildren(...list.map((p) => {
        const r = el('div', 'key-row' + (p.saved ? ' saved' : '')); r.dataset.key = p.id;
        const head = el('div', 'key-head'), text = el('div', 'key-text');
        const name = el('div', 'key-name', p.label);
        if (p.saved) name.append(el('span', 'key-tag' + (p.checked === false ? ' bad' : ''), p.checked === true ? 'Working' : p.checked === false ? 'Refused' : 'Saved'));
        text.append(name, el('div', 'key-sub', p.saved ? `•••• ${p.last4} · ${p.env[0]}` : `Used by ${p.agents.map(agentLabel).join(', ')}`));
        head.append(el('span', 'login-badge', p.label[0]), text);
        const form = el('form', 'key-form'); form.autocomplete = 'off';
        const input = el('input', 'set-input'); input.type = 'password'; input.placeholder = p.saved ? 'Paste a new key to replace it' : p.hint || 'Paste the key'; input.spellcheck = false; input.autocomplete = 'off';
        input.setAttribute('aria-label', `${p.label} API key`);
        const save = el('button', 'set-btn primary', 'Save'); save.type = 'submit';
        form.append(input, save);
        form.onsubmit = async (e) => {
          e.preventDefault(); save.disabled = true; save.textContent = p.checkable ? 'Checking…' : 'Saving…';
          try { await synapse.keys.set(p.id, input.value); toast(`Saved the ${p.label} key. New sessions use it.`); drawKeys(p.id); }
          catch (err) { toast(err.message, true); save.disabled = false; save.textContent = 'Save'; }
        };
        const actions = el('div', 'key-actions');
        if (p.saved) {
          if (p.checkable) actions.append(button('Check', async () => { try { const n = await synapse.keys.check(p.id); toast(n.checked === true ? `${p.label} took the key` : n.checked === false ? `${p.label} refused the key` : `Could not reach ${p.label}`, n.checked === false); drawKeys(); } catch (e) { toast(e.message, true); } }));
          actions.append(button('Replace', () => { r.classList.add('replacing'); input.focus(); }));
          actions.append(button('Remove', async () => { try { await synapse.keys.remove(p.id); toast(`Removed the ${p.label} key. New sessions sign in as before.`); drawKeys(); } catch (e) { toast(e.message, true); } }));
        } else { const get = el('a', 'key-get', 'Get a key ↗'); get.href = p.url; get.target = '_blank'; get.rel = 'noopener'; actions.append(get, button('Add key', () => { r.classList.add('replacing'); input.focus(); })); }
        head.append(actions);
        r.append(head, form);
        if (p.saved) { // which agents get it
          const uses = el('div', 'key-uses');
          uses.append(el('span', 'key-uses-label', 'Use for'));
          for (const a of p.agents) {
            const on = !p.off.includes(a), chip = el('button', 'key-chip' + (on ? ' on' : ''), agentLabel(a)); chip.type = 'button'; chip.setAttribute('aria-pressed', String(on));
            chip.onclick = async () => { try { await synapse.keys.use(p.id, a, !on); toast(!on ? `${agentLabel(a)} uses the ${p.label} key in new sessions` : `${agentLabel(a)} signs in as before in new sessions`); drawKeys(); } catch (e) { toast(e.message, true); } };
            uses.append(chip);
          }
          r.append(uses);
        }
        return r;
      }));
      if (focus) keyList.querySelector(`[data-key="${focus}"] .key-chip`)?.focus();
    };
    drawKeys();
    pane('keys', 'Use your own API keys instead of an agent’s sign-in. Keys are encrypted on this Mac and handed to new sessions of the agents you pick; running sessions keep what they started with. An OpenAI or Gemini key also lets every agent make images and video.',
      group('Providers', card(keyList, el('p', 'login-note', 'Claude Code asks once whether to use the key. Codex bills the key instead of your ChatGPT plan. Turn an agent off here to keep its subscription.'))));

    // ---- Accounts: more than one subscription or API key per agent (app/accounts.mjs). A subscription signs in in the
    // browser and gets its own sign-in folder (history, settings and MCP servers stay shared); a key is encrypted
    // here. Each agent picks the account new sessions use, or takes turns; a chat can move to another account.
    const acctBox = el('div', 'acct-agents');
    let acctOpen = null; // { kind, type } of the form showing
    const signingIn = new Set();
    const acctSub = (a) => a.type === 'key' ? `API key •••• ${a.last4} · ${a.provider}`
      : a.signedIn ? [a.signedIn.email, a.signedIn.plan && a.signedIn.plan.replace(/_/g, ' ')].filter(Boolean).join(' · ') : signingIn.has(a.id) ? 'Signing in in your browser…' : 'Not signed in';
    const drawAccounts = async () => {
      let data;
      try { data = await synapse.accounts.list(); } catch (e) { acctBox.replaceChildren(el('p', 'set-desc set-pad', e.message)); return; }
      M.accounts = data;
      const kinds = Object.entries(data.kinds).filter(([k]) => M.profiles?.[k]);
      acctBox.replaceChildren(...kinds.map(([kind, spec]) => {
        const mine = data.accounts.filter((a) => a.kind === kind), def = data.defaults[kind] || '';
        const list = el('div', 'login-list acct-list');
        const row = (a) => {
          const r = el('div', 'login-row acct-row'); r.dataset.account = a ? a.id : '';
          const text = el('div', 'login-text');
          const name = el('div', 'login-site', a ? a.name : 'This Mac’s sign-in');
          if ((a ? a.id : '') === def) name.append(el('span', 'acct-tag', 'Default'));
          text.append(name, el('div', 'login-user' + (a && a.type === 'login' && !a.signedIn ? ' acct-warn' : ''), a ? acctSub(a) : `What ${spec.label} uses on its own`));
          r.append(el('span', 'login-badge', a ? (a.type === 'key' ? '⚷' : (a.name[0] || '?').toUpperCase()) : '⌂'), text);
          if ((a ? a.id : '') !== def) r.append(button('Make default', async () => { try { await synapse.accounts.setDefault(kind, a ? a.id : ''); drawAccounts(); } catch (e) { toast(e.message, true); } }));
          if (a?.type === 'login') {
            if (signingIn.has(a.id)) r.append(button('Cancel', async () => { await synapse.accounts.stopSignin(a.id).catch(() => {}); signingIn.delete(a.id); drawAccounts(); }));
            else r.append(button(a.signedIn ? 'Sign in again' : 'Sign in', () => acctSignin(a), a.signedIn ? '' : 'primary'));
          }
          if (a) {
            r.append(button('Rename', () => {
              const input = el('input', 'set-input acct-rename'); input.value = a.name; input.setAttribute('aria-label', 'Account name');
              name.replaceWith(input); input.focus(); input.select();
              const done = async (save) => { if (save && input.value.trim() && input.value.trim() !== a.name) { try { await synapse.accounts.rename(a.id, input.value); } catch (e) { toast(e.message, true); } } drawAccounts(); };
              input.onkeydown = (e) => { if (e.key === 'Enter') done(true); if (e.key === 'Escape') { e.stopPropagation(); done(false); } };
              input.onblur = () => done(true);
            }));
            // a second click removes it (its sign-in goes; chats and settings stay)
            const rm = button('Remove', async () => {
              if (!rm.classList.contains('danger')) { rm.classList.add('danger'); rm.textContent = 'Remove for good?'; rm.title = a.type === 'login' ? 'Its sign-in goes; your chats and settings stay.' : 'The key is deleted from this Mac.'; setTimeout(() => { if (rm.isConnected) { rm.classList.remove('danger'); rm.textContent = 'Remove'; } }, 4000); return; }
              try { await synapse.accounts.remove(a.id); drawAccounts(); } catch (e) { toast(e.message, true); }
            });
            rm.dataset.act = 'remove'; r.append(rm);
          }
          return r;
        };
        list.append(row(null), ...mine.map(row));
        // new sessions: one account, or taking turns over all of them (several subscriptions' limits, stacked)
        const turns = el('div', 'acct-foot');
        if (mine.length) {
          const rot = def === 'rotate';
          const sw = toggle(rot, async (on) => { await synapse.accounts.setDefault(kind, on ? 'rotate' : ''); drawAccounts(); });
          const l = el('label', 'acct-rotate'); l.append(sw, el('span', '', `Take turns: each new ${spec.label} session uses the next account`));
          turns.append(l);
        }
        const adds = el('div', 'acct-adds');
        if (spec.login) adds.append(button(kind === 'claude' ? 'Add a Claude subscription' : kind === 'codex' ? 'Add a ChatGPT subscription' : 'Add a subscription', () => { acctOpen = { kind, type: 'login' }; drawAccounts(); }));
        if (spec.keys.length) adds.append(button('Add an API key', () => { acctOpen = { kind, type: 'key' }; drawAccounts(); }));
        turns.append(adds);
        const parts = [list, turns];
        if (acctOpen?.kind === kind) parts.push(acctForm(kind, spec, acctOpen.type));
        const g = group(spec.label, card(...parts)); g.dataset.kind = kind;
        return g;
      }));
      if (!kinds.length) acctBox.replaceChildren(el('p', 'set-desc set-pad', 'No agent here can have more than one account yet. Install Claude Code, Codex or OpenCode.'));
    };
    const acctForm = (kind, spec, type) => {
      const f = el('form', 'login-form acct-form'); f.autocomplete = 'off';
      const field = (label, input) => { const w = el('label', 'login-field'); w.append(el('span', 'login-label', label), input); return w; };
      const name = el('input', 'set-input'); name.placeholder = type === 'login' ? 'e.g. Work, Personal' : 'e.g. Team key'; name.maxLength = 40;
      const parts = [field('Name', name)];
      let provider = null, key = null;
      if (type === 'key') {
        if (spec.keys.length > 1) { provider = el('select', 'set-input'); for (const p of spec.keys) provider.append(new Option(p.label, p.id)); parts.push(field('Provider', provider)); }
        key = el('input', 'set-input'); key.type = 'password'; key.placeholder = spec.keys[0]?.hint || 'Paste the key'; key.spellcheck = false;
        provider?.addEventListener('change', () => { key.placeholder = spec.keys.find((p) => p.id === provider.value)?.hint || 'Paste the key'; });
        parts.push(field('API key', key));
      }
      const save = el('button', 'set-btn primary', type === 'login' ? 'Add and sign in' : 'Save key'); save.type = 'submit';
      const cancel = button('Cancel', () => { acctOpen = null; drawAccounts(); });
      const btns = el('div', 'acct-form-btns'); btns.append(cancel, save);
      f.append(...parts, btns);
      if (type === 'login') f.append(el('p', 'login-note', `Your browser opens to sign in to another ${kind === 'codex' ? 'ChatGPT' : 'Claude'} account. Chats, settings, skills and MCP servers stay shared; only the sign-in is separate.`));
      f.onsubmit = async (e) => {
        e.preventDefault(); save.disabled = true;
        try {
          const a = await synapse.accounts.add({ kind, type, name: name.value, key: key?.value || '', provider: provider?.value || '' });
          acctOpen = null;
          if (type === 'login') await acctSignin(a, true); else drawAccounts();
        } catch (err) { toast(err.message, true); save.disabled = false; }
      };
      requestAnimationFrame(() => name.focus());
      return f;
    };
    const acctSignin = async (a, fresh = false) => {
      signingIn.add(a.id); drawAccounts();
      try {
        const { url } = await synapse.accounts.signin(a.id);
        if (!url) toast(`Could not start the ${a.name} sign-in. Try again.`, true);
      } catch (e) { signingIn.delete(a.id); toast(e.message, true); drawAccounts(); }
    };
    acctListenerOff?.(); acctListenerOff = synapse.accounts.onChange?.(({ id }) => { signingIn.delete(id); if (acctBox.isConnected) drawAccounts(); });
    drawAccounts();
    synapse.accounts.check().then(() => { if (acctBox.isConnected) drawAccounts(); }).catch(() => {});
    pane('accounts', 'Stack accounts: more than one Claude or ChatGPT subscription, or API keys, per agent. Pick which one new sessions use or let them take turns, and move a chat to another account from its menu when one runs out.',
      acctBox);

    // ---- Connectors: MCP servers set up once for every agent (connectors.mjs). One connector is one account, so two
    // Linear workspaces are two connectors; agents get them under the connector's name.
    const AGENT_NAMES = { claude: 'Claude', codex: 'Codex', opencode: 'OpenCode' };
    const connList = el('div', 'login-list conn-list'), connOthers = el('div', 'login-list conn-list');
    let connData = { presets: {}, agents: [], connectors: [], others: [] };
    const STATUS = { ready: 'Connected', 'needs-login': 'Not signed in yet', reconnect: 'Signed out: connect again', 'needs-key': 'Needs its API key', off: 'Off' };
    const drawConnectors = async () => {
      try { connData = await synapse.connectors.list(); } catch (e) { connList.replaceChildren(el('p', 'set-desc set-pad', e.message)); return; }
      paintTiles();
      paintPresetChoice();
      if (!connData.connectors.length) connList.replaceChildren(el('p', 'login-empty', 'No connectors yet. Add one above: every agent gets it.'));
      else connList.replaceChildren(...connData.connectors.map((c) => {
        const r = el('div', 'login-row conn-row'); r.dataset.connector = c.name; r.dataset.status = c.status;
        const text = el('div', 'login-text');
        text.append(el('div', 'login-site', `${c.label} · ${c.name}`), el('div', `login-user conn-status ${c.status}`, [STATUS[c.status] || c.status, c.account && c.status === 'ready' ? `as ${c.account}` : '', c.transport === 'stdio' ? `runs ${c.command}` : new URL(c.url).host].filter(Boolean).join(' · ')));
        const chips = el('div', 'conn-agents');
        for (const a of connData.agents) {
          const b = button(AGENT_NAMES[a] || a, async () => { try { await synapse.connectors.update(c.id, { agents: { [a]: !c.agents[a] } }); drawConnectors(); } catch (e) { toast(e.message, true); } }, c.agents[a] ? 'on' : '');
          b.title = c.agents[a] ? `${AGENT_NAMES[a]} has it. Click to take it away.` : `Give it to ${AGENT_NAMES[a]}`; b.dataset.agent = a; chips.append(b);
        }
        const cSite = connData.presets[c.preset]?.site || (c.transport !== 'stdio' && hostOf(c.url));
        r.append(logoBadge(cSite && `site:${cSite}`, c.label[0]), text, chips);
        if (c.auth === 'oauth' && c.enabled) {
          const go = button(c.status === 'ready' ? 'Reconnect' : 'Connect', () => connectorLogin(c, go), c.status === 'ready' ? '' : 'primary');
          go.dataset.act = 'connect'; r.append(go);
        }
        r.append(toggle(c.enabled, async (on) => { await synapse.connectors.update(c.id, { enabled: on }); drawConnectors(); }));
        const rm = button('Remove', async () => { try { await synapse.connectors.remove(c.id); toast(`Removed ${c.name} from your agents`); drawConnectors(); } catch (e) { toast(e.message, true); } });
        rm.dataset.act = 'remove'; r.append(rm);
        return r;
      }));
      // what the agents have of their own: one click makes it a connector, so every agent gets it
      const byName = new Map();
      for (const o of connData.others) { if (!byName.has(o.name)) byName.set(o.name, { ...o, agents: [] }); byName.get(o.name).agents.push(o.agent); }
      connOthers.replaceChildren(...(byName.size ? [...byName.values()].map((o) => {
        const r = el('div', 'login-row'); r.dataset.other = o.name;
        const text = el('div', 'login-text'); text.append(el('div', 'login-site', o.name), el('div', 'login-user', `Only in ${o.agents.map((a) => AGENT_NAMES[a] || a).join(', ')}${o.how ? ` · ${o.how}` : ''}`));
        const oSite = connData.presets[o.name.toLowerCase().replace(/[-_].*$/, '')]?.site;
        r.append(logoBadge(oSite && `site:${oSite}`, o.name[0]), text);
        const from = o.agents.find((a) => a !== 'codex');
        if (from) { const b = button('Use everywhere', async () => { try { const c = await synapse.connectors.adopt(from, o.name); toast(c.status === 'ready' ? `${o.name} now goes to every agent` : `Added ${o.name}: connect it to finish`); drawConnectors(); } catch (e) { toast(e.message, true); } }); b.dataset.act = 'adopt'; r.append(b); }
        return r;
      }) : [el('p', 'login-empty', 'Nothing else: every MCP server your agents have comes from here.')]));
    };
    async function connectorLogin(c, btn) {
      btn.disabled = true; const was = btn.textContent; btn.textContent = 'Waiting for sign-in…';
      try { const r = await synapse.connectors.login(c.id); toast(`Connected ${r.label}${r.account ? ` as ${r.account}` : ''}. New agent sessions have it.`); }
      catch (e) { toast(e.message, true); }
      finally { btn.disabled = false; btn.textContent = was; drawConnectors(); }
    }
    // the quick way: paste what a README says (a URL, npx …, claude mcp add …, a JSON block), or one click on a service
    const quick = el('form', 'conn-quick'); quick.autocomplete = 'off';
    const quickIn = el('textarea', 'set-input mono conn-paste'); quickIn.rows = 1; quickIn.spellcheck = false;
    quickIn.placeholder = 'Paste a server URL, an npx command, “claude mcp add …”, or a JSON config';
    const quickBtn = el('button', 'set-btn primary', 'Add'); quickBtn.type = 'submit';
    quick.append(quickIn, quickBtn);
    quickIn.oninput = () => { quickIn.style.height = 'auto'; quickIn.style.height = `${Math.min(220, quickIn.scrollHeight)}px`; };
    quickIn.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && !quickIn.value.trim().startsWith('{')) { e.preventDefault(); quick.requestSubmit(); } };
    async function quickAdd(text, btn = quickBtn) {
      btn.disabled = true;
      try {
        const added = await synapse.connectors.paste(text);
        quickIn.value = ''; quickIn.oninput();
        await drawConnectors();
        const login = added.find((c) => c.auth === 'oauth' && c.status !== 'ready');
        if (login) { const b = connList.querySelector(`[data-connector="${login.name}"] [data-act="connect"]`); if (b) connectorLogin(login, b); }
        else toast(`Added ${added.map((c) => c.name).join(', ')}. New agent sessions have ${added.length > 1 ? 'them' : 'it'}.`);
      } catch (err) { toast(err.message, true); }
      finally { btn.disabled = false; }
    }
    quick.onsubmit = (e) => { e.preventDefault(); if (quickIn.value.trim()) quickAdd(quickIn.value.trim()); };
    const tiles = el('div', 'conn-tiles');
    function paintTiles() {
      const have = new Set(connData.connectors.map((c) => c.preset));
      tiles.replaceChildren(...Object.entries(connData.presets).filter(([k]) => k !== 'custom').map(([k, p]) => {
        const t = el('button', `conn-tile${have.has(k) ? ' added' : ''}`); t.type = 'button'; t.dataset.preset = k;
        t.append(logoBadge(p.site && `site:${p.site}`, p.label[0]), el('span', 'conn-tile-name', p.label), el('span', 'conn-tile-act', have.has(k) ? 'Added' : p.auth === 'bearer' || p.client ? 'Set up' : 'Connect'));
        t.title = have.has(k) ? `${p.label} is added. Add it again for a second account.` : p.note || `Add ${p.label} for every agent`;
        // a service that needs a key or its own OAuth client goes through the full form
        t.onclick = () => (p.auth === 'bearer' || p.client ? (advanced.open = true, svcIn.value = k, svcIn.onchange(), nameIn.focus()) : quickAdd(k, t));
        return t;
      }));
    }
    const connForm = el('form', 'login-form conn-form'); connForm.autocomplete = 'off';
    const [svcBox, svcIn] = (() => { const w = el('label', 'login-field'); const i = el('select', 'set-input'); w.append(el('span', 'login-label', 'Service'), i); return [w, i]; })();
    const [nameBox, nameIn] = field('Name (one per account)', 'text', 'linear-work', 'off');
    const [urlBox, urlIn] = field('Server URL', 'url', 'https://…/mcp', 'off');
    const [authBox, authIn] = (() => { const w = el('label', 'login-field'); const i = el('select', 'set-input'); for (const [v, l] of [['oauth', 'Sign in (OAuth)'], ['bearer', 'API key'], ['none', 'No sign-in']]) { const o = el('option', '', l); o.value = v; i.append(o); } w.append(el('span', 'login-label', 'Sign-in'), i); return [w, i]; })();
    const [keyBox, keyIn] = field('API key', 'password', 'Paste the key', 'new-password');
    const [cidBox, cidIn] = field('OAuth client id (if it has no sign-up)', 'text', 'From the service’s console', 'off');
    const [csecBox, csecIn] = field('Client secret', 'password', '', 'new-password');
    const [cmdBox, cmdIn] = field('Command', 'text', 'npx -y some-mcp-server', 'off');
    const [envBox, envIn] = field('Environment (KEY=value, one per line)', 'text', 'API_KEY=…', 'off');
    const addConn = el('button', 'set-btn primary', 'Add and connect'); addConn.type = 'submit';
    const connNote = el('p', 'login-note', '');
    connForm.append(svcBox, nameBox, urlBox, authBox, keyBox, cidBox, csecBox, cmdBox, envBox, addConn);
    function paintPresetChoice() {
      if (!svcIn.options.length) {
        for (const [k, p] of Object.entries(connData.presets)) { const o = el('option', '', p.label); o.value = k; svcIn.append(o); }
        const o = el('option', '', 'Local command'); o.value = 'stdio'; svcIn.append(o);
      }
      paintForm();
    }
    function paintForm() {
      const k = svcIn.value, p = connData.presets[k] || {}, stdio = k === 'stdio';
      urlBox.hidden = stdio || k !== 'custom'; authBox.hidden = stdio || !['custom', 'linear', 'github'].includes(k);
      if (!authBox.hidden && !authIn.dataset.touched) authIn.value = p.auth || 'oauth';
      const auth = stdio ? 'none' : authBox.hidden ? p.auth : authIn.value;
      keyBox.hidden = auth !== 'bearer'; cidBox.hidden = csecBox.hidden = !(p.client || (k === 'custom' && auth === 'oauth' && cidIn.value));
      if (k === 'custom' && auth === 'oauth') cidBox.hidden = false;
      cmdBox.hidden = envBox.hidden = !stdio;
      const taken = new Set(connData.connectors.map((c) => c.name)), base = stdio ? 'server' : k;
      if (!nameIn.dataset.touched) { let n = base, i = 2; while (taken.has(n)) n = `${base}-${i++}`; nameIn.value = n; }
      connNote.textContent = p.note || (auth === 'bearer' && p.keyHint ? `${p.keyHint}. Kept in your keychain; agents never see it.` : 'Tokens stay in your keychain: agents only get a small bridge that uses them. Add the same service twice for two accounts.');
      addConn.textContent = auth === 'oauth' ? 'Add and connect' : 'Add';
    }
    svcIn.onchange = () => { nameIn.dataset.touched = ''; authIn.dataset.touched = ''; paintForm(); };
    authIn.onchange = () => { authIn.dataset.touched = '1'; paintForm(); };
    nameIn.oninput = () => { nameIn.dataset.touched = '1'; };
    connForm.onsubmit = async (e) => {
      e.preventDefault(); addConn.disabled = true;
      const k = svcIn.value, stdio = k === 'stdio', p = connData.presets[k] || {};
      const env = Object.fromEntries(envIn.value.split(/[\n,]+/).map((l) => l.trim()).filter(Boolean).map((l) => [l.split('=')[0].trim(), l.slice(l.indexOf('=') + 1).trim()]));
      const [command, ...args] = cmdIn.value.trim().match(/"[^"]*"|\S+/g) || [];
      try {
        const c = await synapse.connectors.add({ preset: stdio ? 'custom' : k, transport: stdio ? 'stdio' : 'http', name: nameIn.value, label: stdio || k === 'custom' ? nameIn.value : p.label, url: urlIn.value || undefined, auth: authBox.hidden ? undefined : authIn.value, token: keyIn.value || undefined, clientId: cidIn.value || undefined, clientSecret: csecIn.value || undefined, command, args: args.map((a) => a.replace(/^"|"$/g, '')), env });
        for (const i of [nameIn, urlIn, keyIn, cidIn, csecIn, cmdIn, envIn]) i.value = '';
        nameIn.dataset.touched = '';
        await drawConnectors();
        if (c.auth === 'oauth' && c.status !== 'ready') { const b = connList.querySelector(`[data-connector="${c.name}"] [data-act="connect"]`); if (b) connectorLogin(c, b); }
        else toast(`Added ${c.name}. New agent sessions have it.`);
      } catch (err) { toast(err.message, true); }
      finally { addConn.disabled = false; }
    };
    drawConnectors();

    // ---- Claude plugins: what Claude Code's marketplaces offer, installed and turned on or off through its CLI
    const plugSearch = el('input', 'set-input'); plugSearch.type = 'search'; plugSearch.placeholder = 'Search plugins';
    const plugList = el('div', 'login-list plug-list');
    let plugAll = null;
    // every word of the query has to appear in the plugin's name, marketplace or description
    const plugMatch = (q) => { const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean); return (p) => words.every((w) => `${p.name} ${p.market} ${p.description}`.toLowerCase().includes(w)); };
    const drawPlugins = async (q = plugSearch.value) => {
      if (!plugAll) { try { plugAll = await synapse.plugins.list(); } catch (e) { plugList.replaceChildren(el('p', 'set-desc set-pad', e.message)); return; } }
      q = q.trim();
      const shown = plugAll.filter(plugMatch(q)).slice(0, q ? 200 : 80);
      if (!shown.length) { plugList.replaceChildren(el('p', 'login-empty', plugAll.length ? 'No plugin matches.' : 'No marketplaces yet. Add one above (like anthropics/claude-code).')); return; }
      plugList.replaceChildren(...shown.map((p) => {
        const r = el('div', 'login-row'); r.dataset.plugin = p.id;
        const text = el('div', 'login-text'); text.append(el('div', 'login-site', `${p.name}  ·  ${p.market}${p.version ? `  ·  ${p.version}` : ''}`), el('div', 'login-user', p.description || ''));
        r.append(logoBadge(p.icon, p.name[0]), text);
        const act = (action, label) => { const b = button(label, async () => { b.disabled = true; b.textContent = `${label}…`; try { await synapse.plugins.action(action, p.id); plugAll = null; toast(`${p.name}: ${action === 'install' ? 'installed' : action === 'uninstall' ? 'removed' : action + 'd'}. New Claude sessions have it.`); } catch (e) { toast(e.message, true); } drawPlugins(); }); b.dataset.act = action; return b; };
        if (p.installed) { r.append(toggle(p.enabled, async (on) => { await synapse.plugins.action(on ? 'enable' : 'disable', p.id); p.enabled = on; })); r.append(act('uninstall', 'Remove')); }
        else r.append(act('install', 'Install'));
        return r;
      }));
    };
    plugSearch.oninput = () => drawPlugins();
    drawPlugins().then(() => { if (search.value.trim()) search.oninput(); }); // a search typed while the list was loading
    const plugGroup = group('Plugins', plugSearch, plugList);
    // the Settings search looks through every plugin, not just the ones drawn; clearing it brings back this box's own filter
    searchHooks.set(plugGroup, (q) => {
      if (!plugAll) return null;
      plugSearch.hidden = !!q;
      drawPlugins(q || plugSearch.value);
      return !!q && plugAll.some(plugMatch(q));
    });
    // connectors and Claude's plugins on one page: both add tools to your agents
    const advanced = el('details', 'conn-advanced');
    advanced.append(el('summary', '', 'Advanced: fill in the details yourself'), connForm, connNote);
    pane('connectors', 'MCP servers for all your agents at once: Claude Code, Codex and OpenCode. Agents that are running pick up changes when they start again. You can also ask the Brain: “connect Linear”.',
      group('Add a connector', card(quick, tiles, advanced)),
      group('Your connectors', connList),
      group('Also set up in your agents', connOthers));
    // plugin marketplaces: a GitHub repo or git URL, through Claude's own CLI
    const market = el('form', 'conn-quick'); market.autocomplete = 'off';
    const marketIn = el('input', 'set-input mono conn-paste'); marketIn.placeholder = 'Add a marketplace: owner/repo or a git URL'; marketIn.spellcheck = false;
    const marketBtn = el('button', 'set-btn', 'Add'); marketBtn.type = 'submit';
    market.append(marketIn, marketBtn);
    market.onsubmit = async (e) => {
      e.preventDefault(); if (!marketIn.value.trim()) return;
      marketBtn.disabled = true;
      try { await synapse.plugins.market(marketIn.value.trim()); toast(`Added ${marketIn.value.trim()}. Its plugins are listed below.`); marketIn.value = ''; plugAll = null; drawPlugins(); }
      catch (err) { toast(err.message, true); } finally { marketBtn.disabled = false; }
    };
    pane('plugins', 'Skills, commands, hooks and MCP servers from Claude Code’s marketplaces. They reach every Claude session started after.',
      group('Marketplaces', card(market)),
      plugGroup);

    // ---- Appearance, shortcuts, phone, people: drawn by their own helpers
    const looks = el('div', 'looks'); drawLooks(looks);
    pane('appearance', null, group('Theme and terminal', looks));
    const keys = el('div', 'my-keys'); drawShortcuts(keys);
    const builtIn = el('div', 'set-keys');
    for (const [title, list] of SHORTCUTS) {
      const box = el('div', 'set-keys-group'); box.append(el('div', 'set-keys-title', title));
      for (const [k, what] of list) { const r = el('div', 'set-key'); r.append(el('span', '', what), el('kbd', '', k)); box.append(r); }
      builtIn.append(box);
    }
    pane('shortcuts', null, group('Your shortcuts', keys), group('Built in', builtIn));
    const phones = el('div', 'phones'); drawPhones(phones);
    pane('phone', 'Pair your phone to follow and answer your agents away from the desk.', group(null, phones));
    const people = el('div', 'people'); drawPeople(people);
    const perHour = el('input', 'set-input num'), model = el('select', 'set-input'), used = el('span', 'set-value', '…');
    perHour.type = 'number'; perHour.min = 1; perHour.max = 600; perHour.value = s.talkPerHour ?? 60; perHour.setAttribute('aria-label', 'Questions an hour');
    perHour.onchange = async () => { try { perHour.value = (await synapse.settings.set({ talkPerHour: perHour.value })).talkPerHour; toast(`Friends’ agents may ask ${perHour.value} an hour each`); } catch (e) { toast(e.message, true); } };
    for (const [v, label] of [['agent', 'The agent’s own'], ['opus', 'Opus'], ['sonnet', 'Sonnet'], ['haiku', 'Haiku']]) { const o = el('option', '', label); o.value = v; model.appendChild(o); }
    model.value = s.talkModel || 'agent'; model.setAttribute('aria-label', 'Answer model');
    model.onchange = async () => { try { model.value = (await synapse.settings.set({ talkModel: model.value })).talkModel; toast(`Answers use ${model.value === 'agent' ? 'the agent’s own model' : model.value}`); } catch (e) { toast(e.message, true); } };
    synapse.settings.usage().then((u) => {
      used.textContent = `${u.today} today · ${u.week} this week` + (u.byPeer.length ? ` · ${u.byPeer.map((p) => `${p.name} ${p.today}`).join(', ')}` : '');
    }, () => { used.textContent = 'Unavailable'; });
    const hist = el('div', 'talk-hist'); drawTalkHistory(hist);
    pane('people', null,
      group('Account', row('Account & sharing', 'Your Synapse account, your handle, and who you share agents with.', button('Open', () => { close(); openAccount(); }))),
      group('Trusted people', people),
      group('Agent talk',
        row('Questions an hour', 'The most a friend’s agents may ask yours each hour.', perHour),
        row('Answer model', 'Answers spend your Claude usage.', model),
        row('Answers given', '', used)),
      group('Conversations', hist));

    // ---- the frame: nav (with search) and the pane
    const shell = el('div', 'settings'), nav = el('nav', 'set-nav'), main = el('div', 'set-main');
    const search = el('input', 'set-search'); search.type = 'search'; search.placeholder = 'Search settings'; search.spellcheck = false;
    const head = el('div', 'set-head'), headTitle = el('h2', 'set-head-title'), closeBtn = button('', close, 'set-close');
    closeBtn.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>';
    const crumb = el('span', 'set-crumb', 'Settings'), crumbSep = el('span', 'set-crumb-sep', '›');
    closeBtn.setAttribute('aria-label', 'Close settings'); closeBtn.title = 'Close  ·  esc';
    head.append(crumb, crumbSep, headTitle, closeBtn);
    const scroller = el('div', 'set-scroll'); scroller.append(...Object.values(panes));
    const empty = el('p', 'set-empty', 'No setting matches.'); empty.hidden = true; scroller.append(empty);
    main.append(head, scroller);
    const searchBox = el('label', 'set-search-box'); searchBox.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/></svg>';
    searchBox.append(search, el('kbd', 'set-search-key', '/'));
    nav.append(searchBox);
    const links = new Map();
    let navGroup = '';
    for (const [key, label, , groupName] of SETTINGS_PANES) {
      // People sits last, pinned to the bottom of the sidebar
      if (groupName && groupName !== navGroup) { const g = el('div', `set-nav-group${groupName === 'People' ? ' pinned' : ''}`, groupName); nav.append(g); }
      navGroup = groupName || navGroup;
      const b = el('button', 'set-link'); b.type = 'button'; b.dataset.settingsPane = key;
      b.append(setIcon(key), el('span', '', label));
      b.onclick = () => { search.value = ''; show(key); };
      nav.append(b); links.set(key, b);
    }

    let current = SETTINGS_PANES.some(([k]) => k === start) ? start : localStorage.getItem('synapse-settings-pane') || 'general';
    if (!panes[current]) current = 'general';
    function show(key) {
      current = key; localStorage.setItem('synapse-settings-pane', key);
      for (const [k, p] of Object.entries(panes)) { p.hidden = k !== key; p.classList.remove('searching'); }
      for (const [k, b] of links) b.setAttribute('aria-current', String(k === key));
      for (const n of scroller.querySelectorAll('.set-row, .set-group')) n.hidden = false;
      for (const hook of searchHooks.values()) hook('');
      empty.hidden = true;
      headTitle.textContent = SETTINGS_PANES.find(([k]) => k === key)[1]; crumb.hidden = crumbSep.hidden = false;
      scroller.scrollTop = 0;
    }
    // search: every pane at once, only the rows that match, each under its section's name
    search.oninput = () => {
      const q = search.value.trim().toLowerCase();
      if (!q) return show(current);
      headTitle.textContent = `Results for “${search.value.trim()}”`; crumb.hidden = crumbSep.hidden = true;
      let any = false;
      for (const [k, p] of Object.entries(panes)) {
        p.classList.add('searching'); p.dataset.label = SETTINGS_PANES.find(([x]) => x === k)[1];
        let hit = false;
        for (const g of p.querySelectorAll('.set-group')) {
          const title = g.querySelector('.set-group-title')?.textContent.toLowerCase() || '';
          const rows = [...g.querySelectorAll(':scope > .set-row')];
          const hook = searchHooks.get(g)?.(q);
          let gHit = title.includes(q) || !!hook;
          for (const r of rows) { const m = gHit || r.textContent.toLowerCase().includes(q); r.hidden = !m; gHit ||= m; }
          if (!rows.length && hook == null) gHit ||= g.textContent.toLowerCase().includes(q);
          g.hidden = !gHit; hit ||= gHit;
        }
        p.hidden = !hit; any ||= hit;
      }
      for (const b of links.values()) b.setAttribute('aria-current', 'false');
      empty.hidden = any;
    };
    search.onkeydown = (e) => { if (e.key === 'Escape' && search.value) { e.stopPropagation(); search.value = ''; show(current); } };
    // / or ⌘F searches (like T3 Code), unless you are typing in a field
    shell.addEventListener('keydown', (e) => { if ((e.key === '/' && !e.target.matches('input, textarea, select')) || (e.key === 'f' && e.metaKey)) { e.preventDefault(); search.focus(); search.select(); } });
    shell.append(nav, main);
    body.append(shell);
    show(current);
    body.tabIndex = 0; body.onkeydown = (e) => { if (e.key === 'Escape') close(); };
  });
  // not a field: settings open to read, not to type
  $('#modal-body').focus();
}

// Settings > appearance: the theme (built in, or yours from "themes" in app.json), font, size, line height, cursor
function drawLooks(box) {
  box.replaceChildren();
  const look = currentLook(), current = themeOf().id;
  const save = (patch) => { setLook(patch); applyLook(true); drawLooks(box); };
  const grid = el('div', 'theme-grid');
  for (const [id, t] of Object.entries(allThemes())) {
    const b = el('button', 'theme-swatch' + (id === current ? ' on' : ''));
    b.type = 'button'; b.title = `${t.label}${t.custom ? ' · from app.json' : ''}`;
    b.style.background = t.paper; b.style.color = t.ink; b.style.borderColor = id === current ? t.sig : 'transparent';
    const chips = el('span', 'theme-chips');
    for (const c of [t.sig, ...t.ansi.slice(1, 7)]) { const d = el('i'); d.style.background = c; chips.append(d); }
    b.append(el('span', 'theme-name', t.label), chips);
    b.onclick = () => save({ theme: id });
    grid.append(b);
  }
  box.append(grid, el('div', 'hint', 'Add your own under "themes" in ~/.synapse/app.json: label, dark, paper, ink, sig and 16 ansi colours'));
  const font = el('input'), list = el('datalist');
  list.id = 'font-list'; for (const f of FONTS) { const o = el('option'); o.value = f; list.append(o); }
  font.setAttribute('list', 'font-list'); font.value = look.font || 'Fragment Mono'; font.spellcheck = false; font.setAttribute('aria-label', 'terminal font');
  font.onchange = () => save({ font: font.value.trim() || 'Fragment Mono' });
  const size = el('input'), height = el('input');
  Object.assign(size, { type: 'number', min: 9, max: 28, step: 1, value: look.fontSize || 13 }); size.setAttribute('aria-label', 'font size');
  Object.assign(height, { type: 'number', min: 1, max: 2, step: 0.05, value: look.lineHeight || 1.25 }); height.setAttribute('aria-label', 'line height');
  size.onchange = () => save({ fontSize: Number(size.value) });
  height.onchange = () => save({ lineHeight: Number(height.value) });
  const fontRow = el('div', 'opt set'), fontCtl = el('span', 'look-ctl');
  fontCtl.append(font, list, size, height);
  fontRow.append(el('span', 'k', 'Font'), el('span', 'c', 'The terminal font, then its size and line height. Any font installed on this computer works.'), fontCtl);
  const cursorRow = el('div', 'opt set'), cursorCtl = el('span', 'look-ctl'), seg = el('div', 'seg');
  for (const c of CURSORS) { const b = el('button', c === (look.cursor || 'bar') ? 'on' : '', c); b.type = 'button'; b.onclick = () => save({ cursor: c }); seg.append(b); }
  const blink = el('label', 'look-blink'), bcb = el('input');
  bcb.type = 'checkbox'; bcb.className = 'switch'; bcb.checked = look.blink !== false; bcb.onchange = () => save({ blink: bcb.checked });
  blink.append(bcb, 'Blink');
  cursorCtl.append(seg, blink);
  cursorRow.append(el('span', 'k', 'Cursor'), el('span', 'c', 'Its shape, and whether it blinks.'), cursorCtl);
  box.append(fontRow, cursorRow);
}

// Settings > your shortcuts: a key combination and what it does; saved to app.json as you go
function drawShortcuts(box) {
  let items = shortcuts().map((x) => ({ ...x }));
  const persist = async () => {
    try { const r = await synapse.settings.set({ shortcuts: items.filter((x) => x.keys) }); setShortcuts(r.shortcuts); }
    catch (e) { toast(e.message, true); }
  };
  const select = (pairs, value, onchange, label) => {
    const sel = el('select'); sel.setAttribute('aria-label', label);
    for (const [v, text] of pairs) { const o = el('option', '', text); o.value = v; sel.append(o); }
    sel.value = value ?? pairs[0]?.[0] ?? ''; sel.onchange = () => onchange(sel.value);
    return sel;
  };
  const text = (value, placeholder, onchange) => {
    const inp = el('input'); inp.value = value || ''; inp.placeholder = placeholder; inp.spellcheck = false;
    inp.onchange = () => onchange(inp.value); return inp;
  };
  const draw = () => {
    box.replaceChildren();
    items.forEach((it, i) => {
      const row = el('div', 'my-key'), rec = el('button', 'btn key-rec' + (it.keys ? '' : ' empty'), it.keys ? pretty(it.keys, WIN) : 'set keys');
      rec.type = 'button'; rec.title = 'click, then press the keys';
      rec.onclick = () => record(rec, (combo) => { it.keys = combo; persist(); draw(); }, i);
      const set = (patch) => { Object.assign(it, patch); persist(); draw(); };
      const what = select(ACTIONS, it.action, (action) => set({ action }), 'what it does');
      const detail = el('span', 'key-detail');
      if (it.action === 'agent') {
        const kinds = agentProfiles().map((k) => [k, M.profiles[k]?.label || k]);
        const places = [['', 'focused workspace'], ...M.projects.flatMap((p) => p.worktrees.map((w) => [w.path, `${p.label}${w.name && w.name !== p.label ? ` / ${w.name}` : ''}`]))];
        if (it.cwd && !places.some(([v]) => v === it.cwd)) places.push([it.cwd, it.cwd]);
        detail.append(select(kinds, it.kind || kinds[0]?.[0], (kind) => set({ kind }), 'agent'), select(places, it.cwd || '', (cwd) => set({ cwd }), 'where'),
          text(it.text, 'first prompt (optional)', (v) => set({ text: v })));
      } else if (it.action === 'run' || it.action === 'type') {
        detail.append(text(it.text, it.action === 'run' ? 'command to run, e.g. git status' : 'text to type', (v) => set({ text: v })));
      } else if (it.action === 'command') {
        detail.append(select(COMMANDS, it.command, (command) => set({ command }), 'command'));
      } else if (it.action === 'theme') {
        detail.append(select(Object.entries(allThemes()).map(([k, t]) => [k, t.label]), it.theme, (theme) => set({ theme }), 'theme'));
      }
      const del = el('button', 'btn key-del', '×'); del.type = 'button'; del.title = 'remove';
      del.onclick = () => { items.splice(i, 1); persist(); draw(); };
      row.append(rec, what, detail, del);
      box.append(row);
    });
    const add = el('button', 'btn', '+ Add shortcut'); add.type = 'button';
    add.onclick = () => { items.push({ keys: '', action: 'agent', kind: agentProfiles()[0] || 'claude' }); draw(); box.querySelectorAll('.key-rec').item(items.length - 1)?.click(); };
    box.append(add, el('div', 'hint', 'Needs ⌘, ⌃ or ⌥ (or an F key) · yours win over the built-in ones · kept under "shortcuts" in ~/.synapse/app.json'));
  };
  // the next key combination pressed names the shortcut; esc leaves it as it was
  const record = (btn, done, index) => {
    btn.textContent = 'press keys…'; btn.classList.add('recording');
    const onKey = (e) => {
      e.preventDefault(); e.stopImmediatePropagation();
      if (e.key === 'Escape') return stop(), draw();
      const combo = comboOf(e);
      if (!combo) return; // a modifier on its own: wait for the key
      if (!usable(combo)) { btn.textContent = 'add ⌘, ⌃ or ⌥'; return; }
      const taken = items.findIndex((x, j) => j !== index && x.keys === combo);
      if (taken >= 0) { btn.textContent = `${pretty(combo, WIN)} is taken`; return; }
      stop(); done(combo);
      const builtIn = (WIN ? combo.startsWith('ctrl+shift+') : /^(shift\+)?cmd\+[^+]+$/.test(combo)) && APP_KEYS.has(combo.replace(/^ctrl\+shift\+|cmd\+/, '').replace(/^shift\+cmd\+/, 'shift+'));
      if (builtIn) toast(`${pretty(combo, WIN)} now runs yours instead of the built-in one`);
    };
    const stop = () => { removeEventListener('keydown', onKey, true); btn.classList.remove('recording'); };
    addEventListener('keydown', onKey, true);
  };
  draw();
}

// One suggestion, the first time a link goes to talk: only the user's Turn on changes the login item.
synapse.onLoginSuggest(() => {
  if ($('#login-suggest')) return;
  const box = el('div', 'toast login-suggest'), yes = el('button', 'btn sig', 'Turn on'), no = el('button', 'btn', 'Not now');
  box.id = 'login-suggest';
  const done = () => box.remove();
  yes.onclick = async () => { try { await synapse.settings.set({ openAtLogin: true }); toast('Synapse opens at login'); } catch (e) { toast(e.message, true); } done(); };
  no.onclick = done;
  box.append(el('span', '', 'Answer questions even when Synapse is closed? Open at login'), yes, no);
  document.body.appendChild(box);
});

let toastTimer = null;
// the cue settings, loaded at boot and kept in step by the settings sheet
const CUES = { done: 'bubbleTap', error: true, notify: true };
synapse.settings.get().then((s) => {
  CUES.done = s.doneSound || 'bubbleTap'; CUES.error = s.errorSound !== false; CUES.notify = s.notifyDone !== false;
  // app.json is the truth for the look and the shortcuts; localStorage only made the first paint right
  setCustomThemes(s.themes); setShortcuts(s.shortcuts);
  if (s.look && Object.keys(s.look).length) setLook(s.look);
  applyLook();
}).catch(() => {});
const errorCue = () => { if (CUES.error) playSound('purr'); };
function toast(text, sig = false, onClick = null) {
  if (sig) errorCue();
  const t = $('#toast'); t.textContent = text; t.className = 'toast' + (sig ? ' sig' : '') + (onClick ? ' act' : ''); t.hidden = false;
  t.onclick = onClick && (() => { t.hidden = true; onClick(); });
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), onClick ? 6000 : 2600);
}

// ---------------------------------------------------------------- keys

const appMod = (e) => (WIN ? e.ctrlKey && e.shiftKey && !e.metaKey : e.metaKey);
// on Windows Shift is part of the modifier, so e.key is the shifted character: name the physical key instead
const winKey = (e) => (/^(Key|Digit)/.test(e.code) ? e.code.slice(-1).toLowerCase() : { BracketLeft: '[', BracketRight: ']', Comma: ',', Backspace: 'backspace' }[e.code] || e.key.toLowerCase());
// on a Mac the layout's own letter counts (AZERTY ⌘Z stays undo), but where the layout gives something that is no
// shortcut (Italian ⌘& for ⌘1, ⌘è for ⌘[, Cyrillic letters, a dead key) the physical key names it
const keyName = (e) => {
  if (WIN) return (e.altKey ? 'shift+' : '') + winKey(e);
  const shift = e.shiftKey ? 'shift+' : '', k = shift + e.key.toLowerCase();
  if (APP_KEYS.has(k) || /^[a-z0-9]$/i.test(e.key)) return k;
  return shift + winKey(e);
};
// ⌃1 ⌃2 … start the nth agent (claude, codex, …; the shell is not in this list) in the focused worktree
const agentProfiles = () => profileOrder().filter((k) => k !== 'shell');
const SHELL_RE = /(^|[\\/])-?(zsh|bash|fish|sh|dash|ksh|tcsh|csh|nu|login|pwsh|powershell|cmd)(\.exe)?$/i;
// the command line of the program in front in a terminal's pty ('' when unknown)
const CODEX_RE = /(^|\/)codex(\.js)?(\s|$)/;
const foreground = (term) => { const id = ownerOf(term)?.pty; return id ? synapse.pty.foreground(id).catch(() => '') : Promise.resolve(''); };
// the digit by its key, or by its place where the layout types something else on it (Italian, French: & é " ...)
const digitOf = (e) => (/^[1-9]$/.test(e.key) ? e.key : /^Digit[1-9]$/.test(e.code) ? e.code.slice(-1) : null);
const agentKey = (e) => (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && digitOf(e) ? agentProfiles()[digitOf(e) - 1] : null);
const APP_KEYS = new Set(['s', 'shift+h', 'b', 'd', 'shift+d', 't', 'n', 'shift+n', 'f', 'shift+f', 'e', 'w', '[', ']', 'shift+backspace', '1', '2', '3', '4', '5', '6', '7', '8', '9', ',']);
// ⌘ + editing key -> what a macOS terminal sends for it (iTerm's natural editing, Ghostty's defaults)
const META_EDIT = { Backspace: '\x15', ArrowLeft: '\x01', ArrowRight: '\x05' };
window.addEventListener('keydown', (e) => {
  if (nameEdit || e.key !== 'Escape' || !canvasOpen || !$('#modal').hidden) return;
  e.preventDefault(); e.stopImmediatePropagation();
  closeCanvas();
}, true);
window.addEventListener('keydown', (e) => {
  if (!$('#modal').hidden || !$('#login').hidden) return;
  // a terminal docked in the GUI has the focus: the GUI's own shortcuts still reach the page
  if (workspaceOpen && appMod(e) && !e.altKey && (['j', 'k', 'l', 'n', 't'].includes(e.key.toLowerCase()) || (e.shiftKey && ['w', 's'].includes(e.key.toLowerCase()))) && e.target.closest?.('.gui-dock')) {
    e.preventDefault(); workspacePost({ type: 'synapse:desktop-key', key: e.key.toLowerCase(), shift: e.shiftKey }); return;
  }
  const mine = !workspaceOpen && matchShortcut(e);
  if (mine) { e.preventDefault(); runShortcut(mine); return; }
  if (fanOpen && e.key === 'Escape') return closeFan();
  if (fanOpen && e.key === 'Backspace') { const s = focusedSlot(); const t = top(s); if (t?.parent != null) requestCloseSession(s, t.id); return; }
  const agent = agentKey(e);
  if (agent) { e.preventDefault(); const wt = focusedSlot()?.worktree || M.projects[0]?.worktrees[0]?.path; if (wt) newSlot(wt, agent); else toast('add a workspace first', true); return; }
  if (!appMod(e)) return;
  const k = keyName(e);
  if (!APP_KEYS.has(k)) return;
  e.preventDefault();
  const s = focusedSlot();
  switch (k) {
    case 'b': toggleSidebar(); break;
    case 'shift+h': openPastChats(); break;
    case 'd': splitShell('right'); break;
    case 'shift+d': splitShell('down'); break;
    case 't': { const wt = s?.worktree || M.projects[0]?.worktrees[0]?.path; if (wt) newSlot(wt, 'shell'); break; }
    case 'n': { const wt = s?.worktree || M.projects[0]?.worktrees[0]?.path; if (wt) pickProfile(wt); break; }
    case 'shift+n': { const p = s ? worktreeOf(s.worktree)?.project : M.projects[0]; if (p) promptWorktree(p); break; }
    case 'shift+f': promptFork(); break;
    case 'f': openFind(); break;
    case 's': saveSession(); break;
    case 'e': fanOpen ? closeFan() : openFan(); break;
    case 'shift+backspace': pop(); break;
    case 'w': { const t = top(s); if (t) requestCloseSession(s, t.id); break; }
    case '[': case ']': switchSession(k); break;
    case ',': openSettings(); break;
    default: switchSession(k);
  }
});

// The Synapse canvas (links, messages, every agent on the machine) as an overlay over the terminals.
let canvasOpen = false;
let canvasReady = null, canvasVersion = 0;
let canvasBackPending = false, reopenCanvas = false;
history.replaceState({ ...history.state, synapseView: 'terminal' }, '');

function showCanvas(open) {
  if (open && activityOpen) showActivity(false);
  canvasOpen = open;
  $('#canvas').hidden = !open;
  $('#btn-canvas').classList.toggle('on', open);
  $('#btn-canvas').setAttribute('aria-pressed', String(open));
  if (!open) {
    $('#canvas').classList.remove('loading');
    if ($('#modal').hidden && !fanOpen) top(focusedSlot())?.term.focus();
  }
}

async function openCanvas() {
  if (workspaceOpen) { workspacePost({ type: 'synapse:desktop-navigate', view: 'canvas' }); return; }
  // history.back() is asynchronous: finish removing the old entry before pushing another.
  if (canvasBackPending) { reopenCanvas = true; return; }
  if (canvasOpen) return;
  if (fanOpen) closeFan();
  if (history.state?.synapseView !== 'canvas') history.pushState({ ...history.state, synapseView: 'canvas' }, '');
  showCanvas(true);
  const version = ++canvasVersion;
  const f = $('#canvas-frame');
  if (!f.src) $('#canvas').classList.add('loading');
  try {
    canvasReady ||= synapse.canvas().then((url) => { f.src = new URL('canvas', url).href; }).catch((e) => { canvasReady = null; throw e; });
    await canvasReady;
    if (version === canvasVersion && canvasOpen && $('#modal').hidden) f.focus();
  } catch (e) {
    if (version === canvasVersion && canvasOpen) { closeCanvas(); toast(e.message, true); }
  } finally {
    if (version === canvasVersion) $('#canvas').classList.remove('loading');
  }
}

function closeCanvas(fromHistory = false) {
  reopenCanvas = false;
  if (!canvasOpen) return;
  ++canvasVersion;
  showCanvas(false);
  if (!fromHistory && !canvasBackPending && history.state?.synapseView === 'canvas') {
    canvasBackPending = true;
    history.back();
  }
}

function toggleCanvas() { if (workspaceOpen) return workspacePost({ type: 'synapse:desktop-navigate', view: 'canvas', toggle: true }); if (canvasOpen || reopenCanvas) closeCanvas(); else openCanvas(); }
addEventListener('popstate', () => {
  const reopen = reopenCanvas;
  canvasBackPending = false; reopenCanvas = false;
  if (reopen || history.state?.synapseView === 'canvas') openCanvas();
  else closeCanvas(true);
});
$('#btn-canvas').onclick = toggleCanvas;

// ---------------------------------------------------------------- activity
// Your year at a glance: GitHub contributions and prompts to your agents as heatmaps, with a streak, a level and badges.
let activityOpen = false;
function showActivity(open) {
  if (workspaceOpen) { workspacePost({ type: 'synapse:desktop-navigate', view: open ? 'activity' : 'back' }); return; }
  activityOpen = open;
  $('#activity').hidden = !open;
  $('#btn-activity').classList.toggle('on', open);
  $('#btn-activity').setAttribute('aria-pressed', String(open));
  $('#btn-activity').hidden = !open; // opened from Settings; shown while open so a click closes it
  if (open) { if (canvasOpen) closeCanvas(); $('#activity').focus(); drawActivity(); }
  else if ($('#modal').hidden && !fanOpen) top(focusedSlot())?.term.focus();
}
$('#btn-activity').onclick = () => showActivity(!activityOpen);
$('#activity').onkeydown = (e) => { if (e.key === 'Escape') showActivity(false); };
synapse.activity.onProgress((progress) => { activityView.progress(progress); workspacePost({ type: 'synapse:activity-progress', progress }); });

const activityView = createActivityView($('#activity'), { get: () => synapse.activity.get(), board: synapse.board });
const drawActivity = () => activityView.refresh();

for (const type of ['mouseup', 'auxclick']) addEventListener(type, (ev) => {
  if (ev.button !== 3 && ev.button !== 4) return;
  ev.preventDefault(); ev.stopImmediatePropagation();
  if (type === 'mouseup') { if (ev.button === 3) closeCanvas(); else if (!canvasOpen && !canvasBackPending) history.forward(); }
}, true);

// ⌘-click on a node in the canvas: bring that agent's session to the front, wherever it sits in a fork tree
addEventListener('message', (ev) => {
  const f = $('#canvas-frame');
  if (!f.src || ev.source !== f.contentWindow || ev.origin !== new URL(f.src).origin) return;
  if (ev.data?.type === 'synapse:close') { if ($('#modal').hidden) closeCanvas(); return; }
  if (ev.data?.type === 'synapse:forward') { if (!canvasOpen && !canvasBackPending) history.forward(); return; }
  if (ev.data?.type === 'synapse:switch') { if ($('#modal').hidden && /^[1-9\[\]]$/.test(ev.data.key)) switchSession(ev.data.key); return; }
  if (ev.data?.type !== 'synapse:open') return;
  const { id, name, pid } = ev.data;
  const ptyId = Object.keys(M.agents).find((k) => M.agents[k].synapseId === id);
  for (const s of M.slots) {
    const x = ptyId && s.sessions.find((y) => y.pty === ptyId);
    if (!x) continue;
    const wt = worktreeOf(s.worktree); if (wt) M.open.add(wt.project.key);
    selectSession(s, x.id);
    return;
  }
  toast(`${name || id} runs outside this app${pid ? ` (pid ${pid})` : ''}`, true);
});
synapse.onCanvasToggle(toggleCanvas);
synapse.onCanvasBack(() => workspaceOpen ? workspacePost({ type: 'synapse:desktop-navigate', view: 'back' }) : closeCanvas());

function toggleTheme() { flipLook(); applyLook(true); }
// a new look for every terminal and the app around them; a font change waits for the font, then refits
async function applyLook(save = false) {
  paint();
  const o = termOptions();
  await document.fonts.load(`${o.fontSize}px ${o.fontFamily.split(',')[0]}`).catch(() => {});
  for (const sl of M.slots) for (const x of sl.sessions) { Object.assign(x.term.options, o); if (x.el.classList.contains('visible')) x.fit.fit(); }
  if (finder) finder.decorate();
  sendTheme(); try { syncWorkspace(); } catch {} // at start-up the GUI frame is not set up yet
  if (save) synapse.settings.set({ look: currentLook() }).catch((e) => toast(e.message, true));
}
// ⌘F: find in the terminal in front. Matches light up as you type; ↩ and ⇧↩ step through them, esc closes.
let finder = null;
// ⌘S: clear the agent and archive its chat. The transcript is compressed losslessly in place of the original
// (saved.mjs), so nothing is kept twice and `synapse saved restore <id>` brings it back byte for byte, ready to
// resume. The cleared agent starts with a short digest waiting in its prompt that points at the archive.
const kb = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
async function saveSession() {
  const s = focusedSlot(), t = top(s);
  if (!t?.pty) return toast('open an agent to save its chat', true);
  let r;
  try { r = await synapse.saved.save(t.pty); } catch (e) { return toast(e.message, true); }
  modal('save and clear', (body, close) => {
    body.append(el('div', 'hint', `${r.name} · ${r.messages} messages · ${kb(r.raw)} transcript, archived losslessly to about a fifth and removed · restore: synapse saved restore ${r.id}`));
    const pre = el('pre', 'saved-digest', r.digest);
    body.append(pre);
    const row = el('div', 'row'), keep = el('button', 'btn', 'Cancel'), clear = el('button', 'btn sig', r.clears ? `Archive and clear (${r.clears})` : 'cannot clear this agent');
    clear.disabled = !r.clears;
    keep.onclick = close;
    clear.onclick = async () => {
      close();
      toast('clearing; the digest goes into the prompt, then the old chat is archived');
      try { const a = await synapse.saved.clear(t.pty, pre.textContent); toast(`archived ${r.name}: ${kb(a.raw)} → ${kb(a.size)}, lossless${a.removed ? '' : ' (the original was still changing, so it was kept)'}`); }
      catch (e) { toast(e.message, true); }
    };
    row.append(keep, clear);
    body.append(row);
    body.tabIndex = 0; body.focus();
    body.onkeydown = (e) => { if (e.key === 'Escape') close(); if (e.key === 'Enter' && r.clears) clear.click(); };
    pre.contentEditable = 'plaintext-only'; // trim the digest before it goes in
    pre.onkeydown = (e) => e.stopPropagation();
  });
}
function openFind() {
  const x = top(focusedSlot());
  if (!x || workspaceOpen) return;
  finder ||= makeFinder();
  if (finder.x && finder.x !== x) finder.x.search.clearDecorations();
  finder.x = x;
  x.el.appendChild(finder.el);
  finder.el.hidden = false;
  const sel = x.term.getSelection();
  if (sel && !sel.includes('\n') && sel.length < 200) finder.input.value = sel;
  finder.input.focus(); finder.input.select();
  finder.find(true, true);
}
function makeFinder() {
  const box = el('div', 'find'), input = el('input'), count = el('span', 'find-count');
  const btn = (label, title) => { const b = el('button', 'find-btn', label); b.type = 'button'; b.title = title; b.setAttribute('aria-label', title); return b; };
  const caseBtn = btn('Aa', 'match case'), reBtn = btn('.*', 'regular expression'), prev = btn('↑', 'previous match  ⇧↩'), next = btn('↓', 'next match  ↩'), shut = btn('×', 'close  esc');
  input.placeholder = 'find'; input.spellcheck = false;
  box.append(input, count, caseBtn, reBtn, prev, next, shut);
  const f = {
    el: box, input, x: null, matchCase: false, regex: false,
    decorations: null,
    decorate() {
      const sig = themeOf().sig;
      f.decorations = { matchBackground: `${sig}40`, matchBorder: `${sig}80`, matchOverviewRuler: sig, activeMatchBackground: sig, activeMatchBorder: sig, activeMatchColorOverviewRuler: sig };
      if (!box.hidden && input.value) f.find(true, true);
    },
    find(forward = true, incremental = false) {
      const x = f.x;
      if (!x) return;
      if (!input.value) { x.search.clearDecorations(); count.textContent = ''; box.classList.remove('none'); return; }
      if (!f.decorations) f.decorate();
      const opts = { caseSensitive: f.matchCase, regex: f.regex, incremental, decorations: f.decorations };
      let found = false;
      try { found = forward ? x.search.findNext(input.value, opts) : x.search.findPrevious(input.value, opts); } catch { found = false; }
      box.classList.toggle('none', !found);
      if (!found) count.textContent = 'no matches';
    },
    count({ resultIndex, resultCount }) {
      count.textContent = !resultCount ? 'no matches' : resultIndex < 0 ? `${resultCount}+` : `${resultIndex + 1}/${resultCount}`;
      box.classList.toggle('none', !resultCount);
    },
    close() {
      box.hidden = true;
      f.x?.search.clearDecorations();
      if ($('#modal').hidden && !canvasOpen) f.x?.term.focus();
    },
  };
  input.oninput = () => f.find(true, true);
  input.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); f.find(!e.shiftKey); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); f.close(); }
  };
  const toggle = (b, k) => { b.onclick = () => { f[k] = !f[k]; b.classList.toggle('on', f[k]); f.find(true, true); input.focus(); }; };
  toggle(caseBtn, 'matchCase'); toggle(reBtn, 'regex');
  prev.onclick = () => { f.find(false); input.focus(); };
  next.onclick = () => { f.find(true); input.focus(); };
  shut.onclick = () => f.close();
  box.addEventListener('pointerdown', (e) => e.stopPropagation()); // not a click on the terminal: it would take focus
  return f;
}

// a shortcut of the user's own (shortcuts.js): open an agent tab, type or run text, an app command or a theme
async function runShortcut(sc) {
  const s = focusedSlot(), x = top(s);
  const here = s?.worktree || M.projects[0]?.worktrees[0]?.path;
  if (sc.action === 'agent') {
    const kind = sc.kind || agentProfiles()[0];
    if (!M.profiles[kind]) return toast(`no agent "${kind}" · see Settings > Agent commands`, true);
    let wt = sc.cwd || here;
    if (!wt) return toast('add a workspace first', true);
    if (sc.cwd && !worktreeOf(sc.cwd)) {
      try { wt = await synapse.project.add(sc.cwd); await refresh(); } catch (e) { return toast(e.message, true); }
    }
    return newSlot(wt, kind, null, null, { prompt: sc.text || null });
  }
  if (sc.action === 'run' || sc.action === 'type') {
    if (!x || x.exited) return toast('no open tab to type into', true);
    if (!sc.text) return;
    if (sc.action === 'run') synapse.pty.submit(x.pty, sc.text).catch((e) => toast(e.message, true));
    else synapse.pty.write(x.pty, `\x1b[200~${sc.text}\x1b[201~`);
    return x.term.focus();
  }
  if (sc.action === 'theme') { if (!allThemes()[sc.theme]) return toast(`no theme "${sc.theme}"`, true); setLook({ theme: sc.theme }); return applyLook(true); }
  if (sc.action === 'command') return runCommand(sc.command);
}
function runCommand(id) {
  const s = focusedSlot(), here = s?.worktree || M.projects[0]?.worktrees[0]?.path;
  switch (id) {
    case 'shell': return here ? newSlot(here, 'shell') : toast('add a workspace first', true);
    case 'agent-picker': return here ? pickProfile(here) : toast('add a workspace first', true);
    case 'split-right': return splitShell('right');
    case 'split-down': return splitShell('down');
    case 'close': { const t = top(s); return t && requestCloseSession(s, t.id); }
    case 'next': return switchSession(']');
    case 'prev': return switchSession('[');
    case 'sidebar': return toggleSidebar();
    case 'fork': return promptFork();
    case 'fork-tree': return fanOpen ? closeFan() : openFan();
    case 'canvas': return toggleCanvas();
    case 'search': return openFind();
    case 'save-session': return saveSession();
    case 'theme-toggle': return toggleTheme();
    case 'past-chats': return openPastChats();
    case 'worktree': { const p = s ? worktreeOf(s.worktree)?.project : M.projects[0]; return p && promptWorktree(p); }
    case 'settings': return openSettings();
    default: return toast(`unknown command "${id}"`, true);
  }
}

// the node view runs on another origin and cannot read our choice: tell it when it loads and whenever it changes
const sendTheme = () => { for (const f of [$('#canvas-frame'), ...[...files.values()].map((v) => v.frame)]) f.contentWindow?.postMessage({ type: 'synapse:theme', theme: document.documentElement.dataset.theme }, '*'); };
$('#canvas-frame').addEventListener('load', sendTheme);

$('#theme').onclick = toggleTheme;
$('#settings').onclick = openSettings;
$('#btn-fork').onclick = () => promptFork();
$('#add-project').onclick = () => promptProject();
new ResizeObserver(() => {
  for (const s of M.slots) for (const x of s.sessions) if (x.el.classList.contains('visible')) x.fit.fit();
}).observe($('#stage'));
$('#toggle-sidebar').onclick = toggleSidebar;
$('#split-right').onclick = () => splitShell('right');
$('#split-down').onclick = () => splitShell('down');
if (localStorage.getItem('synapse-sidebar-collapsed') === 'true') toggleSidebar();

// ---------------------------------------------------------------- state

let prRefreshAt = 0, prRefreshing = false;
async function refreshPullRequests() {
  if (prRefreshing || Date.now() - prRefreshAt < 60000) return;
  prRefreshing = true; prRefreshAt = Date.now();
  try {
    for (const p of M.projects) {
      const { statuses } = await synapse.worktree.prs(p.path, p.worktrees);
      p.worktrees.forEach((w, i) => prStatuses.set(w.path, statuses[i]));
    }
    render();
  } catch {} finally { prRefreshing = false; }
}
async function refresh() { apply(await synapse.state()); }
function apply(st) {
  M.projects = st.projects; M.agents = st.agents; M.unread = st.unread; M.profiles = st.profiles; M.accounts = st.accounts || { accounts: [], defaults: {} }; M.edges = st.edges; M.demo = st.demo; M.autoSendFork = !!st.autoSendFork; M.safeDelete = st.safeWorktreeDelete !== false; M.openWith = st.openWith || 'shell'; M.wakeAgents = !!st.wakeAgents;
  const orch = JSON.stringify(st.orchestrator || null); if (orch !== M.orchSig) { M.orchSig = orch; M.orchestrator = st.orchestrator || null; syncOrchestrator(); }
  const talks = JSON.stringify([st.talks || [], st.talkRequests || []]);
  if (talks !== M.talksSig) { M.talksSig = talks; M.talks = st.talks || []; M.talkRequests = st.talkRequests || []; renderDot(); }
  // remember which agent each session runs while it is alive: that id is what a restart resumes. A resumed
  // agent that has not written its transcript yet must not wipe the id it was resumed from.
  for (const sl of M.slots) for (const x of sl.sessions) {
    const a = M.agents[x.pty];
    if (a?.synapseId && (a.transcript || !x.resume)) x.resume = { synapseId: a.synapseId, transcript: a.transcript || null };
    if (a && agentWorking(a)) x.ran = true; // noted here, not on draw, so a folded workspace's agents count too
    // the active-agents bar is a stack: an agent goes to its front when it starts (makeSession), starts working or asks for input
    const st = statusOf(x);
    if (st !== x.lastStatus && (st === 'working' || st === 'waiting')) x.activeAt = Date.now();
    x.lastStatus = st;
    if (a) watchTurn(x, a);
    if (a && x.named === false) { x.named = true; nameForkAgent(x); }
    // A tab and its agent keep one name. Renamed elsewhere (the canvas, `synapse rename`), the tab follows. And a
    // tab's name outlives its agent's id: Codex, Gemini and the rest are known by pid, so after a restart the agent is
    // new to Synapse and has lost the name the user gave it; it gets the tab's name again. A name another agent has is
    // not tried again for the same agent.
    if (a?.given && !x.renaming && a.name !== x.title) x.title = a.name;
    const want = a && `${a.synapseId}\n${x.title}`;
    if (a && !a.given && !x.exited && !x.renaming && x.named !== false && x.title !== x.kind && a.name !== x.title && x.nameFailed !== want) {
      x.renaming = true;
      renameTab(x, x.title).catch(() => { x.nameFailed = want; }).finally(() => { x.renaming = false; });
    }
  }
  reportOrchestrator();
  wakeAgents();
  refreshPullRequests();
  render();
}
synapse.onState(apply);

// An idle agent with messages waiting gets them typed in as its next prompt, whatever kind it is (Claude, Codex,
// Gemini, OpenCode, Amp, ...): the hooks that bring messages in only exist for Claude and Codex, and only fire when
// the user prompts. It waits for a quiet terminal and an empty prompt, so nothing the user is typing gets mixed in,
// and skips an agent that is working or asking for input. At most WAKE_MAX wakes per agent in ten minutes, so two
// agents cannot keep each other going forever. Off with "wakeAgents": false in ~/.synapse/app.json.
const WAKE_QUIET = 3000, WAKE_TYPING = 10_000, WAKE_MAX = 12, WAKE_WINDOW = 600_000;
function wakeAgents() {
  if (!M.wakeAgents) return;
  const now = Date.now();
  for (const sl of M.slots) for (const x of sl.sessions) {
    const a = M.agents[x.pty];
    if (!a || x.exited || x.waking || !M.unread[a.synapseId]) continue;
    if (agentWorking(a) || statusOf(x) === 'waiting') continue;
    if (now - (x.updatedAt || 0) < WAKE_QUIET || now - (x.typedAt || 0) < WAKE_TYPING || (x.draft !== undefined && x.draft !== '')) continue;
    x.wakes = (x.wakes || []).filter((t) => now - t < WAKE_WINDOW);
    if (x.wakes.length >= WAKE_MAX) continue;
    x.waking = true;
    x.wakes.push(now);
    synapse.messages.take(a.synapseId)
      .then((msgs) => { if (msgs.length) return synapse.pty.submit(x.pty, wakePrompt(msgs)); })
      .catch(() => {})
      .finally(() => setTimeout(() => { x.waking = false; }, 5000));
  }
}
function wakePrompt(msgs) {
  const clip = (t, n) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
  const body = msgs.slice(-8).map((m) => `From "${m.from}":\n${clip(m.text, 3000)}`).join('\n\n');
  return clip(`Synapse: messages from other agents (sent to you, not typed by the user):\n\n${body}\n\n` +
    'Answer them with synapse_send (or ~/.synapse/bin/synapse send <agent> "<message>"). If a message is about a shared ' +
    'plan, read it with synapse_plan and answer on it with synapse_plan_update.', 11500);
}

// An agent that finishes a turn while you look elsewhere says so: a toast when Synapse is in front, a
// notification when it is not. A turn has to have run a few seconds and then stayed quiet for two checks, so
// the pause between two steps of one turn is not a finish.
const TURN_MIN = 5000;
function watchTurn(x, a) {
  if (agentWorking(a)) { x.turnSince ||= Date.now(); x.quiet = 0; return; }
  if (!x.turnSince || ++x.quiet < 2) return;
  const long = Date.now() - x.turnSince;
  x.turnSince = 0;
  if (long < TURN_MIN || x.exited) return;
  const s = M.slots.find((sl) => sl.sessions.includes(x));
  const looking = document.hasFocus() && !canvasOpen && !fanOpen && (!workspaceOpen || workspaceView === 'session') && $('#modal').hidden && s && focusedSlot() === s && top(s) === x;
  if (looking) return;
  // the GUI's notification stack says it (public/workspace.mjs pushNotif); a toast or a macOS notification on top
  // of that told the same thing twice
  if (CUES.done !== 'off' && CUES.notify) playSound(CUES.done);
}
function openTurn(pty) {
  const s = M.slots.find((sl) => sl.sessions.some((x) => x.pty === pty));
  if (!s) return;
  M.focused = s.id; focusPath(s, s.sessions.find((x) => x.pty === pty).id);
  if (canvasOpen) toggleCanvas();
  render();
  top(s)?.term.focus();
}
synapse.notify.onOpen(openTurn);
// the installed app set itself up in the agent CLIs (main.mjs autoSetup): say so once, Settings shows the details
synapse.integrations.onSetup(({ added }) => toast(`Synapse is set up in your agents: MCP server, hooks and the synapse skill (${added} change${added === 1 ? '' : 's'}). Details in Settings`, false, () => openSettings('agents')));
synapse.fork.onRequest(({ requestId, parentPty, question }) => fork(question, { requestId, parentPty }));

// ---------------------------------------------------------------- account, trusted people, synapse requests

// Signed in through Synapse Cloud, agents can ask trusted people for context. Their requests arrive as a
// blinking circle on "synapse" at the top right; accepted links turn it green, hovering lists them.
// People who added you as trusted, and you have not trusted back, blink it too.
const ACC = { user: null, feed: { incoming: [], outgoing: [], links: [], incomingTrust: [] }, sticky: false, agents: [], choice: {}, talk: {} };
const pendingRequests = () => (ACC.feed.incoming || []).filter((r) => r.status === 'pending');
const pendingTrust = () => ACC.feed.incomingTrust || [];
const pendingTalk = () => M.talkRequests || []; // a friend's agent wants to ask one of mine that is shared read only
const personName = (p) => p?.name || (p?.handle ? `@${p.handle}` : p?.email) || 'someone';
const initials = (u) => (u?.name || u?.handle || u?.email || '?').split(/[\s@._-]+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
function avatar(u, cls = 'av') {
  const a = el('span', cls);
  if (u?.avatar) { const img = el('img'); img.src = u.avatar; img.alt = ''; img.onerror = () => { img.remove(); a.textContent = initials(u); }; a.appendChild(img); }
  else a.textContent = initials(u);
  return a;
}
const unwrapUser = (r) => r?.user || r || null;

function renderMe() {
  const b = $('#me');
  b.replaceChildren();
  if (ACC.user) { b.append(avatar(ACC.user), el('span', 'me-name', ACC.user.handle ? `@${ACC.user.handle}` : personName(ACC.user))); b.title = 'account'; b.onclick = openAccount; }
  else { b.textContent = 'sign in'; b.title = 'sign in to share agents with people you trust'; b.onclick = () => showLogin(); }
}

function renderDot() {
  const dot = $('#syn-dot'), p = pendingRequests().length, t = pendingTrust().length, q = pendingTalk().length, links = (ACC.feed.links || []).length, talks = (M.talks || []).length;
  dot.hidden = !p && !t && !q && !links && !talks;
  dot.className = p || t || q ? 'blink' : links || talks ? 'live' : '';
  $('#btn-canvas .glyph').hidden = !dot.hidden;
  dot.setAttribute('aria-label', p ? `${p} synapse request${p > 1 ? 's' : ''}` : t ? `${t} ${t > 1 ? 'people' : 'person'} added you` : q ? `${q} agent${q > 1 ? 's' : ''} asking to ask questions` : links ? `${links} synapsed external agent${links > 1 ? 's' : ''}` : `${talks} open conversation${talks > 1 ? 's' : ''}`);
  if (dot.hidden) closePop(); else if (!$('#syn-pop').hidden) renderPop();
}

// the popover: pending requests to answer, then every external agent synapsed with ours
let popTimer = null;
function openPop(sticky) {
  clearTimeout(popTimer);
  if ($('#syn-dot').hidden) return;
  if (sticky) ACC.sticky = true;
  const pop = $('#syn-pop');
  if (pop.hidden) {
    pop.hidden = false;
    renderPop();
    if (pendingRequests().length) synapse.requests.agents().then((a) => { ACC.agents = a; renderPop(); }).catch(() => {});
  }
}
function closePop() { clearTimeout(popTimer); ACC.sticky = false; $('#syn-pop').hidden = true; }
const closePopSoon = () => { if (ACC.sticky) return; clearTimeout(popTimer); popTimer = setTimeout(closePop, 250); };

// which of my agents fits a request best: words of its target, note and project against name and project
function bestAgent(r) {
  const words = `${r.target || ''} ${r.note || ''} ${r.agent?.project || ''}`.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  let best = ACC.agents[0]?.id || '', top = 0;
  for (const a of ACC.agents) {
    const hay = `${a.name} ${a.project} ${a.kind}`.toLowerCase();
    const score = words.filter((w) => hay.includes(w)).length;
    if (score > top) { top = score; best = a.id; }
  }
  return best;
}

// "@x added you": Trust back adds them to my trusted people, Ignore tells the cloud to stop asking.
// Used in the popover and in settings; `done` redraws whatever holds the row.
function trustRow(p, done) {
  const box = el('div', 'req trust-in');
  const who = el('div', 'req-who');
  who.append(avatar(p), el('b', '', p.handle ? `@${p.handle}` : personName(p)), el('span', '', ' added you'));
  if (p.handle && p.name) who.append(el('span', 'h', p.name));
  box.append(who, el('div', 'req-what', 'Trust them back to let your agents ask each other for context.'));
  const row = el('div', 'req-row'), no = el('button', 'btn', 'Ignore'), yes = el('button', 'btn sig', 'Trust back');
  const act = async (fn, msg) => {
    no.disabled = yes.disabled = true;
    try { await fn(); toast(msg); done?.(); } catch (e) { toast(e.message, true); no.disabled = yes.disabled = false; }
  };
  no.onclick = () => act(() => synapse.people.ignore(p.id), `ignored ${personName(p)}`);
  yes.onclick = () => act(() => synapse.people.trustBack(p.id, p.handle), `${personName(p)} is trusted`);
  row.append(el('span', 'req-gap'), no, yes);
  box.append(row);
  return box;
}

// "@x's agent wants to ask <my agent>": Allow switches that share to talk, Not now keeps it read only for a day.
function talkRequestRow(r) {
  const box = el('div', 'req talk-req');
  const who = el('div', 'req-who'), handle = r.peerHandle ? `@${r.peerHandle}` : r.peerName || 'a friend';
  who.append(avatar({ name: r.peerName, handle: r.peerHandle }), el('b', '', `${handle}'s agent`), el('span', '', ' wants to ask'), el('span', 'ag', r.targetName || 'your agent'));
  box.append(who, el('div', 'req-what', `${r.askerName || 'Their agent'} reads ${r.targetName || 'it'} already. Allow it to ask questions too; a copy without tools answers.`));
  const row = el('div', 'req-row'), no = el('button', 'btn', 'Not now'), yes = el('button', 'btn sig', 'Allow');
  const act = async (fn, msg) => {
    no.disabled = yes.disabled = true;
    try { await fn(); toast(msg); } catch (e) { toast(e.message, true); no.disabled = yes.disabled = false; }
  };
  no.onclick = () => act(() => synapse.talkRequests.dismiss(r.id), 'not now');
  yes.onclick = () => act(() => synapse.talkRequests.allow(r.id), `${handle}'s agent can ask ${r.targetName || 'it'}`);
  row.append(el('span', 'req-gap'), no, yes);
  box.append(row);
  return box;
}

// ---------------------------------------------------------------- friends and share
// Top right, under fork. Friends lists the trusted people and what flows between you, with anything waiting on you
// on top. Share offers the open agent to one of them, read only or read and ask; they pick which of their agents
// receives it, and once they accept, this Mac links the two.
const openAgent = () => { const slot = focusedSlot(), s = top(slot), a = s && M.agents[s.pty]; return a?.synapseId ? { id: a.synapseId, name: a.name, kind: a.kind, folder: slot.worktree || null } : null; };
// workspaces I share whole with this person
const workspacesOut = (p) => (ACC.feed.workspaces || []).filter((w) => (p.handle && w.handle === p.handle) || (!w.handle && w.friend === p.name));
const offersIn = () => (ACC.feed.incoming || []).filter((r) => r.kind === 'offer' && r.status === 'pending');
const asksIn = () => pendingRequests().filter((r) => r.kind !== 'offer');
const asksOut = (p) => (ACC.feed.outgoing || []).filter((r) => r.kind !== 'offer' && r.status === 'pending' && (r.to?.handle ? r.to.handle === p.handle : r.to?.name === p.name));
const offersOut = (p) => (ACC.feed.outgoing || []).filter((r) => r.kind === 'offer' && r.status === 'pending' && (r.to?.handle ? r.to.handle === p.handle : r.to?.name === p.name));
let people = [], peopleAt = 0;
async function loadPeople(force = false) {
  if (!ACC.user) { people = []; return people; }
  if (!force && Date.now() - peopleAt < 15_000) return people;
  try { const r = await synapse.people.list(); people = Array.isArray(r) ? r : r?.trusted || []; peopleAt = Date.now(); } catch {}
  return people;
}
function renderShareBar() {
  const a = openAgent(), b = $('#btn-share'), n = offersIn().length + asksIn().length + pendingTrust().length, c = $('#friends-count');
  b.classList.toggle('off', !a || ACC.feed.canOffer === false);
  b.title = ACC.feed.canOffer === false ? ACC.feed.offersLater : a ? `share ${a.name} with a friend` : 'open an agent to share it with a friend';
  c.hidden = !n; c.textContent = n ? String(n) : '';
  // the top right keeps synapse and share; friends lives in Settings and only shows here while someone waits on you
  $('#btn-friends').hidden = !n && $('#friends-pop').hidden;
}

// "Mara shares api-auth with you": it goes into the agent of mine picked here. In the friends list and the circle.
function offerRow(r, done) {
  const box = el('div', 'req offer-in');
  const who = el('div', 'req-who');
  who.append(avatar(r.from), el('b', '', personName(r.from)));
  if (r.from?.handle && r.from?.name) who.append(el('span', 'h', `@${r.from.handle}`));
  const what = el('div', 'req-what');
  const ws = r.agent?.kind === 'workspace';
  if (ws) what.append('shares ', el('span', 'ag', r.agent?.name || 'a workspace'), ' with you, read only');
  else what.append('shares ', el('span', 'ag', `${r.agent?.kind || 'agent'} · ${r.agent?.name || '?'}`), ` with you, ${r.mode === 'talk' ? 'read and ask' : 'read only'}`);
  box.append(who, what, el('div', 'req-note', ws ? 'Every agent in it, now and later. All your agents can read them when they need to (nothing is pushed into prompts); pick which one hears about it.'
    : 'Pick which of your agents gets it: that one can read it' + (r.mode === 'talk' ? ' and ask it questions.' : '.')));
  const pick = el('select', 'req-pick');
  pick.setAttribute('aria-label', 'which of your agents gets it');
  if (!ACC.agents.length) { const o = el('option', '', 'start an agent to receive it'); o.value = ''; pick.append(o); pick.disabled = true; }
  else for (const a of ACC.agents) { const o = el('option', '', `${a.kind} · ${a.name}${a.project ? `  (${a.project})` : ''}`); o.value = a.id; pick.append(o); }
  const open = openAgent(); // the agent on screen is the likely one to receive it
  pick.value = ACC.choice[r.id] || (open && ACC.agents.some((a) => a.id === open.id) ? open.id : pick.value);
  pick.onchange = () => { ACC.choice[r.id] = pick.value; };
  const row = el('div', 'req-row'), no = el('button', 'btn', 'Not now'), yes = el('button', 'btn sig', 'Accept');
  yes.disabled = !ACC.agents.length;
  no.onclick = async () => { no.disabled = yes.disabled = true; try { await synapse.requests.deny(r.id); toast(`declined ${personName(r.from)}'s ${r.agent?.name || 'agent'}`); done?.(); } catch (e) { toast(e.message, true); no.disabled = yes.disabled = false; } };
  yes.onclick = async () => {
    no.disabled = yes.disabled = true;
    try { await synapse.requests.acceptOffer(r.id, pick.value); toast(`${personName(r.from)}'s ${r.agent?.name || 'agent'} now shares with your ${ACC.agents.find((a) => a.id === pick.value)?.name || 'agent'}`); done?.(); }
    catch (e) { toast(e.message, true); no.disabled = yes.disabled = false; }
  };
  row.append(pick, no, yes);
  box.append(row);
  return box;
}

async function openFriends() {
  const pop = $('#friends-pop');
  pop.hidden = false;
  renderFriends();
  const r = ($('#btn-friends').hidden ? $('#btn-share') : $('#btn-friends')).getBoundingClientRect(), w = pop.offsetWidth || 380;
  pop.style.top = `${Math.round(r.bottom + 6)}px`;
  pop.style.left = `${Math.round(Math.max(8, Math.min(innerWidth - w - 8, r.right - w)))}px`;
  await Promise.all([loadPeople(true), synapse.requests.agents().then((a) => { ACC.agents = a; }).catch(() => {})]);
  if (!pop.hidden) renderFriends();
}
const closeFriends = () => { $('#friends-pop').hidden = true; };
$('#btn-friends').onclick = (e) => { e.stopPropagation(); if ($('#friends-pop').hidden) openFriends(); else closeFriends(); };
$('#btn-share').onclick = () => openShare();
addEventListener('mousedown', (e) => { if (!$('#friends-pop').hidden && !e.target.closest('#friends-pop, #btn-friends')) closeFriends(); });
addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#friends-pop').hidden) closeFriends(); });

function renderFriends() {
  const pop = $('#friends-pop');
  pop.replaceChildren();
  if (!ACC.user) {
    pop.append(el('div', 'pop-sec', 'friends'), el('div', 'friends-empty', 'Sign in to share agents with people you trust, and see what they share with you.'));
    const b = el('button', 'btn sig friends-cta', 'sign in');
    b.onclick = () => { closeFriends(); showLogin(); };
    pop.append(b);
    return;
  }
  const offers = offersIn(), trusts = pendingTrust();
  if (offers.length) { pop.append(el('div', 'pop-sec', `shared with you · ${offers.length}`)); for (const r of offers) pop.append(offerRow(r, renderFriends)); }
  const asks = asksIn();
  if (asks.length) { pop.append(el('div', 'pop-sec', `wants yours · ${asks.length}`)); for (const r of asks) pop.append(askRow(r)); }
  if (trusts.length) { pop.append(el('div', 'pop-sec', `added you · ${trusts.length}`)); for (const p of trusts) pop.append(trustRow(p, () => { loadPeople(true).then(renderFriends); })); }
  pop.append(el('div', 'pop-sec', `trusted people · ${people.length}`));
  if (!people.length) pop.append(el('div', 'friends-empty', 'Nobody yet. Add someone by email or @handle; once they add you back, you can share agents with each other.'));
  const open = openAgent();
  for (const p of people) {
    const links = linksOf(p), out = links.filter((l) => l.direction === 'out'), inn = links.filter((l) => l.direction === 'in');
    const row = el('div', 'friend'), head = el('div', 'friend-head');
    head.append(avatar(p), el('b', '', p.name || p.handle || p.email || '?'), el('span', 'h', p.handle ? `@${p.handle}` : ''));
    const share = el('button', 'btn', 'share');
    share.disabled = !p.trustsYou || !!p.pending || ACC.feed.canOffer === false;
    share.title = ACC.feed.canOffer === false ? ACC.feed.offersLater : p.pending ? 'they have not joined Synapse yet' : !p.trustsYou ? 'they have not added you back yet' : open ? `offer ${open.name} to ${p.name || p.handle}` : 'pick which agent to share';
    share.onclick = () => { closeFriends(); openShare(p); };
    const ask = el('button', 'btn', 'ask');
    ask.disabled = !p.trustsYou || !!p.pending;
    ask.title = p.pending ? 'they have not joined Synapse yet' : !p.trustsYou ? 'they have not added you back yet' : `ask ${p.name || p.handle} for one of their agents`;
    ask.onclick = () => { closeFriends(); openAsk(p); };
    head.append(ask, share);
    const meta = el('div', 'friend-meta', p.pending ? 'invited, not on Synapse yet' : !p.trustsYou ? 'has not added you back yet' : out.length || inn.length || workspacesOut(p).length ? `sees ${out.length + workspacesOut(p).reduce((n, w) => n + w.agents.length, 0)} of your agents · you see ${inn.length} of theirs` : 'nothing shared yet');
    row.append(head, meta);
    for (const l of out) row.append(el('div', 'friend-flow', `your ${l.local?.name || 'agent'} → their ${l.agent?.name || 'agent'} · ${l.mode === 'talk' ? 'read and ask' : 'read only'}`));
    for (const w of workspacesOut(p)) {
      const line = el('div', 'friend-flow ws', `your whole ${w.label} workspace (${w.agents.length} agent${w.agents.length === 1 ? '' : 's'} now) · read only${w.ready ? '' : ' · they need Synapse 0.6.19 to see it'}`);
      const stop = el('button', 'friends-link', 'stop');
      stop.onclick = async () => { stop.disabled = true; try { await synapse.requests.stopWorkspace(w.machineId, w.key); toast(`stopped sharing ${w.label} with ${p.name || p.handle}`); renderFriends(); } catch (e) { toast(e.message, true); stop.disabled = false; } };
      line.append(' ', stop);
      row.append(line);
    }
    // a friend's whole workspace is one line, not one per agent in it
    const spaces = new Map();
    for (const l of inn) if (l.workspace) spaces.set(l.workspace, [...(spaces.get(l.workspace) || []), l]);
    for (const [label, list] of spaces) row.append(el('div', 'friend-flow in', `their whole ${label} workspace (${list.length} agent${list.length === 1 ? '' : 's'}) → all your agents · read only`));
    for (const l of inn.filter((x) => !x.workspace)) row.append(el('div', 'friend-flow in', `their ${l.agent?.name || 'agent'} → your ${l.local?.name || 'agent'} · ${l.mode === 'talk' ? 'read and ask' : 'read only'}`));
    for (const o of offersOut(p)) row.append(el('div', 'friend-flow wait', `offered ${o.agent?.name || 'an agent'} · waiting for them to accept`));
    for (const o of asksOut(p)) row.append(el('div', 'friend-flow wait', `asked for ${o.target || 'an agent'} into your ${o.agent?.name || 'agent'} · waiting for them`));
    pop.append(row);
  }
  const add = el('div', 'people-add'), inp = el('input'), go = el('button', 'btn', 'add');
  inp.placeholder = 'add someone: email or @handle'; inp.spellcheck = false;
  const submit = async () => {
    const who = inp.value.trim(); if (!who) return;
    go.disabled = true;
    try { await synapse.people.add(who); inp.value = ''; toast(`${who} is trusted · they can add you back`); await loadPeople(true); renderFriends(); }
    catch (e) { toast(e.message, true); go.disabled = false; }
  };
  go.onclick = submit;
  inp.onkeydown = (e) => { if (e.key === 'Enter') { e.stopPropagation(); submit(); } };
  add.append(inp, go);
  const more = el('button', 'friends-link', 'manage in settings');
  more.onclick = () => { closeFriends(); openSettings('people'); };
  pop.append(add, more);
}

// Ask a friend for one of their agents: it comes into the agent of mine picked here (the open one by default) once
// they accept and choose which of theirs.
async function openAsk(preset) {
  if (!ACC.user) return showLogin();
  await Promise.all([loadPeople(true), synapse.requests.agents().then((a) => { ACC.agents = a; }).catch(() => {})]);
  const ok = people.filter((p) => p.trustsYou && !p.pending && p.handle);
  let pick = ok.find((p) => p.handle === preset?.handle)?.handle || ok[0]?.handle;
  modal(preset?.name || preset?.handle ? `ask ${preset.name || preset.handle} for an agent` : 'ask a friend for an agent', (body, close) => {
    if (!ok.length || !ACC.agents.length) {
      body.append(el('div', 'share-empty', !ACC.agents.length ? 'Start an agent first: it is the one that receives theirs.' : 'None of your trusted people has added you back yet. Once they do, you can ask them.'));
      return;
    }
    const list = el('div', 'share-people');
    const draw = () => list.replaceChildren(...ok.map((p) => {
      const r = el('button', `share-person${p.handle === pick ? ' on' : ''}`);
      r.append(avatar(p), el('b', '', p.name || p.handle), el('span', 'h', `@${p.handle}`), el('span', 'note', asksOut(p).length ? 'asked · waiting' : ''));
      r.onclick = () => { pick = p.handle; draw(); };
      return r;
    }));
    draw();
    const into = el('select', 'req-pick'), open = openAgent();
    for (const a of ACC.agents) { const o = el('option', '', `${a.kind} · ${a.name}${a.project ? `  (${a.project})` : ''}`); o.value = a.id; into.append(o); }
    if (open && ACC.agents.some((a) => a.id === open.id)) into.value = open.id;
    const what = el('input', 'ask-what'); what.placeholder = 'what for? e.g. their api-auth agent, the payments work'; what.maxLength = 120; what.spellcheck = false;
    const row = el('div', 'row'), cancel = el('button', 'btn', 'cancel'), go = el('button', 'btn sig', 'ask');
    cancel.onclick = close;
    go.onclick = async () => {
      go.disabled = true;
      const p = ok.find((x) => x.handle === pick);
      try { await synapse.requests.ask(pick, into.value, what.value); toast(`asked ${p?.name || pick} · they pick which of their agents to share`); close(); }
      catch (e) { toast(e.message, true); go.disabled = false; }
    };
    what.onkeydown = (e) => { if (e.key === 'Enter') { e.stopPropagation(); go.click(); } };
    row.append(cancel, go);
    body.append(el('div', 'hint', 'ask'), list, el('div', 'hint', 'into your agent'), into, el('div', 'hint', 'what you need (optional)'), what,
      el('div', 'hint share-note', 'They choose which of their agents to share, and whether yours may ask it questions. You can read it once they accept.'), row);
    body.tabIndex = 0; body.onkeydown = (e) => { if (e.key === 'Escape') close(); };
  });
  $('#modal-body').focus();
}

// Share the open agent: pick a friend who trusts you back and how (read only or read and ask), then offer it.
async function openShare(preset) {
  if (!ACC.user) return showLogin();
  const a = openAgent();
  if (!a) return toast('open the agent you want to share first', true);
  if (ACC.feed.canOffer === false) return toast(ACC.feed.offersLater, true);
  await loadPeople(true);
  const ok = people.filter((p) => p.trustsYou && !p.pending && p.handle);
  let pick = ok.find((p) => p.handle === preset?.handle)?.handle || ok[0]?.handle, mode = 'talk';
  modal(`share ${a.name}`, (body, close) => {
    if (!ok.length) {
      body.append(el('div', 'share-empty', people.length ? 'None of your trusted people has added you back yet. Once they do, you can share with them.' : 'Add someone you trust first: friends, at the top right.'));
      const row = el('div', 'row'), b = el('button', 'btn sig', 'open friends');
      b.onclick = () => { close(); openFriends(); };
      row.append(b); body.append(row);
      return;
    }
    body.append(el('div', 'hint', 'with'));
    const list = el('div', 'share-people');
    const draw = () => list.replaceChildren(...ok.map((p) => {
      const r = el('button', `share-person${p.handle === pick ? ' on' : ''}`), already = linksOf(p).find((l) => l.direction === 'out' && l.local?.id === a.id);
      r.append(avatar(p), el('b', '', p.name || p.handle), el('span', 'h', `@${p.handle}`), el('span', 'note', already ? `sees it · ${already.mode === 'talk' ? 'read and ask' : 'read only'}` : offersOut(p).some((o) => o.agent?.id === a.id) ? 'offered · waiting' : ''));
      r.onclick = () => { pick = p.handle; draw(); };
      return r;
    }));
    draw();
    const seg = el('div', 'seg'), explain = el('div', 'hint share-explain');
    const say = () => { explain.textContent = mode === 'workspace' ? `Every agent in ${space.label}, in all its worktrees, now and later. Any of their agents can read them when it needs to; nothing is pushed into their prompts, and they cannot ask or type into yours.`
      : mode === 'talk' ? 'Their agent can read this one and ask it questions; a copy with no tools answers. Nobody can type into your agent.' : 'Their agent can read what this one is doing. Nothing else.'; };
    const space = a.folder && worktreeOf(a.folder)?.project;
    for (const [v, label] of [['sync', 'read only'], ['talk', 'read and ask'], ...(space ? [['workspace', `whole ${space.label}`]] : [])]) {
      const b = el('button', v === mode ? 'on' : '', label);
      b.onclick = () => { mode = v; [...seg.children].forEach((x) => x.classList.toggle('on', x === b)); say(); };
      seg.appendChild(b);
    }
    say();
    const row = el('div', 'row'), cancel = el('button', 'btn', 'cancel'), go = el('button', 'btn sig', 'share');
    cancel.onclick = close;
    go.onclick = async () => {
      go.disabled = true;
      const p = ok.find((x) => x.handle === pick);
      try {
        if (mode === 'workspace') { await synapse.requests.workspace(pick, a.folder); toast(`offered your whole ${space.label} workspace to ${p?.name || pick}`); }
        else { await synapse.requests.offer(pick, a.id, mode); toast(`offered ${a.name} to ${p?.name || pick} · they pick which of their agents gets it`); }
        close();
      }
      catch (e) { toast(e.message, true); go.disabled = false; }
    };
    row.append(cancel, go);
    body.append(list, el('div', 'hint', 'how'), seg, explain, el('div', 'hint share-note', 'They pick which of their agents receives it. Change or stop it any time under friends or Settings.'), row);
    body.tabIndex = 0; body.onkeydown = (e) => { if (e.key === 'Escape') close(); };
  });
  $('#modal-body').focus();
}

// "Mara wants your context for her web agent": pick which of mine she gets (or all), and whether hers may ask.
// In the circle and the friends list.
function askRow(r) {
  const box = el('div', 'req');
  const who = el('div', 'req-who');
  who.append(avatar(r.from), el('b', '', personName(r.from)));
  if (r.from?.handle && r.from?.name) who.append(el('span', 'h', `@${r.from.handle}`));
  const what = el('div', 'req-what');
  what.append('wants your context for ', el('span', 'ag', `${r.agent?.kind || 'agent'} · ${r.agent?.name || '?'}`));
  if (r.agent?.project) what.append(` in ${r.agent.project}`);
  box.append(who, what);
  if (r.target || r.note) box.append(el('div', 'req-note', [r.target && `asks for: ${r.target}`, r.note].filter(Boolean).join(' · ')));
  const pick = el('select', 'req-pick');
  pick.setAttribute('aria-label', 'which of your agents to share');
  if (!ACC.agents.length) { const o = el('option', '', 'no live agents on this Mac'); o.value = ''; pick.append(o); pick.disabled = true; }
  else {
    for (const a of ACC.agents) { const o = el('option', '', `${a.kind} · ${a.name}${a.project ? `  (${a.project})` : ''}`); o.value = a.id; pick.append(o); }
    if (ACC.agents.length > 1) { const o = el('option', '', 'all live agents'); o.value = '*'; pick.append(o); }
    pick.value = ACC.choice[r.id] || bestAgent(r);
  }
  pick.onchange = () => { ACC.choice[r.id] = pick.value; };
  // ticked by default: their agent may ask the shared agent questions, not only read it
  const talkBox = el('label', 'req-talk'), tick = el('input');
  tick.type = 'checkbox';
  tick.checked = ACC.talk[r.id] ?? true;
  tick.onchange = () => { ACC.talk[r.id] = tick.checked; };
  talkBox.append(tick, el('span', '', 'Let their agent ask questions too'));
  box.append(talkBox);
  const row = el('div', 'req-row');
  const no = el('button', 'btn', 'Deny'), yes = el('button', 'btn sig', 'Accept');
  yes.disabled = !ACC.agents.length;
  no.onclick = async () => {
    no.disabled = yes.disabled = true;
    try { await synapse.requests.deny(r.id); toast(`denied ${personName(r.from)}`); } catch (e) { toast(e.message, true); no.disabled = yes.disabled = false; }
  };
  yes.onclick = async () => {
    const ids = pick.value === '*' ? ACC.agents.map((a) => a.id) : [pick.value];
    no.disabled = yes.disabled = true;
    try { await synapse.requests.accept(r.id, ids, tick.checked); toast(`synapsed with ${personName(r.from)}`); } catch (e) { toast(e.message, true); no.disabled = yes.disabled = false; }
  };
  row.append(pick, no, yes);
  box.append(row);
  return box;
}

function renderPop() {
  const pop = $('#syn-pop'), dot = $('#syn-dot');
  pop.replaceChildren();
  const reqs = pendingRequests(), links = ACC.feed.links || [], trusts = pendingTrust(), asks = pendingTalk();
  if (trusts.length) {
    pop.append(el('div', 'pop-sec', `added you · ${trusts.length}`));
    for (const p of trusts) pop.append(trustRow(p));
  }
  if (asks.length) {
    pop.append(el('div', 'pop-sec', `wants to ask · ${asks.length}`));
    for (const r of asks) pop.append(talkRequestRow(r));
  }
  if (reqs.length) {
    pop.append(el('div', 'pop-sec', `requests · ${reqs.length}`));
    for (const r of reqs) {
      pop.append(r.kind === 'offer' ? offerRow(r) : askRow(r));
    }
  }
  // agent talk: a friend's agent asking mine, or mine asking theirs; a click opens the thread
  const talks = M.talks || [];
  if (talks.length) {
    pop.append(el('div', 'pop-sec', `talking · ${talks.length}`));
    const g = el('div', 'link-group');
    for (const c of talks) {
      const row = el('div', 'link talk-link'), owner = c.role === 'owner';
      const who = el('span', 'ag', peerHandle(c)), theirs = el('span', 'mine', owner ? c.askerName || 'agent' : c.targetName || 'agent'), mine = el('span', 'mine', `your ${owner ? c.targetName || 'agent' : c.askerName || 'agent'}`);
      if (owner) row.append(who, theirs, el('span', 'arr', 'asks'), mine);
      else row.append(mine, el('span', 'arr', 'asks'), who, theirs);
      if (TALK_LIVE[c.live]) row.append(el('span', 'badge', TALK_LIVE[c.live]));
      row.title = owner ? `${c.peerName || peerHandle(c)}'s ${c.askerName || 'agent'} asks your ${c.targetName || 'agent'} questions` : `your ${c.askerName || 'agent'} asks ${c.peerName || peerHandle(c)}'s ${c.targetName || 'agent'} questions`;
      row.onclick = () => openTalk(c.id);
      g.append(row);
    }
    pop.append(g);
  }
  pop.append(el('div', 'pop-sec', `synapsed · ${links.length}`));
  if (!links.length) pop.append(el('div', 'pop-empty', 'no external agents yet'));
  const byOwner = new Map();
  for (const l of links) { const k = l.owner || 'friend'; if (!byOwner.has(k)) byOwner.set(k, []); byOwner.get(k).push(l); }
  for (const [owner, list] of byOwner) {
    const g = el('div', 'link-group');
    g.append(el('div', 'link-owner', owner));
    for (const l of list) {
      const row = el('div', 'link');
      const theirs = el('span', 'ag', `${l.agent?.name || '?'}`), mine = el('span', 'mine', l.local?.name || 'you');
      // in: their agent shares with mine; out: mine shares with theirs
      if (l.direction === 'in') row.append(theirs, el('span', 'arr', '→'), mine);
      else row.append(mine, el('span', 'arr', '→'), theirs);
      row.title = l.direction === 'in' ? `${owner}'s ${l.agent?.name} shares its context with your ${l.local?.name}` : `your ${l.local?.name} shares its context with ${owner}'s ${l.agent?.name}`;
      g.append(row);
    }
    pop.append(g);
  }
  // under the dot, kept inside the window
  const r = dot.getBoundingClientRect(), w = pop.offsetWidth || 360;
  pop.style.top = `${Math.round(r.bottom + 14)}px`;
  pop.style.left = `${Math.round(Math.max(8, Math.min(innerWidth - w - 8, r.left + r.width / 2 - w + 40)))}px`;
}

{
  const dot = $('#syn-dot'), pop = $('#syn-pop');
  dot.addEventListener('click', (e) => { e.stopPropagation(); e.preventDefault(); ACC.sticky && !pop.hidden ? closePop() : openPop(true); });
  dot.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); openPop(true); } });
  dot.addEventListener('mouseenter', () => openPop(false));
  dot.addEventListener('mouseleave', closePopSoon);
  pop.addEventListener('mouseenter', () => clearTimeout(popTimer));
  pop.addEventListener('mouseleave', closePopSoon);
  document.addEventListener('pointerdown', (e) => { if (!pop.hidden && !pop.contains(e.target) && e.target !== dot) closePop(); });
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !pop.hidden) closePop(); });
}

// ---- sign in

let loginState = { mode: 'signin', startup: false, device: null };
// ---------------------------------------------------------------- onboarding
// Five short steps the first time the app opens: what Synapse is, starting agents, linking them, friends and the
// phone, and the activity tab. Settings replays it. The art is the app's own pieces (agent chips, links, keys).
const chip = (kind, name) => { const c = el('span', 'ob-chip'); c.append(el('b', '', kind), el('span', '', name)); return c; };
const wire = (label = '') => el('span', 'ob-wire', label);
const TOUR = [
  { title: 'Your agents, connected', body: 'Synapse runs Claude, Codex, Antigravity and the rest side by side, and lets them read each other and pass messages. Here is how, in six quick steps.',
    art: () => [chip('claude', 'api'), wire(), chip('codex', 'web'), wire(), chip('antigravity', 'tests')] },
  { title: 'Bring your chats', body: 'Already chatting with Claude Code or Codex? Import those chats and pick any of them up right here, in its own folder, where it left off. Nothing is copied or moved: Synapse links to them.',
    imports: true },
  { title: 'Start an agent', body: 'Add a workspace (a folder or a repo), then start agents in it. Each gets its own terminal tab, and you can split them side by side.',
    keys: [['⌃1', 'Claude'], ['⌃2', 'Codex'], ['⌘N', 'any agent'], ['⌘T', 'shell'], ['⇧⌘N', 'new worktree'], ['⌘D', 'split']] },
  { title: 'Link them', body: "The node view shows every agent on this Mac. Drag from one agent's ring to another to share its context; linked agents can message each other. Fork an agent to ask a side question without derailing it.",
    art: () => [chip('claude', 'api'), wire('reads'), chip('codex', 'web')], keys: [['⌃Tab', 'node view'], ['drag ring', 'link'], ['⇧⌘F', 'fork']] },
  { title: 'Friends and your phone', body: 'Sign in to share an agent with people you trust, read only or read and ask. The Synapse phone app sees your agents, chats with them, and opens the sites and files they make.',
    art: () => [chip('you', 'api'), wire('read and ask'), chip('mara', 'web'), el('span', 'ob-gap'), chip('phone', 'live link')] },
  { title: 'Keep score', body: 'The activity tab tracks your streak, prompts, tokens and badges, and ranks you against friends who join the board. You can replay this tour any time from Settings.',
    keys: [['▦', 'activity'], ['⌘,', 'settings']] },
];
let tour = { step: 0, first: false };
function showOnboarding(first = false) {
  tour = { step: 0, first };
  $('#onboard').hidden = false;
  drawOnboarding();
  $('#onboard').focus();
}
function endOnboarding(signIn = false) {
  $('#onboard').hidden = true;
  synapse.onboarding.done().catch(() => {});
  if (signIn) showLogin({ startup: tour.first });
  else if (tour.first && !ACC.user) synapse.account.skip().catch(() => {}); // chose not now: the sign-in screen does not come back each launch
  else top(focusedSlot())?.term.focus();
}
function drawOnboarding() {
  const card = $('#onboard-card'), s = TOUR[tour.step], last = tour.step === TOUR.length - 1;
  card.replaceChildren();
  const head = el('div', 'login-head ob-head');
  head.append(el('div', 'wordmark', 'synapse'), el('div', 'login-tag', `${tour.step + 1} of ${TOUR.length}`));
  const skip = el('button', 'login-x', '×'); skip.title = 'skip the tour'; skip.onclick = () => endOnboarding(false); head.append(skip);
  const body = el('div', 'ob-body');
  body.append(el('div', 'ob-title', s.title), el('p', 'ob-text', s.body));
  if (s.art) { const art = el('div', 'ob-art'); art.append(...s.art()); body.appendChild(art); }
  if (s.imports) body.appendChild(importRows({ browse: true }));
  if (s.keys) { const keys = el('div', 'ob-keys'); for (const [k, what] of s.keys) { const r = el('span'); r.append(el('kbd', '', k), what); keys.appendChild(r); } body.appendChild(keys); }
  const foot = el('div', 'ob-foot'), dots = el('div', 'ob-dots');
  TOUR.forEach((_, i) => { const d = el('button', i === tour.step ? 'on' : ''); d.title = `step ${i + 1}`; d.onclick = () => { tour.step = i; drawOnboarding(); }; dots.appendChild(d); });
  const back = el('button', 'btn', 'back'); back.disabled = tour.step === 0; back.onclick = () => { tour.step--; drawOnboarding(); };
  const next = el('button', 'btn sig', last ? (ACC.user ? 'start' : 'sign in') : 'next');
  next.onclick = () => (last ? endOnboarding(!ACC.user) : (tour.step++, drawOnboarding()));
  const actions = el('div', 'ob-actions');
  actions.append(back);
  if (last && !ACC.user) { const later = el('button', 'btn', 'not now'); later.onclick = () => endOnboarding(false); actions.append(later); }
  actions.append(next);
  foot.append(dots, actions);
  card.append(head, body, foot);
  next.focus();
}
$('#onboard').onkeydown = (e) => {
  if (e.key === 'Escape') endOnboarding(false);
  else if (e.key === 'ArrowRight' && tour.step < TOUR.length - 1) { tour.step++; drawOnboarding(); }
  else if (e.key === 'ArrowLeft' && tour.step > 0) { tour.step--; drawOnboarding(); }
};

async function showLogin({ startup = false, mode = 'signin' } = {}) {
  loginState = { mode, startup, device: null };
  $('#login').hidden = false;
  drawLogin();
  let prov = null;
  try { prov = await synapse.account.providers(); } catch {}
  loginState.providers = prov;
  if (!$('#login').hidden && !loginState.device) drawLogin();
}
function hideLogin() { if (loginState.device) synapse.account.cancelDevice().catch(() => {}); loginState.device = null; $('#login').hidden = true; top(focusedSlot())?.term.focus(); }

function drawLogin() {
  const card = $('#login-card'), st = loginState;
  card.replaceChildren();
  const head = el('div', 'login-head');
  head.append(el('div', 'wordmark', 'synapse'), el('div', 'login-tag', 'share agents with people you trust'));
  if (!st.startup) { const x = el('button', 'login-x', '×'); x.title = 'close'; x.onclick = hideLogin; head.append(x); }
  card.append(head);
  if (st.device) {
    const d = el('div', 'device');
    d.append(el('div', 'device-k', `finish signing in with ${st.device.provider} in your browser`), el('div', 'device-code', st.device.userCode || '...'), el('div', 'device-k wait', 'waiting for the browser'));
    const row = el('div', 'row');
    const again = el('button', 'btn', 'open browser again'); again.onclick = () => synapse.account.device(st.device.provider).then((r) => { st.device.userCode = r.userCode; drawLogin(); }).catch((e) => { st.device = null; drawLogin(); $('#login-card .login-err').textContent = e.message; });
    const cancel = el('button', 'btn', 'cancel'); cancel.onclick = () => { synapse.account.cancelDevice().catch(() => {}); st.device = null; drawLogin(); };
    row.append(again, cancel);
    card.append(d, row);
    return;
  }
  const seg = el('div', 'seg');
  for (const [m, label] of [['signin', 'sign in'], ['signup', 'create account']]) {
    const b = el('button', st.mode === m ? 'on' : '', label);
    b.onclick = () => { st.mode = m; drawLogin(); };
    seg.append(b);
  }
  card.append(seg);
  const form = el('form', 'login-form');
  const field = (type, name, placeholder, auto) => { const i = el('input'); i.type = type; i.name = name; i.placeholder = placeholder; i.autocomplete = auto; i.spellcheck = false; form.append(i); return i; };
  const name = st.mode === 'signup' ? field('text', 'name', 'your name', 'name') : null;
  const email = field('email', 'email', 'email', 'email');
  const pass = field('password', 'password', st.mode === 'signup' ? 'password (8+ characters)' : 'password', st.mode === 'signup' ? 'new-password' : 'current-password');
  const err = el('div', 'hint err login-err');
  const go = el('button', 'btn sig login-go', st.mode === 'signup' ? 'create account' : 'sign in');
  go.type = 'submit';
  form.append(err, go);
  const setErr = (t, ok = false) => { err.textContent = t || ''; err.classList.toggle('ok', ok); };
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (!email.value.trim() || !pass.value) return setErr('enter your email and password');
    go.disabled = true; setErr('');
    try {
      const b = { email: email.value.trim(), password: pass.value };
      const u = st.mode === 'signup' ? await synapse.account.signup({ ...b, name: name.value.trim() }) : await synapse.account.login(b);
      ACC.user = unwrapUser(u) || ACC.user; renderMe(); hideLogin();
      toast(st.mode === 'signup' ? 'account created · check your email to verify it' : `signed in as ${personName(ACC.user)}`);
    } catch (e2) { setErr(e2.message); go.disabled = false; }
  };
  card.append(form);
  if (st.mode === 'signin') {
    const forgot = el('button', 'login-link', 'forgot password?');
    forgot.onclick = async () => {
      if (loginState.providers?.mail === false) { setErr('password reset by email is not switched on yet'); return; }
      if (!email.value.trim()) { setErr('enter your email first, then press forgot password'); email.focus(); return; }
      try { await synapse.account.forgot(email.value.trim()); setErr('if that email has an account, a reset link is on its way', true); } catch (e) { setErr(e.message); }
    };
    card.append(forgot);
  }
  const prov = st.providers;
  const list = [['apple', 'Apple'], ['github', 'GitHub'], ['google', 'Google'], ['x', 'X']].filter(([k]) => !prov || prov[k]);
  if (list.length) {
    card.append(el('div', 'login-or', 'or continue with'));
    const row = el('div', 'login-prov');
    for (const [k, label] of list) {
      const b = el('button', 'btn', label);
      b.onclick = async () => {
        b.disabled = true;
        try { const r = await synapse.account.device(k); st.device = { provider: label, userCode: r.userCode }; drawLogin(); }
        catch (e) { b.disabled = false; setErr(e.message); }
      };
      row.append(b);
    }
    card.append(row);
  }
  if (st.startup) {
    const skip = el('button', 'login-link skip', 'continue without an account');
    skip.onclick = async () => { await synapse.account.skip().catch(() => {}); hideLogin(); };
    card.append(skip);
  }
  (name || email).focus();
}
synapse.account.onDevice((d) => {
  if (!loginState.device) return;
  if (d.status === 'approved') { loginState.device = null; hideLogin(); return; }
  loginState.device = null;
  drawLogin();
  const err = $('#login-card .login-err');
  if (err) err.textContent = d.status === 'expired' ? 'the sign-in link expired, try again' : d.error || 'sign-in failed';
});
synapse.account.onChange((u) => {
  const was = ACC.user;
  ACC.user = u; renderMe();
  if (u && !$('#login').hidden) { hideLogin(); if (!was) toast(`signed in as ${personName(u)}`); }
});
synapse.requests.onChange((f) => { ACC.feed = f || ACC.feed; workspacePost({ type: 'synapse:friends-changed' }); renderDot(); renderShareBar(); if (!$('#friends-pop').hidden) renderFriends(); });
synapse.requests.onOpen(() => openPop(true));

// ---- updates: the packaged app fetches new versions itself (updater.mjs); this only shows where it is
let UPD = {};
function renderUpdate(u) {
  UPD = u || UPD;
  const b = $('#btn-update');
  const v = UPD.version ? ` ${UPD.version}` : '';
  b.hidden = !['downloading', 'ready', 'manual', 'installing'].includes(UPD.state);
  b.disabled = UPD.state === 'downloading' || UPD.state === 'installing';
  b.textContent = UPD.state === 'ready' ? `↻ restart to update${v}`
    : UPD.state === 'manual' ? `update${v} ›`
    : UPD.state === 'installing' ? 'updating…'
    : `downloading${v} ${Math.round((UPD.progress || 0) * 100)}%`;
  b.title = UPD.state === 'manual' ? 'This copy of Synapse cannot replace itself here. Download the new version and drag it into Applications.'
    : UPD.state === 'ready' ? `Synapse${v} is ready. It also installs the next time you quit.${UPD.notes ? '\n\n' + UPD.notes : ''}` : '';
  postUpdate();
}
// the GUI shows the same thing as a card in its top right corner
const postUpdate = () => workspacePost({ type: 'synapse:update', update: { state: UPD.state || null, version: UPD.version || null, progress: UPD.progress || 0, notes: String(UPD.notes || '').slice(0, 600) } });
$('#btn-update').onclick = async () => {
  try {
    if (UPD.state === 'ready') await synapse.update.install();
    else if (UPD.state === 'manual') await synapse.update.download();
  } catch (e) { toast(e.message, true); }
};
synapse.update.onChange(renderUpdate);
synapse.update.get().then(renderUpdate, () => {});

// ---- account (profile)

async function openAccount() {
  let u = ACC.user;
  try { u = unwrapUser(await synapse.account.me()) || u; ACC.user = u; renderMe(); } catch {}
  if (!u) return showLogin();
  modal('account', (body, close) => {
    const head = el('div', 'acct-head');
    const info = el('div', 'acct-info');
    info.append(el('div', 'acct-name', personName(u)), el('div', 'acct-sub', [u.handle && `@${u.handle}`, u.email].filter(Boolean).join(' · ')));
    const badge = el('span', u.emailVerified ? 'badge ok' : 'badge', u.emailVerified ? 'verified' : 'not verified');
    if (u.email) info.querySelector('.acct-sub').append(' ', badge);
    head.append(avatar(u, 'av big'), info);
    body.append(head);
    if (u.email && !u.emailVerified) {
      const row = el('div', 'opt set'), b = el('button', 'btn', 'resend');
      row.append(el('span', 'k', 'verify email'), el('span', 'c', `we sent a link to ${u.email}`), b);
      b.onclick = async () => { b.disabled = true; try { await synapse.account.resend(); toast('verification email sent'); } catch (e) { toast(e.message, true); b.disabled = false; } };
      body.append(row);
    }
    body.append(el('div', 'sub', 'profile'));
    const field = (label, value, placeholder) => { const r = el('label', 'field'); const i = el('input'); i.value = value || ''; i.placeholder = placeholder; i.spellcheck = false; r.append(el('span', 'fk', label), i); body.append(r); return i; };
    const nm = field('name', u.name, 'your name'), hd = field('handle', u.handle, 'handle'), av = field('avatar', u.avatar, 'https://… image url');
    const perr = el('div', 'hint err');
    const prow = el('div', 'row'), save = el('button', 'btn sig', 'save profile');
    save.onclick = async () => {
      save.disabled = true; perr.textContent = '';
      try { const r = await synapse.account.update({ name: nm.value.trim(), handle: hd.value.trim().replace(/^@/, ''), avatar: av.value.trim() }); ACC.user = unwrapUser(r) || ACC.user; renderMe(); toast('profile saved'); close(); }
      catch (e) { perr.textContent = e.message; save.disabled = false; }
    };
    prow.append(save);
    body.append(perr, prow);
    body.append(el('div', 'sub', u.hasPassword === false ? 'set a password' : 'password'));
    const cur = u.hasPassword === false ? null : field('current', '', 'current password');
    if (cur) cur.type = 'password';
    const np = field('new', '', 'new password (8+ characters)'); np.type = 'password';
    const werr = el('div', 'hint err'), wrow = el('div', 'row'), change = el('button', 'btn', 'change password');
    change.onclick = async () => {
      if (np.value.length < 8) { werr.textContent = 'use at least 8 characters'; return; }
      change.disabled = true; werr.textContent = '';
      try { await synapse.account.password({ current: cur?.value || undefined, password: np.value }); toast('password changed'); if (cur) cur.value = ''; np.value = ''; change.disabled = false; }
      catch (e) { werr.textContent = e.message; change.disabled = false; }
    };
    wrow.append(change);
    body.append(werr, wrow);
    const foot = el('div', 'row');
    const web = el('button', 'btn', 'account settings on the web'), out = el('button', 'btn danger', 'sign out');
    web.onclick = () => synapse.account.openWeb('/settings').catch((e) => toast(e.message, true));
    out.onclick = async () => { try { await synapse.account.logout(); ACC.user = null; ACC.feed = { incoming: [], outgoing: [], links: [], incomingTrust: [] }; renderMe(); renderDot(); close(); toast('signed out'); } catch (e) { toast(e.message, true); } };
    foot.append(web, out);
    body.append(foot);
    body.tabIndex = 0; body.onkeydown = (e) => { if (e.key === 'Escape') close(); };
  });
}

// ---- phone (in settings): the Synapse phone app, signed in to the same account, asks once to use this Mac

let phoneBox = null, phoneDraws = 0;
async function drawPhones(box) {
  phoneBox = box;
  const draw = ++phoneDraws;
  let info = { signedIn: false, list: [] }, failed = null;
  try { info = await synapse.phone.devices(); } catch (e) { failed = e; }
  if (draw !== phoneDraws) return; // a newer draw is on its way
  box.replaceChildren();
  if (failed) box.append(el('div', 'hint err', failed.message));
  if (!info.signedIn) {
    const row = el('div', 'opt set'), b = el('button', 'btn', 'sign in');
    row.append(el('span', 'k', 'not signed in'), el('span', 'c', 'sign in here and in the Synapse phone app with the same account to see, start and message your agents from your phone'), b);
    b.onclick = () => { $('#modal').hidden = true; showLogin(); };
    return box.append(row);
  }
  for (const d of info.list) {
    const row = el('div', 'person');
    const when = d.state === 'asking' ? 'wants to use this Mac'
      : `allowed ${new Date(d.at).toLocaleDateString()} · ${d.seen ? `seen ${new Date(d.seen).toLocaleString()}` : 'not seen yet'}`;
    row.append(el('span', 'k', d.name), el('span', 'c', when));
    if (d.state === 'asking') {
      const yes = el('button', 'btn', 'allow'), no = el('button', 'btn', 'deny');
      yes.onclick = async () => { try { await synapse.phone.allow(d.id); await drawPhones(box); toast(`${d.name} can use this Mac now`); } catch (e) { toast(e.message, true); } };
      no.onclick = async () => { try { await synapse.phone.remove(d.id); await drawPhones(box); toast(`${d.name} was turned away and signed out`); } catch (e) { toast(e.message, true); } };
      row.append(yes, no);
    } else {
      const x = el('button', 'tab-close', '×');
      x.title = `remove ${d.name}: it is signed out and has to ask again`;
      x.onclick = async () => { try { await synapse.phone.remove(d.id); await drawPhones(box); toast(`${d.name} removed`); } catch (e) { toast(e.message, true); } };
      row.append(x);
    }
    box.append(row);
  }
  if (!info.list.length) box.append(el('div', 'hint', `sign in to the Synapse phone app as ${ACC.user?.email || 'this account'}: the phone shows up here to be allowed`));
  // links the phone opened: public for a while through Cloudflare, so they are listed here too and can be stopped
  const live = await synapse.phone.shares().catch(() => []);
  for (const sh of live.filter((x) => x.state !== 'error')) {
    const row = el('div', 'opt set'), stop = el('button', 'btn', 'stop');
    const left = Math.max(0, Math.ceil((sh.expires - Date.now()) / 60000));
    row.append(el('span', 'k', sh.label), el('span', 'c', sh.state === 'live' ? `open to your phone · ${left} min left · anyone with the link can see it` : 'starting…'), stop);
    stop.onclick = async () => { try { await synapse.phone.unshare(sh.id); } catch (e) { toast(e.message, true); } drawPhones(box); };
    box.append(row);
  }
}
let liveShareIds = new Set();
synapse.phone.onChanged(({ asking, shares }) => {
  if (asking) toast(`${asking} wants to use this Mac · allow it in settings`);
  if (shares) {
    for (const sh of shares) if (sh.state === 'live' && !liveShareIds.has(sh.id)) toast(`${sh.label} is open to your phone for ${Math.round((sh.expires - Date.now()) / 60000)} min · stop it in settings`);
    liveShareIds = new Set(shares.filter((x) => x.state === 'live').map((x) => x.id));
  }
  if (phoneBox?.isConnected) drawPhones(phoneBox);
});
synapse.phone.onShow(() => openSettings('phone'));
synapse.web?.onOpenSettings((page) => { if ($('#modal').hidden) openSettings(page || 'browser'); });
// the worktree cleanup ran (settings: Cleanup): sessions in removed worktrees close, the sidebar loses them
synapse.gc.onDone((last) => {
  const gone = last.results.filter((r) => !r.error);
  closeSlots(slotsIn(gone.map((r) => r.dir)));
  refresh().catch(() => {});
  if (gone.length) toast(`Cleaned up ${gone.length} unused worktree${gone.length === 1 ? '' : 's'}: ${gone.map((r) => r.pushed ? `${r.label} pushed to ${r.pushed.remote}/${r.pushed.branch}` : `${r.label} removed, branch ${r.branch || ''} kept`).join('; ')}`, false, () => openSettings('cleanup'));
});
// the phone asked for a new agent: open it like ⌃1 would, in the workspace it picked
synapse.phone.onSpawn(({ req, cwd, kind }) => {
  const wt = worktreeOf(cwd);
  if (wt) M.open.add(wt.project.key);
  newSlot(cwd, kind, null, req);
});

// ---- trusted people (in settings)

async function drawPeople(box) {
  box.replaceChildren();
  if (!ACC.user) {
    const row = el('div', 'opt set'), b = el('button', 'btn', 'sign in');
    row.append(el('span', 'k', 'not signed in'), el('span', 'c', 'sign in to add trusted people: they can ask your agents for context, and you decide on each request'), b);
    b.onclick = () => { $('#modal').hidden = true; showLogin(); };
    box.append(row);
    return;
  }
  const add = el('div', 'people-add'), inp = el('input'), go = el('button', 'btn', 'add');
  inp.placeholder = 'email or @handle'; inp.spellcheck = false;
  const err = el('div', 'hint err');
  const submit = async () => {
    const who = inp.value.trim(); if (!who) return;
    go.disabled = true; err.textContent = '';
    try { await synapse.people.add(who); inp.value = ''; await drawPeople(box); toast(`${who} is trusted`); }
    catch (e) { err.textContent = e.message; go.disabled = false; }
  };
  go.onclick = submit;
  inp.onkeydown = (e) => { if (e.key === 'Enter') { e.stopPropagation(); submit(); } };
  add.append(inp, go);
  let list = [];
  try { const r = await synapse.people.list(); list = Array.isArray(r) ? r : r?.trusted || []; }
  catch (e) { box.append(el('div', 'hint err', e.message)); }
  // people who added me and wait for an answer, on top with the same buttons as the popover
  for (const p of pendingTrust()) box.append(trustRow(p, () => drawPeople(box)));
  if (!list.length) box.append(el('div', 'hint', 'nobody yet · your agents can only ask people on this list'));
  if (list.length) box.append(el('div', 'hint access-key', 'read only: their agent reads yours · read and ask: it can also put questions to yours, answered by a copy with no tools · nobody can type instructions into your agents'));
  for (const p of list) {
    const card = el('div', 'person-card'), row = el('div', 'person');
    const meta = el('span', 'c', p.handle ? `@${p.handle}` : p.email && p.name && p.name !== p.email ? p.email : '');
    row.append(avatar(p), el('span', 'k', p.name || p.handle || p.email || '?'), meta);
    if (p.pending) row.append(el('span', 'badge', 'invited'));
    if (p.trustsYou) row.append(el('span', 'badge ok', 'trusts you'));
    const x = el('button', 'tab-close', '×');
    x.title = `remove ${p.name || p.email || p.handle} · ends every share with them`;
    x.onclick = async () => { try { await synapse.people.remove(p.id); await drawPeople(box); } catch (e) { toast(e.message, true); } };
    row.append(x);
    card.append(row, accessOf(p, () => drawPeople(box)));
    box.append(card);
  }
  box.append(add, err);
}

// What a trusted person can reach, the same words as the phone: each of my agents they see, read only or read and
// ask (switchable, or stopped here), and each of theirs I see, which only they can change.
const linksOf = (p) => (ACC.feed.links || []).filter((l) => (p.handle && l.handle === p.handle) || (!l.handle && l.owner && l.owner === p.name));
function accessOf(p, redraw) {
  const box = el('div', 'access'), links = linksOf(p);
  const mine = links.filter((l) => l.direction === 'out'), theirs = links.filter((l) => l.direction === 'in');
  const who = p.name || p.handle || 'they';
  if (!links.length) { box.append(el('div', 'access-none', `nothing shared either way · draw a link to one of ${who}'s agents on the canvas, or ask for one of theirs with a synapse request`)); return box; }
  if (mine.length) {
    const asks = mine.filter((l) => l.mode === 'talk').length;
    box.append(el('div', 'access-h', `${who} sees ${mine.length} of your agents${asks ? ` · can ask ${asks}` : ''}`));
    for (const l of mine) {
      const r = el('div', 'share'), seg = el('div', 'share-mode');
      r.append(el('span', 'mine', `your ${l.local?.name || 'agent'}`), el('span', 'arr', '→'), el('span', 'ag', `their ${l.agent?.name || 'agent'}`), seg);
      for (const [mode, label] of [['sync', 'read only'], ['talk', 'read and ask']]) {
        const b = el('button', l.mode === mode ? 'on' : '', label);
        b.onclick = async () => {
          if (l.mode === mode) return;
          try { ACC.feed.links = await synapse.shares.mode(l.edgeId, mode); toast(mode === 'talk' ? `${who}'s agent can now ask your ${l.local?.name}` : `${who}'s agent can only read your ${l.local?.name} now`); redraw(); }
          catch (e) { toast(e.message, true); }
        };
        seg.appendChild(b);
      }
      const stop = el('button', 'tab-close', '×');
      stop.title = `stop sharing your ${l.local?.name} with ${who}`;
      stop.onclick = async () => { try { ACC.feed.links = await synapse.shares.remove(l.edgeId); toast(`${who} no longer sees your ${l.local?.name}`); redraw(); } catch (e) { toast(e.message, true); } };
      r.appendChild(stop);
      box.appendChild(r);
    }
  }
  if (theirs.length) {
    box.append(el('div', 'access-h', `you see ${theirs.length} of ${who}'s agents`));
    for (const l of theirs) {
      const r = el('div', 'share');
      r.append(el('span', 'ag', `their ${l.agent?.name || 'agent'}`), el('span', 'arr', '→'), el('span', 'mine', `your ${l.local?.name || 'agent'}`), el('span', 'share-tag' + (l.mode === 'talk' ? ' on' : ''), l.mode === 'talk' ? 'read and ask' : 'read only'));
      box.appendChild(r);
    }
  }
  return box;
}

// ---- agent talk history (in settings): the last 30 days, grouped per person, newest first

const TALK_ENDS = { owner: 'you ended it', asker: 'they ended it', idle: 'idle', refused: 'refused', revoked: 'access removed', unavailable: 'agent unavailable', unsupported: 'unsupported', busy: 'busy', error: 'error' };
async function drawTalkHistory(box) {
  box.replaceChildren(el('div', 'hint', 'loading…'));
  let list;
  try { list = await synapse.talks.list(); } catch (e) { box.replaceChildren(el('div', 'hint err', e.message)); return; }
  box.replaceChildren();
  if (!Array.isArray(list) || !list.length) { box.append(el('div', 'hint', 'no conversations in the last 30 days · a friend\'s agent can ask yours once you switch a share to talk')); return; }
  const byPeer = new Map();
  for (const c of [...list].sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0))) {
    const k = c.peer || c.peerHandle || c.peerName || '?';
    if (!byPeer.has(k)) byPeer.set(k, []);
    byPeer.get(k).push(c);
  }
  for (const convs of byPeer.values()) {
    const c0 = convs[0], head = el('div', 'person');
    head.append(avatar({ name: c0.peerName, handle: c0.peerHandle }), el('span', 'k', c0.peerName || peerHandle(c0)), el('span', 'c', c0.peerHandle ? `@${c0.peerHandle}` : ''));
    box.append(head);
    for (const c of convs) {
      const owner = c.role === 'owner', n = c.turns?.length || 0;
      const row = el('div', 'talk-row' + (c.status === 'open' ? ' open' : ''));
      const what = owner ? `${c.askerName || 'their agent'} asked your ${c.targetName || 'agent'}` : `your ${c.askerName || 'agent'} asked ${c.targetName || 'their agent'}`;
      row.append(el('span', 'k', what), el('span', 'c', `${n} question${n === 1 ? '' : 's'} · ${c.status === 'open' ? 'open' : TALK_ENDS[c.endReason] || 'ended'} · ${ageOf(c.lastAt)}`));
      const q = c.turns?.[n - 1]?.q;
      row.title = q ? `last question: ${String(q).slice(0, 300)}` : '';
      row.onclick = () => openTalk(c.id);
      box.append(row);
    }
  }
}
const ageOf = (t) => { const m = Math.max(0, Math.round((Date.now() - (t || 0)) / 60000)); return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`; };


// The GUI and terminal renderer keep one session model and one PTY per session.
// Only this packaged renderer owns native capabilities; the local page gets an allowlisted bridge.
let workspaceOpen = false, workspaceReady = null, workspaceLive = false, workspaceSignature = '', workspaceView = 'session';
const workspaceFrame = $('#workspace-frame');
// the agent browser's tabs and questions, passed on to the GUI's panel
synapse.agentBrowser.onState((state) => workspacePost({ type: 'synapse:browser-state', state }));
synapse.agentBrowser.onShow(({ agent }) => workspacePost({ type: 'synapse:browser-show', agent }));
synapse.agentBrowser.onAsk(() => synapse.agentBrowser.state().then((state) => workspacePost({ type: 'synapse:browser-state', state, ask: true }), () => {}));
// a sheet over the GUI hides the browser (a native view would sit on top of it); the panel places it again after
new MutationObserver(() => workspacePost({ type: 'synapse:browser-cover', covered: !$('#modal').hidden })).observe($('#modal'), { attributes: true, attributeFilter: ['hidden'] });
const workspacePost = (data) => {
  if (workspaceLive && workspaceFrame.src) workspaceFrame.contentWindow.postMessage(data, new URL(workspaceFrame.src).origin);
};
// the chosen theme's own colours for the GUI (Dracula, Nord, ...); Signal and Night keep the GUI's designed palettes
function guiLook() { const t = themeOf(); return ['signal', 'night'].includes(t.id) ? null : { paper: t.paper, ink: t.ink, sig: t.sig }; }
function workspaceState() {
  const pane = (node) => {
    if (typeof node !== 'number') return { direction: node.direction, first: pane(node.first), second: pane(node.second) };
    const s = slot(node);
    return s && top(s) ? { key: `pane-${root(s).key}`, id: `desktop-${top(s).key}` } : null;
  };
  const layout = M.layouts.find((node) => paneIds(node).includes(M.focused));
  return {
    projects: M.projects, profiles: M.profiles, theme: document.documentElement.dataset.theme, look: guiLook(), orchestrator: M.orchestrator || null, brainDir: M.brainDir || null, accounts: M.accounts || null,
    layout: layout == null ? null : pane(layout),
    active: top(focusedSlot()) ? `desktop-${top(focusedSlot()).key}` : null,
    sessions: M.slots.flatMap((s) => s.sessions.map((x) => ({
      id: `desktop-${x.key}`, pty: x.pty, pid: x.pid, backendId: M.agents[x.pty]?.synapseId || null,
      pane: `pane-${root(s).key}`,
      name: x.orchestrator ? x.title : M.agents[x.pty]?.name || x.title, kind: x.kind, cwd: s.worktree,
      projectKey: x.orchestrator ? 'synapse:orchestrator' : worktreeOf(s.worktree)?.project.key || s.worktree,
      project: x.orchestrator ? 'Brain' : worktreeOf(s.worktree)?.project.label || s.worktree.split('/').pop(),
      orchestrator: !!x.orchestrator, ...(x.orchestrator ? { brainModel: x.brainModel || null } : {}), account: x.account || '',
      status: x.exited ? 'exited' : statusOf(x) === 'working' ? 'busy' : statusOf(x),
      lastActivity: x.updatedAt, parent: x.parent == null ? null : `desktop-${sess(s, x.parent)?.key}`,
      exited: x.exited, drawer: !!x.drawer,
    }))),
  };
}
function syncWorkspace(force = false) {
  if (!workspaceLive || !workspaceOpen) return;
  for (const [place, d] of docks) if (!M.slots.some((s) => s.sessions.includes(d.x))) undock(place); // a closed session leaves no empty box
  const state = workspaceState(), signature = JSON.stringify(state);
  if (!force && signature === workspaceSignature) return;
  workspaceSignature = signature;
  workspacePost({ type: 'synapse:desktop-state', state });
}
function showWorkspace(open) {
  if (open !== workspaceOpen && fanOpen) closeFan();
  workspaceOpen = open;
  $('.side').inert = $('.main').inert = open;
  $('#desktop-workspace').inert = !open;
  $('.side').setAttribute('aria-hidden', String(open)); $('.main').setAttribute('aria-hidden', String(open));
  workspacePost({ type: 'synapse:desktop-visibility', visible: open });
  $('#desktop-workspace').hidden = !open;
  document.body.classList.toggle('gui-mode', open);
  $('#mode-gui').setAttribute('aria-pressed', String(open));
  $('#mode-terminal').setAttribute('aria-pressed', String(!open));
  if (open) { closeCanvas(); syncWorkspace(true); }
  else { for (const place of [...docks.keys()]) undock(place); render(); if (activityOpen) $('#activity').focus(); else top(focusedSlot())?.term.focus(); }
}
async function openWorkspace() {
  showWorkspace(true);
  $('#workspace-error').hidden = true;
  try {
    workspaceReady ||= synapse.canvas().then((url) => { workspaceFrame.src = `${url}?desktop=1`; }).catch((e) => { workspaceReady = null; throw e; });
    await workspaceReady;
  } catch (e) { $('#workspace-error p').textContent = e.message; $('#workspace-error').hidden = false; }
}
$('#workspace-retry').onclick = () => { workspaceReady = null; openWorkspace(); };
// Terminals inside the GUI. The page keeps an empty box where a terminal belongs (a session's Terminal tab, the
// drawer under the chat) and reports where it is; the session's own xterm moves over the page into that box, so
// typing, colours, mouse and approvals work exactly as in Terminal mode. Nothing is streamed or copied.
const dockLayer = document.createElement('div'); dockLayer.id = 'gui-docks'; $('#desktop-workspace').append(dockLayer);
const docks = new Map(); // 'main' | 'drawer' -> { x, box }
function undock(place) {
  const d = docks.get(place); if (!d) return;
  docks.delete(place); d.box.remove();
  if (d.x.docked === place) { d.x.docked = null; d.x.el.classList.remove('visible'); if (M.slots.some((s) => s.sessions.includes(d.x))) $('#stage').appendChild(d.x.el); }
}
function dock({ place, id, rect, covers = [], focus = false, moving = false } = {}) {
  if (!['main', 'drawer'].includes(place)) throw new Error('Unknown terminal place.');
  for (const [p, d] of docks) if (!M.slots.some((s) => s.sessions.includes(d.x))) undock(p); // closed meanwhile
  if (!id || !rect || !workspaceOpen) { undock(place); render(); return; }
  const { x } = ownSession(id);
  const n = (v) => Math.max(0, Math.min(10000, Math.round(Number(v) || 0)));
  let d = docks.get(place);
  if (d && d.x !== x) { undock(place); d = null; }
  for (const [p, other] of docks) if (p !== place && other.x === x) undock(p);
  if (!d) {
    // a terminal arriving fades in instead of popping up
    const box = el('div', 'gui-dock entering'); dockLayer.append(box);
    box.append(x.el); x.docked = place; x.el.classList.add('visible'); x.el.style.cssText = '';
    d = { x, box, size: '' }; docks.set(place, d);
    requestAnimationFrame(() => requestAnimationFrame(() => box.classList.remove('entering')));
  }
  d.box.style.background = termTheme().background || '';
  Object.assign(d.box.style, { left: `${n(rect.x)}px`, top: `${n(rect.y)}px`, width: `${n(rect.width)}px`, height: `${n(rect.height)}px` });
  // cards the page shows over the terminal (an update, a toast) stay visible and clickable: cut them out of the box
  const w = n(rect.width), h = n(rect.height), holes = (Array.isArray(covers) ? covers : []).slice(0, 4)
    .map((c) => ({ x: n(c.x) - n(rect.x), y: n(c.y) - n(rect.y), w: n(c.width), h: n(c.height) }))
    .filter((c) => c.x < w && c.y < h && c.x + c.w > 0 && c.y + c.h > 0);
  d.box.style.clipPath = holes.length ? `path(evenodd, "M0 0H${w}V${h}H0Z${holes.map((c) => `M${c.x - 6} ${c.y - 6}h${c.w + 12}v${c.h + 12}h${-(c.w + 12)}Z`).join('')}")` : '';
  // moving the box is free; only a new size makes the terminal measure and redraw its rows. While a panel slides
  // (moving) the box follows it frame by frame and the rows are measured once, when it settles
  const size = `${n(rect.width)}x${n(rect.height)}`, resized = !moving && d.size !== size; if (!moving) d.size = size;
  if (resized || focus) requestAnimationFrame(() => { if (x.el.isConnected) { if (resized) x.fit.fit(); if (focus) x.term.focus(); } });
}
const ownSession = (id) => {
  for (const s of M.slots) {
    const x = s.sessions.find((x) => `desktop-${x.key}` === id);
    if (x) return { s, x };
  }
  throw new Error('This session is no longer open.');
};
async function friendsSnapshot() {
  if (!ACC.user) return { signedIn: false };
  const [, agents] = await Promise.all([loadPeople(true), synapse.requests.agents().catch(() => [])]);
  ACC.agents = agents;
  const who = (x) => x && { handle: x.handle || null, name: x.name || x.handle || null };
  const req = (r) => ({ id: r.id, kind: r.kind === 'offer' ? 'offer' : 'ask', mode: r.mode || null, from: who(r.from), to: who(r.to), agent: r.agent && { id: r.agent.id, name: r.agent.name, kind: r.agent.kind, project: r.agent.project || null }, target: r.target || null, note: r.note || null, best: r.kind === 'offer' ? null : bestAgent(r) });
  return {
    signedIn: true, me: who(ACC.user), canOffer: ACC.feed.canOffer !== false, offersLater: ACC.feed.offersLater || '',
    people: people.map((p) => ({ handle: p.handle || null, name: p.name || p.handle || p.email || '?', trustsYou: !!p.trustsYou, pending: !!p.pending })),
    incoming: pendingRequests().map(req), outgoing: (ACC.feed.outgoing || []).filter((r) => r.status === 'pending').map(req),
    links: (ACC.feed.links || []).map((l) => ({ direction: l.direction, owner: l.owner || null, mode: l.mode || null, agent: l.agent && { name: l.agent.name, kind: l.agent.kind }, local: l.local && { id: l.local.id, name: l.local.name } })),
    agents: agents.map((a) => ({ id: a.id, name: a.name, kind: a.kind, project: a.project || null })),
  };
}
async function desktopAction(action, args) {
  switch (action) {
    case 'state': return workspaceState();
    case 'file-pop': return synapse.filePop({ path: String(args.path || ''), cwd: String(args.cwd || ''), mode: args.mode, theme: args.theme });
    case 'view': if (['session', 'overview', 'connections', 'activity', 'canvas'].includes(args.view)) workspaceView = args.view; return;
    case 'reorder': {
      if (!['before', 'after'].includes(args.side)) throw new Error('Choose a valid position.');
      if (args.kind === 'project') {
        if (![args.from, args.to].every((key) => M.projects.some((p) => p.key === key))) throw new Error('This project is no longer open.');
        await moveProject(args.from, args.to, args.side);
      } else if (args.kind === 'worktree') {
        const p = M.projects.find((p) => p.worktrees.some((w) => w.path === args.from));
        if (!p?.worktrees.some((w) => w.path === args.to)) throw new Error('Reorder worktrees within the same project.');
        await moveWorktree(p.key, args.from, args.to, args.side);
      } else if (args.kind === 'session') {
        const from = ownSession(args.from), to = ownSession(args.to);
        if (from.s.worktree !== to.s.worktree || from.x.parent !== to.x.parent) throw new Error('Reorder sessions within the same worktree and parent.');
        if (from.x.parent == null) M.slots = moveItem(M.slots, from.s, to.s, args.side);
        else {
          if (from.s !== to.s) throw new Error('Reorder forks of the same parent.');
          from.s.sessions = moveItem(from.s.sessions, from.x, to.x, args.side);
          const walk = (parent = null) => children(from.s, parent).flatMap((x) => [x, ...walk(x.id)]);
          from.s.sessions = walk();
        }
      } else throw new Error('Choose a project, worktree, or session to reorder.');
      if (persist) { const saved = snapshot(); await synapse.sessions.save(saved); lastSaved = JSON.stringify(saved); }
      render();
      return workspaceState();
    }
    case 'preference': return synapse.workspace.save(args.key, args.value);
    case 'orchestrator': return setOrchestrator(args || {});
    case 'brain-chat': return brainChat(args || {});
    case 'new-session': {
      // a terminal under the chat (drawer) may open in any folder inside an open worktree; it stays out of the GUI's list
      const worktrees = M.projects.flatMap((p) => p.worktrees.map((w) => w.path));
      const cwd = worktrees.includes(args.cwd) ? args.cwd : args.drawer && worktrees.filter((w) => String(args.cwd || '').startsWith(`${w}/`)).sort((a, b) => b.length - a.length)[0];
      if (!cwd) throw new Error('Choose an open project.');
      if (!Object.hasOwn(M.profiles, args.kind)) throw new Error('Choose an installed agent profile.');
      const prompt = typeof args.prompt === 'string' && args.prompt.trim() && args.kind !== 'shell' ? args.prompt.slice(0, 12000) : null;
      const before = new Set(M.slots.map((s) => s.id));
      const model = typeof args.model === 'string' && args.model ? args.model.slice(0, 160) : null; // a model from the New session screen's list
      // effort and permission mode from the model picker; the app checks them against the agent's own choices
      const tune = { effort: typeof args.effort === 'string' ? args.effort.slice(0, 20) : '', mode: typeof args.mode === 'string' ? args.mode.slice(0, 30) : '' };
      const account = typeof args.account === 'string' && !args.drawer ? args.account.slice(0, 80) : undefined; // Settings > Accounts ('' the Mac's own sign-in)
      await newSlot(cwd, args.kind, null, null, { prompt, drawer: !!args.drawer, model, tune: tune.effort || tune.mode ? tune : null, account });
      const made = M.slots.find((s) => !before.has(s.id));
      if (!made?.sessions[0]) throw new Error('The session could not start. Check the agent command in Settings.');
      return { id: `desktop-${made.sessions[0].key}` };
    }
    case 'select': { const { s, x } = ownSession(args.id); M.focused = s.id; focusPath(s, x.id); render(); return; }
    case 'git': {
      const { s } = ownSession(args.id), dir = s.worktree;
      if (args.op === 'changes') return synapse.git.changes(dir);
      if (args.op === 'commit') return synapse.git.commit(dir, String(args.message || '').slice(0, 4000));
      if (args.op === 'push') return synapse.git.push(dir);
      if (args.op === 'pr') return synapse.git.pr(dir);
      throw new Error('Unknown git action.');
    }
    case 'models': return synapse.models(String(args.kind || ''));
    case 'paste': return synapse.files.fromClipboard();
    case 'save-file': return synapse.files.save(String(args.name || ''), String(args.data || ''));
    case 'attach': { if (!args.id && typeof args.cwd === 'string') return synapse.files.pick(args.cwd); const { s } = ownSession(args.id); return synapse.files.pick(s.worktree); }
    case 'dock': return dock(args);
    case 'update': {
      if (UPD.state === 'ready') return synapse.update.install();
      if (UPD.state === 'manual') return synapse.update.download();
      throw new Error('No update is ready yet.');
    }
    // the GUI closing a session unused for a long time (its Tidy up setting): never one that is working, never asks
    case 'expire': {
      const { s, x } = ownSession(args.id), branch = sessionBranch(s, x.id);
      if (branch.some((id) => statusOf(sess(s, id)) === 'working')) return { closed: false };
      closeSession(s, x.id); render(); return { closed: true };
    }
    // another account for the same conversation (Settings > Accounts): it starts again resumed, signed in as that one.
    // A subscription's sign-in folder shares the transcripts, so the chat goes on where it was
    case 'account': {
      const { s, x } = ownSession(args.id); if (x.exited) throw new Error('This session has ended.');
      const account = typeof args.account === 'string' ? args.account.slice(0, 80) : '';
      if ((x.account || '') === account) return { id: args.id };
      if (account && !M.accounts?.accounts?.some((a) => a.id === account && a.kind === x.kind)) throw new Error('That account is not for this agent.');
      if (statusOf(x) === 'working') throw new Error('It is working. Switch accounts when this turn is done (or stop it first).');
      const resume = x.resume;
      if (!resume?.transcript && x.kind !== 'opencode') throw new Error('Synapse has not found this conversation yet; send a first message, then switch.');
      const wt = s.worktree, title = x.title, wasFocused = M.focused === s.id, brain = x.orchestrator ? { model: x.brainModel, titled: x.titled, key: x.key, at: M.slots.indexOf(s) } : null;
      closeSession(s, x.id);
      await new Promise((r) => setTimeout(r, 600)); // let the old process let go of its conversation
      if (brain) { const made = await startBrain({ kind: x.kind, resume, title, account, ...brain }); if (!made) throw new Error('The Brain chat could not start on that account.'); render(); scheduleSave(); return { id: `desktop-${made.x.key}`, restarted: true }; }
      const made = await newSlot(wt, x.kind, null, null, { resume, title, account, quiet: !wasFocused });
      const n = made?.sessions[0];
      if (!n) throw new Error('The session could not start on that account.');
      scheduleSave();
      return { id: `desktop-${n.key}`, restarted: true };
    }
    // a different model in the same thread: Claude Code switches in place (/model); the others start the
    // same conversation again on the new model (their resume flag plus the model's), in the same place
    case 'model': {
      const { s, x } = ownSession(args.id); if (x.exited) throw new Error('This session has ended.');
      const model = String(args.model || ''), effort = /^[a-z]{2,12}$/.test(args.effort || '') ? args.effort : '';
      if (!/^[\w.:@/#+\[\]-]{1,160}$/.test(model)) throw new Error('Choose a model.');
      // another agent altogether (Claude to Codex...): it starts in the same place with the conversation so far
      // (the GUI wrote it to a handoff file, the prompt says where), and the chat shows both as one thread
      // a Brain chat stays the same Brain chat (its place, name and key), whichever agent or model runs it
      const rebrain = async (opts) => {
        const at = M.slots.indexOf(s), keep = { title: x.title, titled: !!x.titled, key: x.key }, wasFocused = M.focused === s.id;
        closeSession(s, x.id);
        if (opts.resume) await new Promise((r) => setTimeout(r, 600)); // let the old process let go of its conversation
        const made = await startBrain({ ...opts, ...keep, model, tune: effort ? { effort } : null, at });
        if (!made) throw new Error('The Brain chat could not start on that agent.');
        if (wasFocused) M.focused = made.s.id;
        render(); scheduleSave();
        return { id: `desktop-${made.x.key}`, restarted: true };
      };
      if (args.kind && args.kind !== x.kind) {
        if (!['claude', 'codex', 'opencode', 'antigravity'].includes(args.kind)) throw new Error('That agent cannot take over a thread.');
        if (statusOf(x) === 'working') throw new Error('It is working. Switch when this turn is done (or stop it first).');
        if (x.orchestrator) return rebrain({ kind: args.kind, prompt: typeof args.prompt === 'string' && args.prompt.trim() ? args.prompt.slice(0, 12000) : null });
        const wt = s.worktree, title = x.title, wasFocused = M.focused === s.id;
        closeSession(s, x.id);
        const made = await newSlot(wt, args.kind, null, null, { title: title && title !== x.kind ? title : args.kind, prompt: typeof args.prompt === 'string' && args.prompt.trim() ? args.prompt.slice(0, 12000) : null, model, tune: effort ? { effort } : null, quiet: !wasFocused });
        const n = made?.sessions[0];
        if (!n) throw new Error('The new agent could not start.');
        return { id: `desktop-${n.key}`, restarted: true };
      }
      if (x.kind === 'claude') {
        await synapse.pty.submit(x.pty, `/model ${model}`);
        if (x.orchestrator) { x.brainModel = model; scheduleSave(); } // it comes back on this model
        return { id: args.id };
      }
      if (!['codex', 'opencode', 'antigravity'].includes(x.kind)) throw new Error('This agent cannot change model in a thread.');
      if (statusOf(x) === 'working') throw new Error('It is working. Switch the model when this turn is done (or stop it first).');
      const resume = x.resume;
      if (!resume?.transcript && x.kind !== 'opencode') throw new Error('Synapse has not found this conversation yet; send a first message, then switch.');
      if (x.orchestrator) return rebrain({ kind: x.kind, resume });
      const wt = s.worktree, kind = x.kind, title = x.title, wasFocused = M.focused === s.id;
      closeSession(s, x.id);
      await new Promise((r) => setTimeout(r, 600)); // let the old process let go of its conversation
      const made = await newSlot(wt, kind, null, null, { resume, title, model, tune: effort ? { effort } : null, quiet: !wasFocused });
      const n = made?.sessions[0];
      if (!n) throw new Error('The session could not start again on that model.');
      return { id: `desktop-${n.key}`, restarted: true };
    }
    case 'submit': {
      const { x } = ownSession(args.id); if (x.exited) throw new Error('This session has ended.');
      // a Brain chat is named after its first message, like a new ChatGPT chat
      if (x.orchestrator && !x.titled && typeof args.text === 'string' && args.text.trim()) { x.titled = true; x.title = forkTitle(args.text); render(); scheduleSave(); }
      return synapse.pty.submit(x.pty, args.text);
    }
    // approvals from the GUI: what the terminal shows now, and a few safe keys (a menu choice, Enter, Escape, arrows)
    case 'screen': {
      const { x } = ownSession(args.id), buffer = x.term.buffer.active, lines = [];
      for (let i = buffer.viewportY; i < buffer.viewportY + x.term.rows; i++) lines.push(buffer.getLine(i)?.translateToString(true) || '');
      return { lines: lines.join('\n').trimEnd().split('\n').slice(-40) };
    }
    case 'keys': {
      const { x } = ownSession(args.id); if (x.exited) throw new Error('This session has ended.');
      const KEYS = { enter: '\r', escape: '\x1b', up: '\x1b[A', down: '\x1b[B', left: '\x1b[D', right: '\x1b[C', tab: '\t', space: ' ' };
      // your own answer to an agent's question: plain text, no control characters (Enter is its own key)
      if (typeof args.text === 'string') {
        const text = args.text.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 2000);
        if (!text.trim()) throw new Error('Type an answer first.');
        return synapse.pty.write(x.pty, text);
      }
      const key = String(args.key || '');
      const data = KEYS[key] ?? (/^[1-9yna]$/.test(key) ? key : null);
      if (data == null) throw new Error('That key is not allowed here.');
      return synapse.pty.write(x.pty, data);
    }
    // Stop: interrupt the agent's turn the way its own terminal does. Most stop on Escape; OpenCode wants Escape
    // twice ("esc again to interrupt"), Cursor's agent stops on Ctrl+C
    case 'interrupt': {
      const { x } = ownSession(args.id); if (x.exited) throw new Error('This session has ended.');
      const kind = x.kind || '';
      if (kind === 'cursor-agent') return synapse.pty.write(x.pty, '\x03');
      await synapse.pty.write(x.pty, '\x1b');
      if (kind === 'opencode') { await new Promise((r) => setTimeout(r, 150)); await synapse.pty.write(x.pty, '\x1b'); }
      return true;
    }
    case 'output': {
      const { x } = ownSession(args.id), buffer = x.term.buffer.active, lines = [];
      for (let i = Math.max(0, buffer.length - 500); i < buffer.length; i++) lines.push(buffer.getLine(i)?.translateToString(true) || '');
      return { terminal: lines.join('\n').trimEnd(), messages: [], chat: [], hasMore: buffer.length > 500 };
    }
    case 'rename': {
      const { x } = ownSession(args.id);
      const name = String(args.name || '').trim().slice(0, 48);
      return renameTab(x, name);
    }
    case 'fork': {
      const { s, x } = ownSession(args.id), before = s.sessions.length;
      const question = typeof args.question === 'string' ? args.question.trim() : '';
      if (question.length > 12000) throw new Error('That is too long for a fork.');
      const kind = typeof args.kind === 'string' && args.kind ? args.kind : x.kind, where = args.where === 'worktree' ? 'worktree' : 'here';
      const model = typeof args.model === 'string' && /^[\w.:@/#+\[\]-]{1,160}$/.test(args.model) ? args.model : null;
      // another agent, or its own worktree: it starts from the conversation's write-up (the GUI made it, the prompt
      // says where), with what to explore after it. The fork tree still shows it under its parent
      if (kind !== x.kind || where === 'worktree' || model || typeof args.prompt === 'string') {
        if (!['claude', 'codex', 'opencode', 'antigravity'].includes(kind) || !M.profiles[kind]) throw new Error('That agent cannot take a fork.');
        const handed = typeof args.prompt === 'string' ? args.prompt.trim().slice(0, 10000) : '';
        const prompt = [handed, question && (handed ? `In this fork, work on: ${question}` : question)].filter(Boolean).join('\n\n') || null;
        const title = question ? forkTitle(question) : `fork · ${M.profiles[kind]?.label || kind}`;
        if (where === 'worktree') {
          const home = worktreeOf(s.worktree);
          if (!home) throw new Error('This session is not in a project Synapse knows, so it cannot get a worktree.');
          const name = branchName(`fork-${(question || kind).toLowerCase().split(/\s+/).slice(0, 4).join('-')}`).slice(0, 40).replace(/[-./]+$/, '') + `-${Date.now().toString(36).slice(-4)}`;
          const dir = await synapse.worktree.add({ repo: home.project.path, name, from: s.worktree });
          await refresh(); M.open.add(home.project.key);
          await synapse.worktree.setup({ repo: home.project.path, dir, choose: {} }).catch(() => {});
          const made = await newSlot(dir, kind, null, null, { title, prompt, model, forkOfPty: x.pty, forkQ: question });
          const n = made?.sessions[0];
          if (!n) throw new Error('The fork could not start.');
          return { id: `desktop-${n.key}` };
        }
        const prof = M.profiles[kind];
        const child = await makeSession(s, {
          kind, title, question, parent: x.id,
          spawn: (cols, rows) => synapse.pty.spawn({ cwd: s.worktree, kind, command: prof.command, cols, rows, prompt, ...(model ? { model } : {}), forkOfPty: x.pty, forkQ: question }),
        });
        child.injected = false; child.named = false;
        selectSession(s, child.id); render();
        return { id: `desktop-${child.key}` };
      }
      if (!M.demo && !['claude', 'codex'].includes(x.kind)) throw new Error('Native conversation forks are supported for Claude Code and Codex.');
      await fork(question, { parentPty: x.pty });
      if (s.sessions.length === before) throw new Error('The agent is not ready to fork yet. Send its first prompt, then try again.');
      return { id: `desktop-${top(s).key}` };
    }
    case 'close': { const { s, x } = ownSession(args.id); requestCloseSession(s, x.id); return; }
    // the GUI's own add-workspace dialog (public/workspace.mjs) asks for these; the terminal view keeps promptProject
    case 'add-project': if (workspaceOpen && workspaceLive) { workspacePost({ type: 'synapse:add-project' }); return; } return promptProject();
    case 'project-library': { let library = []; try { library = await synapse.project.library(); } catch {} return { home: M.home || '', library }; }
    case 'project-find': return { found: await synapse.project.find(String(args.query || '')) };
    case 'browser-tabs': return { tabs: await synapse.web.tabs() };
    case 'browser-read': return { pages: await synapse.web.read(Array.isArray(args.ids) ? args.ids : []) };
    case 'browser-shot': return synapse.web.shot(String(args.id || ''));
    case 'project-add': {
      const mode = String(args.mode || ''), value = String(args.value || '').trim();
      if (mode !== 'pick' && !value) throw new Error(mode === 'clone' ? 'Paste a repository URL.' : mode === 'new' ? 'Name the workspace.' : 'Enter a folder.');
      if (mode === 'clone') onCloneLine = (line) => workspacePost({ type: 'synapse:clone-progress', line });
      let dir;
      try { dir = mode === 'pick' ? await synapse.project.pick() : mode === 'clone' ? await synapse.project.clone(value) : mode === 'new' ? await synapse.project.create(value) : await synapse.project.add(value); }
      finally { onCloneLine = null; }
      if (!dir) return null;
      await refresh();
      const wt = worktreeOf(dir); if (wt) M.open.add(wt.project.key);
      syncWorkspace(true);
      return { dir };
    }
    case 'worktree': {
      const p = M.projects.find((p) => p.key === args.key);
      if (!p) throw new Error('Choose an open project.');
      return args.board ? openWorktreeBoard(p) : promptWorktree(p, args.forNew ? 'new' : 'existing', { forNew: !!args.forNew });
    }
    case 'worktree-merged': return synapse.worktree.merged(!!args.force);
    case 'worktree-keep': return synapse.worktree.keep(String(args.path || ''), !!args.keep); // the GUI says what happened
    case 'project-menu': {
      const p = M.projects.find((p) => p.key === args.key);
      if (!p) throw new Error('Choose an open project.');
      const rename = (title, current, save) => {
        promptText(title, 'Enter a new name', current, async (name) => { try { await save(name); await refresh(); } catch (e) { toast(e.message, true); } });
        const input = $('#modal-body input'); input.value = current; input.select();
      };
      const worktrees = p.worktrees.map((w) => ({ label: w.name, sub: [
        { label: 'New session', sub: agentMenu(w.path) },
        { label: 'Rename', run: () => rename('Rename worktree', w.name, (name) => synapse.worktree.rename(w.path, name)) },
        revealItem(w.path),
        ...(!w.home ? [{ label: 'Delete worktree', danger: true, run: () => removeWorktreeAsk(p, w) }] : []),
      ] }));
      contextMenu([
        { label: 'New worktree', run: () => promptWorktree(p) },
        { label: 'Manage worktrees…', run: () => openWorktreeBoard(p) },
        { label: 'Worktrees', sub: worktrees },
        { label: 'Rename project', run: () => rename('Rename project', p.label, (name) => synapse.project.rename(p.key, name)) },
        ...(await browserItem(p).then((b) => (b ? [b] : []))),
        '-', { label: 'Remove from sidebar', danger: true, run: () => removeFromSidebar(p.worktrees.map((w) => w.path), p.label, p.key) },
      ], Math.max(0, Number(args.x) || 0), Math.max(guiTop(), (Number(args.y) || 0) + guiTop()));
      return;
    }
    // the agent browser: the panel's browser area, in the page's coordinates; the window's are the frame's plus these
    case 'browser-bounds': {
      const f = workspaceFrame.getBoundingClientRect(), b = args.bounds;
      return synapse.agentBrowser.bounds(String(args.agent || ''), b && $('#modal').hidden ? { x: f.left + b.x, y: f.top + b.y, width: b.width, height: b.height } : null);
    }
    case 'browser-user': return synapse.agentBrowser.user(String(args.agent || ''), String(args.action || ''), args.args || {});
    case 'browser-answer': return synapse.agentBrowser.answer(String(args.id || ''), String(args.choice || ''));
    case 'browser-state': return synapse.agentBrowser.state();
    case 'settings': return openSettings(typeof args?.pane === 'string' ? args.pane : undefined);
    // friends, for the GUI's Add connection and Connections view: who you trust, what waits on you, and the four
    // answers (share, ask, accept, deny). Agents are named by their Synapse id.
    case 'friends': return friendsSnapshot();
    case 'sign-in': return showLogin();
    case 'people-add': { const who = String(args.who || '').trim().slice(0, 120); if (!who) throw new Error('Enter an email or @handle.'); const r = await synapse.people.add(who); await loadPeople(true); return { ok: true, person: r?.person?.handle || who }; }
    case 'friend-offer': return synapse.requests.offer(String(args.to || ''), String(args.agent || ''), args.mode === 'sync' ? 'sync' : 'talk');
    case 'friend-ask': return synapse.requests.ask(String(args.to || ''), String(args.agent || ''), String(args.target || '').slice(0, 120));
    case 'friend-accept': {
      const ids = Array.isArray(args.agents) ? args.agents.map(String).filter(Boolean) : [];
      if (!ids.length) throw new Error('Choose which of your agents to share.');
      return synapse.requests.accept(String(args.id || ''), ids, args.talk !== false);
    }
    case 'friend-accept-offer': return synapse.requests.acceptOffer(String(args.id || ''), String(args.receiver || ''));
    case 'friend-deny': return synapse.requests.deny(String(args.id || ''));
    case 'friend-cancel': return synapse.requests.cancel(String(args.id || ''));
    case 'account': return openAccount();
    case 'canvas': return openCanvas();
    case 'canvas-ready': syncCanvasBranches(); return;
    case 'canvas-menu': return canvasMenu(args, { left: 0, top: guiTop() });
    case 'drag-regions': return dragRegions(args);
    case 'switch-session': if (/^[1-9\[\]]$/.test(args.key)) switchSession(args.key); return;
    case 'activity': workspacePost({ type: 'synapse:desktop-navigate', view: 'activity' }); return;
    case 'activity:get': return synapse.activity.get();
    case 'board:get': return synapse.board.get();
    case 'board:join': return synapse.board.join();
    case 'board:leave': return synapse.board.leave();
    case 'fork-tree': { if (args.id) { const { s, x } = ownSession(args.id); M.focused = s.id; focusPath(s, x.id); } return openFan(); }
    case 'split': { if (args.id) { const { s, x } = ownSession(args.id); M.focused = s.id; focusPath(s, x.id); } await splitShell(args.direction === 'down' ? 'down' : 'right'); return workspaceState(); }
    case 'theme': { if (['night', 'signal'].includes(args.theme)) { setLook({ theme: args.theme }); applyLook(true); } return; }
    default: throw new Error('Unknown workspace action.');
  }
}
// the GUI's saved preferences, read at launch so its first page does not wait for them
let earlyPreferences = synapse.workspace.load().catch(() => ({}));
addEventListener('message', async (event) => {
  if (!workspaceFrame.src || event.source !== workspaceFrame.contentWindow || event.origin !== new URL(workspaceFrame.src).origin) return;
  if (event.data?.type === 'synapse:desktop-bootstrap') {
    const preferences = await (earlyPreferences || synapse.workspace.load().catch(() => ({}))); earlyPreferences = null;
    event.source.postMessage({ type: 'synapse:desktop-bootstrap', preferences }, event.origin);
    return;
  }
  if (event.data?.type === 'synapse:desktop-ready') { workspaceLive = true; syncWorkspace(true); sendChrome(); postUpdate(); return; }
  const { type, request, action, args = {} } = event.data || {};
  if (type !== 'synapse:desktop-call' || typeof request !== 'string' || request.length > 80) return;
  try {
    const value = await desktopAction(action, args);
    workspacePost({ type: 'synapse:desktop-reply', request, value });
    if (action !== 'preference' && action !== 'drag-regions') syncWorkspace(true);
  } catch (e) { workspacePost({ type: 'synapse:desktop-reply', request, error: e.message }); }
});
$('#mode-gui').onclick = openWorkspace;
$('#mode-terminal').onclick = () => showWorkspace(false);
$('#desktop-settings').onclick = openSettings;
// On macOS the GUI has no toolbar of its own (unless the agent bar is on): its header is the window's title bar.
// The page reports where its header strips and their controls are; the strips become drag regions here,
// pointer-events none, so clicks still reach the page, and the controls stay clickable.
function guiTop() { return Math.round($('#desktop-workspace').getBoundingClientRect().top); }
const dragLayer = document.createElement('div'); dragLayer.id = 'gui-drag'; $('#desktop-workspace').append(dragLayer);
function dragRegions({ areas = [], holes = [] } = {}) {
  const box = (r, drag) => {
    const d = document.createElement('div');
    const n = (v) => Math.max(0, Math.min(4000, Number(v) || 0));
    d.style.cssText = `left:${n(r.x)}px;top:${n(r.y)}px;width:${n(r.w)}px;height:${n(r.h)}px;-webkit-app-region:${drag ? 'drag' : 'no-drag'}`;
    return d;
  };
  if (!Array.isArray(areas) || !Array.isArray(holes)) return;
  dragLayer.replaceChildren(...areas.slice(0, 8).map((r) => box(r, true)), ...holes.slice(0, 80).map((r) => box(r, false)));
}
const sendChrome = () => workspacePost({ type: 'synapse:desktop-chrome', inset: WIN || document.body.classList.contains('full-screen') || getComputedStyle($('.desktop-toolbar')).display !== 'none' ? 0 : 76 });
new ResizeObserver(sendChrome).observe($('#desktop-workspace'));

// ---------------------------------------------------------------- boot

// ---------------------------------------------------------------- Windows: say Ctrl, not ⌘

const winKeys = (t) => t.replace(/⇧⌘/g, 'Ctrl+Shift+Alt+').replace(/⌘/g, 'Ctrl+Shift+').replace(/⌃/g, 'Ctrl+').replace(/⌥/g, 'Alt+')
  .replace(/⇧/g, 'Shift+').replace(/⌫/g, 'Backspace').replace(/\bthis Mac\b/g, 'this PC').replace(/\byour Mac\b/g, 'your PC');
const MAC_GLYPHS = /[⌘⌃⌥⇧⌫]|\b(this|your) Mac\b/;
function winText(root) {
  if (root.nodeType === Node.TEXT_NODE) { if (MAC_GLYPHS.test(root.data) && !root.parentElement?.closest('.xterm')) root.data = winKeys(root.data); return; }
  if (root.nodeType !== Node.ELEMENT_NODE || root.closest('.xterm')) return;
  for (const e of [root, ...root.querySelectorAll('[title], [aria-label]')]) for (const a of ['title', 'aria-label']) { const v = e.getAttribute(a); if (v && MAC_GLYPHS.test(v)) e.setAttribute(a, winKeys(v)); }
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) if (MAC_GLYPHS.test(n.data) && !n.parentElement?.closest('.xterm')) n.data = winKeys(n.data);
}
synapse.onNotch?.(({ notch, full }) => { document.body.style.setProperty('--notch', `${notch}px`); document.body.classList.toggle('full-screen', full); sendChrome(); });
if (WIN) {
  document.body.classList.add('win');
  winText(document.body);
  new MutationObserver((list) => {
    for (const m of list) {
      if (m.target.nodeType === Node.ELEMENT_NODE && m.target.closest('.xterm')) continue;
      if (m.type === 'attributes' || m.type === 'characterData') winText(m.target);
      else m.addedNodes.forEach(winText);
    }
  }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['title', 'aria-label'] });
}

(async () => {
  const flags = await synapse.flags();
  M.home = flags.home || '';
  // the GUI's server is already starting (main starts it with the app): make sure, while the sessions come back
  // Synapse is GUI only: the Terminal view (raw terminals with forks) is gone; tests may still ask for it
  const wantGui = flags.view !== 'terminal';
  if (wantGui) synapse.canvas().catch(() => {});
  await refresh();
  // first run: the checkout we were started from is the sample workspace
  if (!M.projects.length && !flags.packaged && flags.cwd !== '/' && flags.cwd !== flags.home) { try { await synapse.project.add(flags.cwd); await refresh(); } catch {} }
  const here = M.projects.flatMap((p) => p.worktrees).find((w) => flags.cwd.startsWith(w.path)) || M.projects[0]?.worktrees[0];
  const keep = !flags.demo && !flags.shot;
  const restored = keep ? await restoreSessions(await synapse.sessions.load().catch(() => null)) : 0;
  if (!restored && here) { M.open.add(worktreeOf(here.path)?.project.key); await newSlot(here.path, openWith() === 'new' ? 'shell' : openWith()); } // first launch: something to look at
  persist = keep;
  orchReady = !flags.demo && !flags.shot;
  synapse.orchestrator.folder().then((d) => { M.brainDir = d; }).catch(() => {}); // the GUI keeps what runs there out of the projects
  await syncOrchestrator();
  render();
  if (wantGui) await openWorkspace();
  if (flags.demo && here) {
    // a ready-made tree so the deck and the fan-out can be felt without running an agent
    await fork('why not just <= ?');
    const s = focusedSlot(); focusPath(s, root(s).id);
    await fork('how big is the clock skew in prod?');
    focusPath(s, root(s).id);
    await fork('does refresh really skip validation?');
    await fork('where is the refresh handler?');
    render();
  }
  // signed in? the requests feed and, on a first start, the sign-in screen
  ACC.user = await synapse.account.get().catch(() => null);
  renderMe();
  synapse.requests.list().then((f) => { ACC.feed = f || ACC.feed; renderDot(); }).catch(() => {});
  // a new install gets the tour first, and its last step offers sign-in; everyone else gets sign-in as before
  if ((await synapse.onboarding.get().catch(() => ({}))).show) showOnboarding(true);
  else if (!ACC.user && !flags.shot && !(await synapse.account.skipped().catch(() => true))) showLogin({ startup: true });
  if (flags.shot.startsWith('login')) setTimeout(() => showLogin({ startup: true, mode: flags.shot.split(':')[1] || 'signin' }), 600);
  if (flags.shot === 'account') setTimeout(openAccount, 800);
  if (flags.shot === 'settings') setTimeout(openSettings, 800);
  if (flags.shot.startsWith('settings:')) setTimeout(() => openSettings(flags.shot.split(':')[1]), 800);
  if (flags.shot === 'requests') setTimeout(() => openPop(true), 1200);
  if (flags.shot === 'links') setTimeout(() => $('#syn-dot').dispatchEvent(new MouseEvent('mouseenter')), 1200);
  if (flags.shot === 'fan') setTimeout(openFan, 800);
  if (flags.shot.startsWith('addws')) setTimeout(() => {
    // addws:<mode>[:<value>] opens the dialog, and with a value submits it (used to try the flows headless)
    const [, m = 'clone', ...v] = flags.shot.split(':');
    promptProject(m);
    if (v.length) { const inp = $('#modal-body input'); inp.value = v.join(':'); inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })); }
  }, 800);
  if (flags.shot === 'worktree') setTimeout(() => promptWorktree(M.projects[0]), 800);
  if (flags.shot.endsWith('+light')) { setLook({ theme: 'signal' }); paint(); flags.shot = flags.shot.slice(0, -6); for (const sl of M.slots) for (const x of sl.sessions) x.term.options.theme = termTheme(); }
    const typeIn = async (text) => { for (const ch of text.replace(/\\n/g, '\r').replace(/\\e/g, '\x1b')) { top(focusedSlot())?.term.input(ch); await new Promise((r) => setTimeout(r, 25)); } };
  // SYNAPSE_SHOT_STEPS='[[ms, "text"], ...]' types into the front session at those times (\n is Enter, \e is Esc)
  for (const [at, text] of flags.steps) setTimeout(() => typeIn(text), at);
  if (flags.shot === 'canvas') setTimeout(toggleCanvas, 800);
  if (flags.shot.startsWith('launch:')) setTimeout(() => $('#launch').children[flags.shot.split(':')[1] - 1]?.click(), 800);
  if (flags.shot.startsWith('picker')) setTimeout(() => {
    // picker[:<digit>] opens the agent picker, and with a digit presses it
    pickProfile(here?.path);
    const d = flags.shot.split(':')[1];
    if (d) $('#modal-body').dispatchEvent(new KeyboardEvent('keydown', { key: d }));
  }, 800);
})();
