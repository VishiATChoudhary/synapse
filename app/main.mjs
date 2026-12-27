// Synapse desktop: Electron main process.
// Owns the PTYs, reads Synapse state from ~/.synapse through lib.mjs, watches fork requests
// filed by the prompt hook, and pushes everything to the renderer over IPC.
import { app, BrowserWindow, clipboard, session, webContents as allWebContents, dialog, globalShortcut, ipcMain, Menu, nativeTheme, Notification, safeStorage, screen, shell, systemPreferences } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { execFile, execFileSync, spawn } from 'node:child_process';
import pty from 'node-pty';
import { sweepRemoved, git, listChoices, listWorktrees, createWorktree, defaultBase, freshenBase, openWorktree, deleteWorktree, safeDeleteWorktree, fetchBranches, pullRequests, choicePullRequest, changesAsync, commitAll, pushBranch, pullRequest } from './worktrees.mjs';
import * as saved from '../saved.mjs';
import { findFolders } from '../folders.mjs';
import { createApiKeys, withKeys } from './api-keys.mjs';
import { createAccounts, KINDS as ACCOUNT_KINDS } from './accounts.mjs';
import { linkTargets, openLink, validTarget } from './link-open.mjs';
import { cleanPolicy, planCleanup, parkWorktree, DAY as GC_DAY, FINISHED_IDLE } from './worktree-gc.mjs';
import { mergedInto, readSettings as wtSettings, saveSettings as wtSaveSettings, setupWorktree, baseRef, worktreeState, overlaps as wtOverlaps, lossReport, keepIgnored, catchUp, portOf, freePort } from './worktree-setup.mjs';
import { DATA, FILES, WIN, readJSON, writeJSON, listAgents, projectOf, colorOf, linked, renameProject, renameAgent, recordFork, readAgentMessages, takeInbox, gitLocate } from '../lib.mjs';
import { createEdge, allowTalkRequest, dismissTalkRequest, setMode, removeEdge } from '../ops.mjs';
import { openRequests, talkPerHour, talkModel, clampPerHour } from '../talk.mjs';
import { isConnected, sharedWorkspaces, stopWorkspace } from '../remote.mjs';
import * as browsers from '../browsers.mjs';
import { createUpdater, bundleOf, MANIFEST_URL } from './updater.mjs';
import * as phone from './phone.mjs';
import { collect as collectActivity, lastWeek } from './activity.mjs';
import { createDiscovery } from '../discovery.mjs';
import * as chats from './history.mjs';
import { createAgentBrowser, PARTITION as AGENT_PARTITION } from './agent-browser.mjs';
import { createWeb, SEARCH_ENGINES, PARTITION as WEB_PARTITION } from './web.mjs';
import { syncCookies } from './cookie-sync.mjs';
import * as chromeImport from './chrome-import.mjs';
import { createCards } from './cards.mjs';
import { createOrchestrator } from './orchestrator.mjs';
import { syncSkills } from './skills-sync.mjs';
import { createMedia } from './media.mjs';
import * as vault from './vault.mjs';
import * as connectors from '../connectors.mjs';
import { createLogins } from './logins.mjs';
import { createSiteIcons } from './site-icons.mjs';
import { spawnAcp, ACP_KINDS } from './acp.mjs';
import headless from '@xterm/headless';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
// a link opened in another app, with Synapse as your default browser: Synapse Browser opens it (web.mjs waits for ready)
// (registered here, before launch finishes; it only fires once the module has run, so web exists by then)
app.on('open-url', (e, url) => { if (!/^https?:\/\//i.test(url)) return; e.preventDefault(); web.open(url); });
if (process.env.SYNAPSE_USER_DATA) app.setPath('userData', path.resolve(process.env.SYNAPSE_USER_DATA));
// Windows: shell tabs are PowerShell, agents run through cmd.exe so npm's .cmd shims resolve
const SHELL = WIN ? 'powershell.exe' : process.env.SHELL || '/bin/zsh';
const DEMO = process.argv.includes('--demo');
const discovery = createDiscovery({ projects: true, namer: !process.env.SYNAPSE_CLAUDE_HOME || !!process.env.SYNAPSE_NAMER_CLAUDE }); // the app names sessions (shortname.mjs), the server only reads the names
discovery.refresh().catch(() => {}); // not awaited: the window comes first; handle('state') waits for a scan itself
// A new install has no app.json yet: only this app creates it, so its absence at launch means a first run.
const FIRST_RUN = !fs.existsSync(FILES.app);
// What the app showed once (the intro, the onboarding), in a file nothing else writes. In app.json a settings
// write that read the file just before the intro marked itself could drop the mark, and the intro played again.
const SEEN = path.join(DATA, 'seen.json');
const seen = () => readJSON(SEEN, {});
const markSeen = (key) => writeJSON(SEEN, { ...seen(), [key]: Date.now() });

// Launch profiles, mirroring Superset's defaults. Editable in ~/.synapse/app.json.
const DEFAULT_PROFILES = {
  shell: { command: '', label: 'shell' },
  claude: { command: 'claude', label: 'Claude Code' },
  codex: { command: 'codex', label: 'Codex' },
  antigravity: { command: 'agy', label: 'Antigravity' },
  opencode: { command: 'opencode', label: 'OpenCode' },
  'cursor-agent': { command: 'cursor-agent', label: 'Cursor Agent' },
  copilot: { command: 'copilot', label: 'Copilot CLI' },
  amp: { command: 'amp', label: 'Amp' },
};

function config() {
  const c = readJSON(FILES.app, {});
  let dirty = false;
  if (!c.profiles) { c.profiles = DEFAULT_PROFILES; dirty = true; }
  // agents added after a profile list was saved: offered once, editable like the rest
  for (const k of ['antigravity']) if (c.profiles && !c.profiles[k]) { c.profiles[k] = DEFAULT_PROFILES[k]; dirty = true; }
  // Gemini CLI is decommissioned (Antigravity replaced it): its profile goes, whatever its command
  if (c.profiles?.gemini) { delete c.profiles.gemini; dirty = true; }
  if (c.orchestrator?.kind === 'gemini') { c.orchestrator.kind = 'antigravity'; dirty = true; }
  if (!c.workspaces) { c.workspaces = []; dirty = true; }
  if (c.autoSymlink === undefined) { c.autoSymlink = true; dirty = true; }
  if (c.autoSendFork === undefined) { c.autoSendFork = false; dirty = true; }
  if (c.wakeAgents === undefined) { c.wakeAgents = true; dirty = true; }
  if (dirty) writeJSON(FILES.app, c);
  return c;
}

// ---------------------------------------------------------------- open at login
// A friend's questions are only answered while the app runs, so offer to open it at login. Never turned on by
// itself. SYNAPSE_FAKE_LOGIN_ITEMS=<file> keeps the setting in a file so tests never touch this Mac's login items.
const FAKE_LOGIN = process.env.SYNAPSE_DEMO ? process.env.SYNAPSE_FAKE_LOGIN_ITEMS || '' : '';
function loginOpen() {
  if (FAKE_LOGIN) return !!readJSON(FAKE_LOGIN, {}).openAtLogin;
  return !!app.getLoginItemSettings(WIN ? { args: ['--hidden'] } : undefined).openAtLogin;
}
// macOS 13+ (Darwin 22+) registers login items through SMAppService, where Electron ignores openAsHidden and
// wasOpenedAsHidden is always false: the app opens its window at login. Older macOS still honours both.
const modernLogin = process.platform === 'darwin' && parseInt(os.release(), 10) >= 22;
const loginPayload = (on) => (modernLogin ? { openAtLogin: on, type: 'mainAppService' } : WIN ? { openAtLogin: on, args: ['--hidden'] } : { openAtLogin: on, openAsHidden: true });
function setLoginOpen(on) {
  on = !!on;
  if (FAKE_LOGIN) { const f = readJSON(FAKE_LOGIN, {}); (f.calls ||= []).push(loginPayload(on)); f.openAtLogin = on; writeJSON(FAKE_LOGIN, f); }
  else app.setLoginItemSettings(loginPayload(on));
  return loginOpen();
}
// Only older macOS can start hidden (or an explicit --hidden); on 13+ this is false and the window shows.
const startedHidden = () => (FAKE_LOGIN ? !!readJSON(FAKE_LOGIN, {}).startHidden : !!(app.getLoginItemSettings().wasOpenedAsHidden || process.argv.includes('--hidden')));

// The first time a link goes to talk (a talk edge we had not seen), suggest it once. Edges present at launch are
// the baseline, and the remembered flag is only set once the window is visible to show it.
let talkEdgesSeen = null;
function suggestLogin(edges) {
  const talk = edges.filter((e) => e.mode === 'talk').map((e) => e.id);
  if (!talkEdgesSeen) { talkEdgesSeen = new Set(talk); return; }
  const fresh = talk.filter((id) => !talkEdgesSeen.has(id));
  if (!fresh.length || !win || !win.isVisible()) return;
  for (const id of fresh) talkEdgesSeen.add(id);
  const c = config();
  if (c.loginSuggested || loginOpen()) return;
  c.loginSuggested = true; writeJSON(FILES.app, c);
  win.webContents.send('login:suggest');
}

// ---------------------------------------------------------------- git

// A workspace is a checkout you added (a repo or one of its worktrees). The sidebar groups them by repo.
function projects() { return discovery.projects; }

// Repos Synapse makes for you (cloned or created from a name) live here, and workspaces added from
// elsewhere get a symlink here, so the library tab of "+ workspace" can bring any of them back.
const WS_HOME = path.join(DATA, 'workspaces');
const SESSIONS = path.join(DATA, 'sessions.json');

function addWorkspace(p) {
  let dir = path.resolve(p.replace(/^~/, os.homedir()));
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`${p} is not a folder`);
  try { dir = git(dir, ['rev-parse', '--show-toplevel']); } catch {} // a plain folder is fine too, it just cannot have worktrees
  const c = config();
  if (!c.workspaces.includes(dir)) { c.workspaces.push(dir); writeJSON(FILES.app, c); }
  try { linkIntoLibrary(dir); } catch {}
  return dir;
}

// Symlink a workspace into WS_HOME: a repo under its name, a worktree as <repo>@<folder>, with -2, -3
// when the name points elsewhere. One link per target: an older link to the same place is renamed.
// Returns the link, or null when nothing was made. Off with "autoSymlink": false (settings, ⌘,).
function linkIntoLibrary(dir) {
  if (!config().autoSymlink || (dir + '/').startsWith(WS_HOME + '/') || dir === os.homedir()) return null;
  fs.mkdirSync(WS_HOME, { recursive: true });
  const base = libraryName(dir);
  const links = libraryLinks();
  for (let i = 1; i < 100; i++) {
    const link = path.join(WS_HOME, i === 1 ? base : `${base}-${i}`);
    if (links.get(link) === dir) return link; // already there
    if (links.has(link) || fs.existsSync(link)) continue; // a link to somewhere else, or a real folder
    const old = [...links].find(([, target]) => target === dir)?.[0];
    if (old) fs.renameSync(old, link); else fs.symlinkSync(dir, link);
    return link;
  }
  return null;
}
// every symlink in WS_HOME and where it points
function libraryLinks() {
  const out = new Map();
  let names = [];
  try { names = fs.readdirSync(WS_HOME); } catch {}
  for (const n of names) {
    const p = path.join(WS_HOME, n);
    try { if (fs.lstatSync(p).isSymbolicLink()) out.set(p, path.resolve(WS_HOME, fs.readlinkSync(p))); } catch {}
  }
  return out;
}
function libraryName(dir) {
  try {
    const repo = git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']).replace(/\/\.git\/?$/, '');
    if (repo !== dir) return `${path.basename(repo)}@${path.basename(dir)}`;
  } catch {}
  return path.basename(dir);
}

// Where workspaces already live on this machine: Superset's repos and worktrees, Synapse's own
// worktrees, the workspaces in app.json, the folders agents run in, and the repos those belong to.
const SUPERSET_HOME = process.env.SUPERSET_HOME || path.join(os.homedir(), '.superset');
function knownWorkspaces() {
  const seen = new Set();
  const sub = (dir, depth) => {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const n of names) {
      if (n.startsWith('.')) continue;
      const p = path.join(dir, n);
      try { if (!fs.statSync(p).isDirectory()) continue; } catch { continue; }
      if (depth) sub(p, depth - 1); else seen.add(p);
    }
  };
  sub(path.join(SUPERSET_HOME, 'projects'), 0);
  sub(path.join(SUPERSET_HOME, 'worktrees'), 1);
  sub(path.join(DATA, 'worktrees'), 1);
  for (const ws of config().workspaces) seen.add(ws);
  try { for (const a of listAgents()) if (a.cwd) seen.add(a.cwd); } catch {}
  const out = new Set();
  for (const p of seen) {
    try { if (!fs.statSync(p).isDirectory()) continue; } catch { continue; }
    // from the files git keeps, not two git processes per folder (166 folders took 3s of a blocked main thread)
    const g = gitLocate(p), top = g?.top || p;
    out.add(top);
    const repo = g && path.basename(g.common) === '.git' ? path.dirname(g.common) : null;
    if (repo && repo !== top && fs.existsSync(repo)) out.add(repo);
  }
  out.delete(os.homedir());
  return [...out];
}

// Link everything known into the library. Runs a second after start, when the library tab opens
// (at most once a minute) and when the setting is switched on.
let lastScan = 0;
function scanLibrary(force) {
  if (!config().autoSymlink || (!force && Date.now() - lastScan < 60_000)) return;
  lastScan = Date.now();
  for (const ws of knownWorkspaces()) try { linkIntoLibrary(ws); } catch {}
}
setTimeout(() => scanLibrary(true), 30_000); // well after start: it walks every known folder
// What the library tab lists: every folder in WS_HOME, links resolved, dangling ones skipped.
function library() {
  scanLibrary();
  let names = [];
  try { names = fs.readdirSync(WS_HOME); } catch { return []; }
  const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
  const c = config();
  const added = new Set(c.workspaces.map(real));
  const worktreeNames = Object.fromEntries(Object.entries(c.worktreeNames || {}).map(([p, name]) => [real(p), name]));
  const projectNames = readJSON(FILES.projects, {});
  const out = [];
  for (const name of names.sort((a, b) => a.localeCompare(b))) {
    if (name.startsWith('.')) continue;
    const entry = path.join(WS_HOME, name);
    let target;
    try { target = fs.realpathSync(entry); if (!fs.statSync(target).isDirectory()) continue; } catch { continue; }
    let label = worktreeNames[target] || name;
    if (!worktreeNames[target] && Object.keys(projectNames).length) {
      const p = projectOf(target);
      if (projectNames[p.key]) label = p.key === target || p.key.startsWith('project:') ? p.label : `${p.label}@${path.basename(target)}`;
    }
    out.push({ name, label, path: target, link: target !== real(entry) || fs.lstatSync(entry).isSymbolicLink(), added: added.has(target) });
  }
  return out;
}

const safeName = (n) => {
  const s = String(n || '').trim().replace(/[^\w.-]+/g, '-').replace(/^[-.]+|-+$/g, '');
  if (!s) throw new Error('give it a name');
  return s;
};

// A brand new repo from just a name: ~/.synapse/workspaces/<name>, with one empty commit so worktrees work.
function createWorkspace(name) {
  const dir = path.join(WS_HOME, safeName(name));
  if (fs.existsSync(dir)) throw new Error(`${dir.replace(os.homedir(), '~')} already exists`);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q']);
  const commit = ['commit', '-q', '--allow-empty', '-m', 'Initial commit'];
  try { git(dir, commit); } catch { git(dir, ['-c', 'user.name=Synapse', '-c', 'user.email=synapse@localhost', ...commit]); } // no git identity set
  return addWorkspace(dir);
}

// git clone can take a while, so it runs async and streams its progress lines to the renderer.
function cloneWorkspace(url, name) {
  url = String(url || '').trim();
  if (!url) throw new Error('paste a repo url');
  const dir = path.join(WS_HOME, safeName(name || url.replace(/\/+$/, '').split(/[/:]/).pop().replace(/\.git$/, '')));
  if (fs.existsSync(dir)) throw new Error(`${dir.replace(os.homedir(), '~')} already exists`);
  fs.mkdirSync(WS_HOME, { recursive: true });
  return new Promise((resolve, reject) => {
    const p = spawn('git', ['clone', '--progress', url, dir], { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    let err = '';
    p.stderr.on('data', (d) => {
      err += d;
      const line = String(d).split(/[\r\n]+/).filter(Boolean).pop();
      if (line) win?.webContents.send('clone:progress', line.trim());
    });
    p.on('error', reject);
    p.on('close', (code) => {
      if (code === 0) return resolve(addWorkspace(dir));
      fs.rmSync(dir, { recursive: true, force: true });
      reject(new Error(err.trim().split('\n').filter((l) => /fatal|error/i.test(l)).pop() || `git clone exited ${code}`));
    });
  });
}

async function pickFolder() {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], buttonLabel: 'Add workspace' });
  return r.canceled ? null : addWorkspace(r.filePaths[0]);
}

async function addWorktree(repo, name, base) {
  if (base) await freshenBase(repo, base);
  return addWorkspace(createWorktree(repo, name, base, path.join(DATA, 'worktrees')));
}

// safe deletion (the default, settings can turn it off): uncommitted work is committed to the branch first, ignored
// files that cannot be made again (.env.local, a key) are kept in ~/.synapse/removed, and a worktree an agent works
// in is never pulled out from under it
async function removeWorktree(repo, dir, force = false, { checked = false } = {}) {
  const why = !checked && gcBlocked(dir);
  if (why) throw new Error(`Not removed: ${why}. Stop it or let it finish first.`);
  let kept = null;
  try {
    const loss = await lossReport(repo, dir);
    if (loss.ignored.length) kept = keepIgnored(dir, loss.ignored, path.join(DATA, 'removed', `${path.basename(dir)}-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}`));
  } catch {}
  freePort(WT_PORTS, dir);
  const saved = config().safeWorktreeDelete !== false ? safeDeleteWorktree(repo, dir) : (deleteWorktree(repo, dir, force), null);
  const c = config();
  c.workspaces = c.workspaces.filter((w) => w !== dir);
  if (c.worktreeNames) delete c.worktreeNames[dir];
  writeJSON(FILES.app, c);
  for (const [link, target] of libraryLinks()) if (target === dir) { try { fs.unlinkSync(link); } catch {} }
  for (const t of ptys.values()) if (t.cwd === dir || t.cwd.startsWith(dir + path.sep)) { try { t.p.kill(); } catch {} }
  return saved || kept ? { ...(saved || {}), kept } : saved;
}

// ---------------------------------------------------------------- worktrees that work (worktree-setup.mjs)
const WT_PORTS = path.join(DATA, 'worktree-ports.json');
// which worktrees of every project are merged into their base (the sidebar marks their sessions): checked at most
// once a minute, the base fetched at most every five minutes so a merge on GitHub shows up
const mergedCache = { at: 0, data: {}, running: null, fetched: new Map() };
// work there again (a new commit, or changes not committed yet) ends "merged" at once, without waiting for the next
// full check
const stillMerged = (dir, m) => { try { return git(dir, ['rev-parse', 'HEAD']) === m.head && !git(dir, ['status', '--porcelain', '--untracked-files=normal']); } catch { return false; } };
const MERGED_TTL = () => (!app.isPackaged && Number(process.env.SYNAPSE_TEST_MERGED_TTL)) || 60000; // tests: an old check
async function mergedWorktrees(force = false) {
  // what is known answers at once; a check that is due runs behind it (it fetches and looks at every worktree of every
  // project, which can take a while): the menus and the sidebar never wait on it
  if (!force && mergedCache.at) {
    for (const [dir, m] of Object.entries(mergedCache.data)) if (!stillMerged(dir, m)) delete mergedCache.data[dir];
    if (Date.now() - mergedCache.at >= MERGED_TTL() && !mergedCache.running) fullMergedCheck().catch(() => {});
    return mergedCache.data;
  }
  return fullMergedCheck(force);
}
async function fullMergedCheck(force = false) {
  if (force && mergedCache.running) await mergedCache.running.catch(() => {}); // a check already under way may predate the change
  return mergedCache.running ||= (async () => {
    const c = config(), out = {}, repos = new Set();
    for (const dir of c.workspaces) { try { const home = listWorktrees(dir)[0]; if (home && !home.bare) repos.add(home.path); } catch {} await new Promise((r) => setImmediate(r)); }
    for (const repo of repos) {
      await new Promise((r) => setImmediate(r)); // let clicks and messages through between projects
      try {
        const base = await baseRef(repo);
        if (base.includes('/') && Date.now() - (mergedCache.fetched.get(repo) || 0) > 300000) { mergedCache.fetched.set(repo, Date.now()); await freshenBase(repo, base); }
        for (const w of listWorktrees(repo)) {
          if (w.home || w.bare || w.missing || !w.branch) continue;
          const merged = await mergedInto(repo, w.branch, base).catch(() => false);
          if (!merged) continue;
          const head = git(repo, ['rev-parse', `refs/heads/${w.branch}`]);
          const m = { branch: w.branch, base, head, merged: true, kept: c.worktreeKeep?.[w.path] === head };
          if (stillMerged(w.path, m)) out[w.path] = m;
        }
      } catch {}
    }
    if (process.env.SYNAPSE_TEST_SLOW_MERGED && !app.isPackaged) await new Promise((r) => setTimeout(r, Number(process.env.SYNAPSE_TEST_SLOW_MERGED))); // tests: a slow check
    mergedCache.data = out; mergedCache.at = Date.now();
    return out;
  })().finally(() => { mergedCache.running = null; });
}
// the agents in a worktree: who, and whether one is working
function agentsIn(dir) {
  return discovery.agents.filter((a) => !a.exited && (within(dir, a.cwd) || a.worktreePath === dir))
    .map((a) => ({ id: a.id, name: a.name, kind: a.kind, status: a.status, working: ['busy', 'waiting', 'needs_input'].includes(a.status) }));
}
async function worktreeBoard(repo) {
  try { git(repo, ['worktree', 'prune']); } catch {} // folders deleted by hand stop blocking their branch
  const base = await baseRef(repo);
  const c = config(), settings = wtSettings(repo);
  const list = listWorktrees(repo).filter((w) => !w.bare);
  const items = await Promise.all(list.map(async (w) => ({ ...(await worktreeState(repo, w, base)), label: c.worktreeNames?.[w.path] || (w.home ? path.basename(repo) : path.basename(w.path)), agents: agentsIn(w.path), kept: !!c.worktreeKeep?.[w.path] && c.worktreeKeep[w.path] === (w.branch ? (() => { try { return git(repo, ['rev-parse', `refs/heads/${w.branch}`]); } catch { return ''; } })() : ''), port: portOf(WT_PORTS, w.path), open: c.workspaces.includes(w.path) })));
  const over = await wtOverlaps(items, base);
  // merged (its commits are in base, pushed or not), nothing uncommitted, no agent, no commit for a day: safe to go
  const tidy = settings.tidyMerged ? items.filter((w) => !w.home && (w.merged || w.fresh) && !w.kept && !w.changed && !w.agents.length && (!w.lastCommit || Date.now() - w.lastCommit > GC_DAY)).map((w) => w.path) : [];
  return { repo, base, items, overlaps: over, tidy, settings, gc: { ...cleanPolicy(c.worktreeGc), last: gcState().last || null } };
}

// ---------------------------------------------------------------- worktree cleanup
// Unused worktrees are parked on their own (worktree-gc.mjs; settings: Cleanup): closed, saved, pushed, removed.
// When it is due: a couple of minutes after launch, then every `every` (0: only at launch). Typing in a terminal
// counts as use; it is kept here, with the last run, in ~/.synapse/worktree-gc.json.
const GC_FILE = path.join(DATA, 'worktree-gc.json');
const gcTouched = new Map(); // folder -> when you last typed in a terminal there
const gcState = () => { const s = readJSON(GC_FILE, {}); return { used: s.used || {}, last: s.last || null }; };
function gcFlush() {
  if (!gcTouched.size) return;
  const s = gcState();
  for (const [dir, at] of gcTouched) s.used[dir] = Math.max(s.used[dir] || 0, at);
  for (const [dir, at] of Object.entries(s.used)) if (Date.now() - at > 400 * GC_DAY || !fs.existsSync(dir)) delete s.used[dir];
  gcTouched.clear(); writeJSON(GC_FILE, s);
}
const within = (dir, p) => !!p && (p === dir || p.startsWith(dir + path.sep));
// a worktree is left alone while an agent there works or waits on you, or one runs there in a terminal of your own
function gcBlocked(dir) {
  const ours = new Set([...ptys.values()].map((t) => t.pid));
  for (const a of discovery.agents) {
    if (!within(dir, a.cwd) && a.worktreePath !== dir) continue;
    if (['busy', 'waiting', 'needs_input'].includes(a.status)) return 'an agent is working there';
    if (!a.exited && !a.remote && hostOf(a) && !ours.has(hostOf(a))) return 'an agent runs there in your own terminal';
  }
  return null;
}
function gcPlan() {
  const c = config(), policy = cleanPolicy(c.worktreeGc);
  gcFlush();
  const items = planCleanup({ workspaces: c.workspaces, policy, used: gcState().used, agents: discovery.agents, blocked: gcBlocked });
  return { policy, items: items.map((i) => ({ ...i, label: c.worktreeNames?.[i.dir] || path.basename(i.dir) })) };
}
let gcRunning = null, gcTimer = null;
function runGc() {
  return gcRunning ||= (async () => {
    const { policy, items } = gcPlan();
    // finished ones (merged, or never used), clean and left alone for a day, go too, whatever the unused-for setting
    if (policy.finished) {
      for (const i of items) {
        if (i.due || i.reason || !i.branch || Date.now() - i.lastUsed < FINISHED_IDLE) continue;
        try {
          if (git(i.dir, ['status', '--porcelain'])) continue;
          const base = await baseRef(i.repo);
          const st = await worktreeState(i.repo, { path: i.dir, branch: i.branch }, base);
          if (st.merged || st.fresh) { i.due = true; i.finished = st.merged ? 'merged' : 'never used'; }
        } catch {}
      }
    }
    const results = [];
    for (const w of items.filter((i) => i.due && !i.reason)) {
      try {
        // close its sessions first, so nothing writes while it is saved
        for (const t of ptys.values()) if (within(w.dir, t.cwd)) { try { t.p.kill(); } catch {} }
        const r = await parkWorktree(w.dir, w.finished ? 'remove' : policy.action); // a finished one has nothing to push
        await removeWorktree(w.repo, w.dir, false, { checked: true }); // the plan already left busy ones alone
        results.push({ dir: w.dir, label: w.label, branch: r.branch, pushed: r.pushed, saved: r.saved?.files || 0, finished: w.finished || null });
      } catch (e) { results.push({ dir: w.dir, label: w.label, branch: w.branch, error: e.message }); }
    }
    const s = gcState(); s.last = { at: Date.now(), results }; writeJSON(GC_FILE, s);
    if (results.length) {
      win?.webContents.send('gc:done', s.last);
      const ok = results.filter((r) => !r.error);
      if (ok.length && win && !win.isFocused() && Notification.isSupported() && !process.env.SYNAPSE_SHOT) {
        new Notification({ title: `Synapse cleaned up ${ok.length} unused worktree${ok.length === 1 ? '' : 's'}`, body: ok.map((r) => r.pushed ? `${r.label}: pushed to ${r.pushed.remote}/${r.pushed.branch}` : `${r.label}: removed, branch ${r.branch || 'kept'} stays`).join('\n'), silent: true }).show();
      }
    }
    return s.last;
  })().finally(() => { gcRunning = null; scheduleGc(); });
}
function scheduleGc(launch = false) {
  clearTimeout(gcTimer); gcTimer = null;
  const policy = cleanPolicy(config().worktreeGc);
  if (!policy.after && !policy.finished) return;
  const last = gcState().last?.at || 0;
  let wait;
  if (launch) wait = Math.max(2 * 60_000, policy.every ? last + policy.every - Date.now() : 0); // never in the way of startup
  else if (policy.every) wait = Math.max(60_000, last + policy.every - Date.now());
  else return; // at launch only
  gcTimer = setTimeout(() => runGc().catch(() => {}), Math.min(wait, 2 ** 31 - 1));
  gcTimer.unref?.();
}
app.whenReady().then(() => scheduleGc(true));
// one set of skills for Claude, Codex and Antigravity (skills-sync.mjs): at launch, then every few minutes, so a
// skill installed for one agent reaches the others. Settings: "shareSkills": false turns it off
function shareSkills() {
  if (config().shareSkills === false) return;
  const home = process.env.SYNAPSE_USER_HOME || os.homedir();
  const installed = (k) => fs.existsSync(path.join(home, { claude: '.claude', codex: '.codex', antigravity: path.join('.gemini', 'antigravity-cli') }[k]));
  try { syncSkills({ home, dataDir: DATA, installed }); } catch {}
}
app.whenReady().then(() => { setTimeout(shareSkills, 3000); setInterval(shareSkills, 5 * 60_000).unref?.(); });
// the agents' browser and Synapse Browser share sign-ins (cookie-sync.mjs)
app.whenReady().then(() => { try { syncCookies(AGENT_PARTITION, WEB_PARTITION); } catch {} });
// the browsers' page cache only ever grows (it reached gigabytes): past 400 MB it starts over at launch. Cookies and sign-ins stay
app.whenReady().then(() => setTimeout(async () => {
  for (const name of [AGENT_PARTITION, WEB_PARTITION]) try {
    const s = session.fromPartition(name);
    if (await s.getCacheSize() > 400 * 2 ** 20) await s.clearCache();
    await s.clearCodeCaches({});
  } catch {}
}, 20_000));

// ---------------------------------------------------------------- ptys

const ptys = new Map(); // id -> { p, cwd, kind, env }
let nextPty = 1;
let win = null;
let integrationSetup = Promise.resolve();

// Variables that tie a process to the session that launched it. If the app was started from inside an agent
// (Claude Code, Superset, ...), passing these on makes every agent here think it is that session's child:
// Claude then stops saving its transcript and never shows up in Synapse.
const INHERITED = /^(CLAUDECODE|CLAUDE_CODE_.*|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_PLUGIN_DATA|AI_AGENT|CODEX_COMPANION_.*|CODEX_THREAD_ID|CODEX_SESSION_ID|SUPERSET_.*|SYNAPSE_AGENT|SYNAPSE_FORK_.*|SYNAPSE_LIAISON_.*)$/;
// An app started from the Dock has launchd's bare PATH, and the login shell the pty runs never reads
// .zshrc, which is where PATH usually grows (claude's installer adds ~/.local/bin there). Ask an interactive
// login shell once for the PATH a terminal would have had.
// The shell takes up to a second (it blocked the app at start): it runs in the background at launch, the last
// answer is kept in ~/.synapse so the next launch has it at once, and a terminal waits for it only the first time.
const SHELL_PATH_FILE = path.join(DATA, 'shell-path.json');
let shellPath = WIN ? null : readJSON(SHELL_PATH_FILE, {}).path;
const shellPathReady = WIN ? Promise.resolve(null) : new Promise((resolve) => {
  const child = execFile(SHELL, ['-ilc', 'printf "\\0%s\\0" "$PATH"'], { encoding: 'utf8', timeout: 5000, env: { ...process.env, TERM: 'dumb' } }, (err, out) => {
    const found = err ? null : String(out).split('\0')[1] || null;
    if (found) { shellPath = found; writeJSON(SHELL_PATH_FILE, { path: found }); } else if (shellPath === undefined) shellPath = null;
    resolve(shellPath);
  });
  child.stdin?.end(); // an interactive shell would otherwise wait on its input until the timeout
});
function userPath() { return shellPath ?? null; }

// the synapse command in your own terminal: ~/.synapse/bin on PATH, added once to your shell's start file
const CLI_BIN = path.join(DATA, 'bin');
const cliDir = () => (CLI_BIN.startsWith(os.homedir() + path.sep) ? `$HOME${CLI_BIN.slice(os.homedir().length)}` : CLI_BIN);
const rcFile = () => { const sh = path.basename(SHELL || ''); return sh === 'zsh' ? path.join(os.homedir(), '.zshrc') : sh === 'bash' ? path.join(os.homedir(), process.platform === 'darwin' ? '.bash_profile' : '.bashrc') : null; };
function cliStatus() {
  const rc = rcFile();
  let inRc = false; try { const t = fs.readFileSync(rc, 'utf8'); inRc = t.includes(CLI_BIN) || t.includes(cliDir()); } catch {}
  const launcher = path.join(CLI_BIN, WIN ? 'synapse.cmd' : 'synapse');
  return { launcher: fs.existsSync(launcher) ? launcher : null, rc, installed: inRc || String(userPath() || '').split(path.delimiter).includes(CLI_BIN), windows: WIN };
}
function cliInstall() {
  const st = cliStatus();
  if (st.installed) return st;
  if (WIN) throw new Error('On Windows, add %USERPROFILE%\\.synapse\\bin to your Path in System settings.');
  if (!st.rc) throw new Error(`Add ${CLI_BIN} to your PATH in your shell's start file (Synapse knows zsh and bash).`);
  fs.appendFileSync(st.rc, `\n# the synapse command (added by the Synapse app)\nexport PATH="${cliDir()}:$PATH"\n`);
  return { ...cliStatus(), installed: true, added: st.rc };
}
function cleanEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !INHERITED.test(k)));
  const seen = new Set();
  const key = WIN ? Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'Path' : 'PATH';
  env[key] = [...(userPath() || '').split(path.delimiter), ...(env[key] || '').split(path.delimiter)]
    // Superset's PATH wrappers report to Superset; agents started here should run as themselves
    .filter((p) => p && !p.includes('/.superset/bin') && !seen.has(p) && seen.add(p)).join(path.delimiter);
  return env;
}

// the Chrome profile the folder's workspace uses, for Codex's Chrome plugin (browsers.mjs)
function browserEnvFor(cwd) { try { return browsers.browserEnv(cwd); } catch { return {}; } }
// Codex opens on an "Update available" menu when a release is out: Enter there (a first prompt sent by the app)
// runs `npm install -g` instead. Sessions started here skip that check; codex updates as you install it.
const quietCodex = (kind, command) => (kind === 'codex' && command ? command.replace(/^(\S*codex(?:\.cmd)?)(?=\s|$)/, '$1 -c check_for_update_on_startup=false') : command);

const useAcp = (kind, command) => (config().acp === true || process.env.SYNAPSE_ACP === '1') && !WIN && ACP_KINDS.includes(kind)
  && path.basename(String(command || '').trim().split(/\s+/)[0] || '') === kind;
async function spawnPty({ cwd, kind, command, cols = 120, rows = 36, extraEnv = {}, account }) {
  await integrationSetup;
  if (shellPath === undefined) await shellPathReady; // first launch ever: the PATH a terminal would have
  command = quietCodex(kind, command);
  // Settings > Accounts: the account picked (undefined: the agent's default, which may take turns); an account
  // replaces Settings > API keys for that session, '' is the agent's own sign-in on this Mac
  const acct = command && Object.hasOwn(ACCOUNT_KINDS, kind) ? accounts.envFor(kind, account === undefined ? accounts.pick(kind) : String(account)) : null;
  const keyed = acct ? (acct.from.length ? withKeys(kind, command, acct) : { command, env: acct.env }) : withKeys(kind, command, apiKeys.envFor(kind)); // Settings > API keys
  command = keyed.command;
  const id = String(nextPty++);
  const env = {
    ...cleanEnv(), TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'synapse', LANG: process.env.LANG || 'en_US.UTF-8',
    SYNAPSE_APP: '1', SYNAPSE_SESSION: id, ...browserEnvFor(cwd), ...keyed.env, ...extraEnv,
  };
  // the synapse CLI (~/.synapse/bin, written by install.mjs) works in every terminal and agent the app starts
  { const k = WIN ? Object.keys(env).find((x) => x.toUpperCase() === 'PATH') || 'Path' : 'PATH'; if (!String(env[k] || '').split(path.delimiter).includes(CLI_BIN)) env[k] = [CLI_BIN, env[k]].filter(Boolean).join(path.delimiter); }
  // exec so the pty's pid is the agent's own pid, which is how Synapse identifies it. Windows has no exec:
  // the agent is a child of cmd.exe there, matched back to this terminal through ptys.json (lib.mjs hostPid)
  // Settings > Agents > ACP (beta): Claude and OpenCode run over the Agent Client Protocol instead of a TUI (app/acp.mjs)
  const p = useAcp(kind, command) ? spawnAcp({ kind, cwd, command, env, cols, dataDir: DATA })
    : WIN
    ? (command ? pty.spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', command], { name: 'xterm-256color', cols, rows, cwd, env, useConpty: true })
      : pty.spawn(SHELL, ['-NoLogo'], { name: 'xterm-256color', cols, rows, cwd, env, useConpty: true }))
    : pty.spawn(SHELL, command ? ['-lc', `exec ${command}`] : ['-l'], { name: 'xterm-256color', cols, rows, cwd, env });
  const t = { p, cwd, kind, pid: p.pid, at: Date.now() };
  // a shell keeps a copy of its screen here too, so the phone can show it (agents show their chat instead)
  if (kind === 'shell' && !command) {
    t.screen = new headless.Terminal({ cols, rows, scrollback: 1000, allowProposedApi: true });
    t.screen.onTitleChange((title) => { t.title = title; });
  }
  t.account = acct?.account || '';
  ptys.set(id, t);
  savePtys();
  p.onData((data) => { t.at = Date.now(); t.screen?.write(data); win?.webContents.send('pty:data', { id, data }); });
  p.onExit(({ exitCode }) => { ptys.delete(id); t.screen?.dispose(); savePtys(); if (!quitting) win?.webContents.send('pty:exit', { id, code: exitCode }); });
  return { id, pid: p.pid, account: t.account };
}

// Windows only: which folder each terminal runs in, by pid, for agent discovery there (no lsof to ask)
function savePtys() {
  if (WIN) try { writeJSON(FILES.ptys, Object.fromEntries([...ptys.values()].map((t) => [t.pid, t.cwd]))); } catch {}
}
// the pid of the terminal an agent runs in (on Windows a cmd.exe above the agent, elsewhere the agent itself)
const hostOf = (a) => a.hostPid ?? a.pid;

// Which Synapse agent runs in which pty, by pid.
function agentsByPty() {
  const agents = discovery.agents;
  const out = {};
  for (const [id, t] of ptys) {
    const a = agents.find((x) => hostOf(x) === t.pid);
    if (a) out[id] = { synapseId: a.id, name: a.name, given: !!a.autoName, kind: a.kind, status: a.status, transcript: a.transcript };
  }
  return out;
}

function state() {
  const byPty = agentsByPty();
  const edges = readJSON(FILES.edges, []);
  const messages = readJSON(FILES.messages, []);
  const unread = {};
  for (const m of messages) if (!m.delivered) unread[m.to] = (unread[m.to] || 0) + 1;
  return { projects: projects(), agents: byPty, edges, unread, talks: openTalks(), talkRequests: openTalkRequests(edges), profiles: config().profiles, autoSendFork: !!config().autoSendFork, safeWorktreeDelete: config().safeWorktreeDelete !== false, openWith: config().openWith || 'new', wakeAgents: config().wakeAgents !== false, orchestrator: orchestratorOut(config()), accounts: accounts.list(), demo: DEMO };
}

// ---------------------------------------------------------------- agent talk

// Open conversations, both sides, for the sidebar and the circle: who, which agents and what is happening.
// The texts stay out (the canvas thread and settings fetch them from the canvas server).
function openTalks() {
  const s = readJSON(FILES.talks, {});
  const running = new Set((s.running || []).map((r) => r.conv)), queued = new Set((s.queue || []).map((j) => j.conv));
  return (Array.isArray(s.conversations) ? s.conversations : []).filter((c) => c?.status === 'open' && typeof c.id === 'string').map((c) => ({
    id: c.id, role: c.role, peerName: String(c.peerName || ''), peerHandle: String(c.peerHandle || ''),
    asker: c.asker, askerName: String(c.askerName || ''), target: c.target, targetName: String(c.targetName || ''),
    asked: Array.isArray(c.turns) ? c.turns.length : 0, firstQ: String(c.turns?.[0]?.q || ''), lastAt: c.lastAt || 0,
    live: running.has(c.id) ? 'answering' : queued.has(c.id) ? 'queued' : 'open',
  }));
}

// A friend's agent wants to ask one of mine that is shared read only: Allow / Not now in the circle.
function openTalkRequests(edges) {
  let list = [];
  try { list = openRequests(readJSON(FILES.talks, {}), edges); } catch {}
  return list.filter((r) => typeof r?.id === 'string').map((r) => ({
    id: r.id, peerName: String(r.peerName || ''), peerHandle: String(r.peerHandle || ''), target: r.target,
    targetName: String(r.targetName || ''), askerName: String(r.askerName || ''), at: r.at || 0,
  }));
}
// One notification per request, ever (remembered in app.json), so a restart does not announce it again.
function notifyTalkRequests(list) {
  if (!list.length) return;
  const c = config(), seen = new Set(c.talkRequestsNotified || []);
  const fresh = list.filter((r) => !seen.has(r.id));
  if (!fresh.length) return;
  for (const r of fresh) seen.add(r.id);
  c.talkRequestsNotified = [...seen].slice(-500);
  writeJSON(FILES.app, c);
  if (!Notification.isSupported() || process.env.SYNAPSE_SHOT) return;
  for (const r of fresh) {
    const who = r.peerHandle ? `@${r.peerHandle}` : r.peerName || 'A friend';
    const n = new Notification({ title: 'Synapse', body: `${who}'s agent wants to ask your ${r.targetName || 'agent'} questions. Allow it?` });
    n.on('click', () => { if (!win) return; win.show(); win.focus(); win.webContents.send('requests:open'); });
    n.show();
  }
}

// A notification when a friend's agent asks one of mine its first question. Conversations open at start stay
// quiet, like the requests feed; each one is announced once.
let talksSeen = null;
function notifyTalks(list) {
  const asked = list.filter((c) => c.role === 'owner' && c.asked > 0);
  if (talksSeen && Notification.isSupported() && !process.env.SYNAPSE_SHOT) {
    for (const c of asked) {
      if (talksSeen.has(c.id)) continue;
      const who = c.peerHandle ? `@${c.peerHandle}` : c.peerName || 'A friend';
      const q = c.firstQ.replace(/\s+/g, ' ').trim();
      const n = new Notification({ title: 'Synapse', body: `${who}'s agent asks your ${c.targetName || 'agent'}: ${q.length > 120 ? q.slice(0, 119) + '…' : q}` });
      n.on('click', () => { if (!win) return; win.show(); win.focus(); win.webContents.send('talk:open', c.id); });
      n.show();
    }
  }
  talksSeen ||= new Set();
  for (const c of asked) talksSeen.add(c.id);
}

// Past and open conversations for settings, from the canvas server (it filters to the last 30 days). A request
// from this process sends no Origin, which the server's own-page guard lets through.
async function talkHistory(route = 'api/talks') {
  const base = await ensureCanvas();
  return new Promise((resolve, reject) => {
    const req = http.get(`${base}${route}`, { timeout: 5000 }, (r) => {
      let body = '';
      r.setEncoding('utf8');
      r.on('data', (d) => { body += d; });
      r.on('end', () => { try { const v = JSON.parse(body); if (r.statusCode !== 200) throw new Error(v.error || `canvas said ${r.statusCode}`); resolve(v); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('the canvas server did not answer')); });
  });
}

// ---------------------------------------------------------------- forks

// Fork requests come from hook.mjs (`/sfork` typed in a session). Hand them to the renderer,
// which owns the slot model and asks us to spawn the child into the parent's slot.
function pumpForks() {
  const reqs = readJSON(FILES.forks, []);
  const byPty = agentsByPty();
  let changed = false;
  for (const r of reqs) {
    if (r.status !== 'pending') continue;
    if (Date.now() - r.requestedAt > 600_000) { r.status = 'stale'; changed = true; continue; }
    const ptyId = Object.keys(byPty).find((id) => byPty[id].synapseId === r.parent);
    if (!ptyId) continue;
    r.status = 'claimed';
    changed = true;
    win?.webContents.send('fork:request', { requestId: r.id, parentPty: ptyId, question: r.question });
  }
  if (changed) writeJSON(FILES.forks, reqs);
}

// The per-kind fork adapters: how to start a child that inherits the parent's conversation.
// Without a question the child starts idle and the question is typed into its prompt for the human to send.
function forkCommand(kind, agent, question, profiles) {
  const q = question ? (WIN ? '"' + question.replace(/"/g, '""') + '"' : "'" + question.replace(/'/g, "'\\''") + "'") : '';
  const flags = (profiles[kind]?.command || kind).split(' ').slice(1).join(' ');
  switch (kind) {
    // a session with no turns yet has no transcript, so there is nothing to inherit: start fresh with the question
    case 'claude': return agent.transcript && fs.existsSync(agent.transcript)
      ? `claude ${flags} --resume ${agent.synapseId} --fork-session ${q}` : `claude ${flags} ${q}`;
    case 'codex': {
      const m = /rollout-.*-([0-9a-f-]{36})\.jsonl$/.exec(agent.transcript || '');
      return m ? `codex ${flags} fork ${m[1]} ${q}` : `codex ${flags} ${q}`; // no transcript yet: nothing to inherit
    }
    default: throw new Error(`no fork adapter for ${kind} yet`);
  }
}

// The per-kind resume adapters: how to bring a session back after the app restarts. Without an id to
// resume (an agent that never took a turn, or a kind with no adapter yet) it starts fresh in the same place.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function resumeCommand(kind, resume, profiles) {
  const base = profiles[kind]?.command ?? kind;
  const flags = base.split(' ').slice(1).join(' ');
  switch (kind) {
    case 'claude': return UUID.test(resume?.synapseId || '') && resume.transcript && fs.existsSync(resume.transcript)
      ? `claude ${flags} --resume ${resume.synapseId}` : base;
    case 'codex': {
      const m = /rollout-.*-([0-9a-f-]{36})\.jsonl$/.exec(resume?.transcript || '');
      return m && UUID.test(m[1]) ? `codex ${flags} resume ${m[1]}` : base;
    }
    case 'opencode': {
      const m = /#(ses_[a-zA-Z0-9]+)$/.exec(resume?.transcript || '');
      return m && fs.existsSync(resume.transcript.slice(0, -m[0].length)) ? `${base} --session ${m[1]}` : base;
    }
    case 'antigravity': { // agy keeps each conversation as conversations/<id>.db
      const m = /([0-9a-f-]{36})\.db$/.exec(resume?.transcript || '');
      return m && UUID.test(m[1]) && fs.existsSync(resume.transcript) ? `${base} --conversation ${m[1]}` : base;
    }
    default: return base;
  }
}

// The models a new session can start on, per kind (the New session screen lists them). An empty list means the
// agent picks its own. Claude takes aliases; Codex lists what it cached from its server; OpenCode asks its CLI.
const MODEL_ID = /^[\w.:@/#+-]{1,160}$/;
let opencodeModels = { at: 0, list: null };
function listOpencodeModels() {
  if (opencodeModels.list && Date.now() - opencodeModels.at < 10 * 60_000) return Promise.resolve(opencodeModels.list);
  return new Promise((resolve) => {
    const cmd = (config().profiles?.opencode?.command || 'opencode').split(' ')[0];
    const p = spawn(WIN ? cmd : SHELL, WIN ? ['models'] : ['-lc', `exec ${cmd} models`], { env: cleanEnv(), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, shell: WIN });
    let out = '';
    const stop = setTimeout(() => p.kill(), 20_000);
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', () => {});
    p.on('close', () => {
      clearTimeout(stop);
      const list = out.split('\n').map((l) => l.trim()).filter((l) => /^[\w.-]+\/\S+$/.test(l) && MODEL_ID.test(l));
      if (list.length) opencodeModels = { at: Date.now(), list };
      resolve(list);
    });
  });
}
// Antigravity (Google's agy) lists the models your account has, one "id<tab>name" a line
let agyModels = { at: 0, list: null };
function listAgyModels() {
  if (agyModels.list && Date.now() - agyModels.at < 10 * 60_000) return Promise.resolve(agyModels.list);
  return new Promise((resolve) => {
    const cmd = (config().profiles?.antigravity?.command || 'agy').split(' ')[0];
    const p = spawn(WIN ? cmd : SHELL, WIN ? ['models'] : ['-lc', `exec ${cmd} models`], { env: cleanEnv(), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, shell: WIN });
    let out = '';
    const stop = setTimeout(() => p.kill(), 30_000);
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', () => {});
    p.on('close', () => {
      clearTimeout(stop);
      const list = out.split('\n').map((l) => l.split('\t')).filter(([id, label]) => label && MODEL_ID.test(id.trim())).map(([id, label]) => ({ id: id.trim(), label: label.trim() }));
      if (list.length) agyModels = { at: Date.now(), list };
      resolve(list);
    });
  });
}
const CLAUDE_MODELS = [
  ['opus', 'Opus 5.5', 'Most capable, for hard problems'],
  ['sonnet', 'Sonnet 5.5', 'Fast and strong, for everyday coding'],
  ['haiku', 'Haiku 5.5', 'Fastest, for quick small tasks'],
  ['fable', 'Fable 5.2', ''],
];
const modesOf = (kind) => (MODES[kind] || []).map(([id, label, hint]) => ({ id, label, hint }));
async function modelsFor(kind) {
  const home = os.homedir();
  if (kind === 'claude') {
    // Claude Code's aliases, which always point at the newest of each; the default is settings.json's model
    const efforts = CLAUDE_EFFORTS.map(([id, label]) => ({ id, label }));
    const models = CLAUDE_MODELS.map(([id, label, hint]) => ({ id, label, hint, efforts: id === 'haiku' ? [] : efforts, defaultEffort: 'medium' }));
    const set = readJSON(path.join(home, '.claude', 'settings.json'), {})?.model;
    const current = typeof set === 'string' && set ? models.find((m) => m.id === set)?.label || set : null;
    return { current, models, modes: modesOf('claude') };
  }
  if (kind === 'codex') {
    const cache = readJSON(path.join(home, '.codex', 'models_cache.json'), {});
    const models = (Array.isArray(cache.models) ? cache.models : []).filter((m) => m?.slug && m.visibility !== 'hide' && MODEL_ID.test(m.slug))
      .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99)).map((m) => ({ id: m.slug, label: m.display_name || m.slug, hint: m.description || '', defaultEffort: m.default_reasoning_level || '',
        efforts: (Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : []).filter((e) => /^[a-z]{2,12}$/.test(e?.effort || '')).map((e) => ({ id: e.effort, label: e.effort === 'xhigh' ? 'Extra high' : e.effort[0].toUpperCase() + e.effort.slice(1), hint: e.description || '' })) }));
    let current = null;
    try { current = /^\s*model\s*=\s*"([^"]+)"/m.exec(fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8'))?.[1] || null; } catch {}
    return { current, models, modes: modesOf('codex') };
  }
  if (kind === 'opencode') {
    let current = null;
    for (const f of ['opencode.json', 'opencode.jsonc', 'config.json']) { const c = readJSON(path.join(home, '.config', 'opencode', f), null); if (c?.model) { current = c.model; break; } }
    return { current, models: (await listOpencodeModels()).map((id) => ({ id, label: id })) };
  }
  if (kind === 'antigravity') return { current: null, models: await listAgyModels() };
  return { current: null, models: [] };
}
// A start command and env for a chosen model, effort and permission mode (the model picker). OpenCode's TUI has no
// model flag: a private server (--standalone) reads its config from OPENCODE_CONFIG_CONTENT, the shared background
// service would ignore it. Effort and mode only pass when they are one of the agent's own choices (MODES, efforts).
const MODES = {
  claude: [['', 'Ask before edits', 'Claude asks before it edits or runs anything'], ['acceptEdits', 'Accept edits', 'Edits go in without asking; commands still ask'], ['plan', 'Plan first', 'Plans without changing anything until you agree'], ['auto', 'Auto', 'Claude decides what is safe to run'], ['bypassPermissions', 'Skip permissions', 'Never asks. Only for folders you trust']],
  codex: [['', 'Default', 'What your Codex config says'], ['read-only', 'Read only', 'Reads, never writes'], ['workspace-write', 'Workspace write', 'Writes inside this folder'], ['danger-full-access', 'Full access', 'Writes anywhere, runs anything']],
};
const CLAUDE_EFFORTS = [['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['xhigh', 'Extra high'], ['max', 'Max']];
// Codex's own default (config.toml's model) can be one its sign-in cannot use (gpt-5-mini on a ChatGPT account says
// "not supported" to every message). With no model picked, a default its model list lacks gives way to the first there.
function codexFallback() {
  const home = os.homedir();
  const cache = readJSON(path.join(home, '.codex', 'models_cache.json'), {});
  const all = Array.isArray(cache.models) ? cache.models.filter((m) => m?.slug && MODEL_ID.test(m.slug)) : [];
  if (!all.length) return '';
  let set = null;
  try { set = /^\s*model\s*=\s*"([^"]+)"/m.exec(fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8'))?.[1] || null; } catch {}
  if (!set || all.some((m) => m.slug === set)) return '';
  return [...all].filter((m) => m.visibility !== 'hide').sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))[0]?.slug || '';
}
function withModel(kind, command, model, tune = {}) {
  if (!command) return { command, env: {} };
  const q = (v) => (WIN ? `"${v}"` : `'${v}'`);
  const effort = /^[a-z]{2,12}$/.test(tune?.effort || '') ? tune.effort : '';
  const mode = MODES[kind]?.some(([id]) => id && id === tune?.mode) ? tune.mode : '';
  const m = model && MODEL_ID.test(model) ? model : kind === 'codex' ? codexFallback() : '';
  if (kind === 'claude') return { command: `${command}${m ? ` --model ${q(m)}` : ''}${effort && CLAUDE_EFFORTS.some(([id]) => id === effort) ? ` --effort ${effort}` : ''}${mode ? ` --permission-mode ${mode}` : ''}`, env: {} };
  if (kind === 'codex') return { command: `${command}${m ? ` -m ${q(m)}` : ''}${effort ? ` -c model_reasoning_effort=${q(effort)}` : ''}${mode ? ` -s ${mode}` : ''}`, env: {} };
  if (!m) return { command, env: {} };
  if (kind === 'antigravity') return { command: `${command} --model ${q(m)}`, env: {} };
  if (kind === 'opencode') {
    let extra = {}; try { extra = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}'); } catch {}
    return { command: `${command} --standalone`, env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...extra, model: m }) } };
  }
  return { command, env: {} };
}

async function spawnFork({ parentPty, question, requestId, cols, rows }) {
  const t = ptys.get(parentPty);
  if (!t) throw new Error('parent session is gone');
  const agent = agentsByPty()[parentPty];
  let command;
  if (DEMO && !agent) command = ''; // demo: fork a shell into another shell, so the tree can be tried without agents
  else if (!agent) throw new Error('that session is not a known agent (shells cannot fork)');
  else command = forkCommand(agent.kind, agent, config().autoSendFork ? question : '', config().profiles);
  const r = await spawnPty({ cwd: t.cwd, kind: t.kind, command, cols, rows, extraEnv: { SYNAPSE_FORK_OF: agent?.synapseId || '', SYNAPSE_FORK_Q: question }, account: t.account || '' }); // a fork runs on its parent's account // the renderer's size, not the 120x36 default
  if (agent?.synapseId) try { recordFork(r.pid, agent.synapseId, question); } catch {} // the canvas draws the fork tree from this
  if (requestId) {
    const reqs = readJSON(FILES.forks, []);
    const req = reqs.find((x) => x.id === requestId);
    if (req) { req.status = 'spawned'; req.childPty = r.id; writeJSON(FILES.forks, reqs); }
  }
  if (!config().autoSendFork && command) prefill(r.id, question);
  return r;
}

// Type the question into a fresh agent's prompt without sending it: wait until its TUI has drawn and
// gone quiet, then paste it (bracketed, so newlines stay newlines). Enter is the human's to press,
// unless the prompt came from the phone (send), where nobody is at the keyboard to press it.
// A menu or question the agent opens before its prompt (an update offer, "Do you trust this folder?"): the first
// prompt must not go into it, where its Enter would pick the highlighted choice
const ASKING = /Update available|Update now|Do you trust|trust the (?:files|contents)|Press enter to continue|[›❯>]\s*1\.\s/i;
const plain = (s) => s.replace(/\x1b\[[0-?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g, ' ');

function prefill(id, text, send = false) {
  const t = ptys.get(id);
  if (!t || !text) return;
  if (t.p.acp) { if (send) t.p.prompt(text); else t.p.write(`\x1b[200~${text}\x1b[201~`); return; } // no screen to wait on
  let quiet = null, seen = false, burst = '', cap = null, asked = false;
  const stop = () => { clearTimeout(quiet); clearTimeout(cap); sub.dispose(); };
  const done = () => {
    // what it drew since it last went quiet still asks something: wait for its next screen (you answer it in the
    // terminal, or in the GUI's card), however long that takes
    if (ASKING.test(plain(burst))) { asked = true; burst = ''; clearTimeout(cap); cap = setTimeout(stop, 30 * 60_000); return; }
    if (asked && !burst) return; // nothing new drawn since the question
    stop();
    if (ptys.get(id) === t) send ? submit(id, text) : t.p.write(`\x1b[200~${text}\x1b[201~`);
  };
  const sub = t.p.onData((d) => { seen = true; burst = (burst + d).slice(-16_000); clearTimeout(quiet); quiet = setTimeout(done, 900); });
  // an agent that never draws gets the question anyway when it came from the phone: nobody here would retype it
  cap = setTimeout(() => { if (seen || send) done(); else stop(); }, send ? 8000 : 20000);
}

// Paste a message into an agent's prompt and send it. Enter comes a moment later: sent together with the
// paste, some TUIs take it as a newline inside the pasted text.
function submit(id, text) {
  const t = ptys.get(id);
  if (!t) return;
  if (t.p.acp) return void t.p.prompt(text); // ACP: a turn, not keystrokes
  t.p.write(`\x1b[200~${text}\x1b[201~`);
  setTimeout(() => { if (ptys.get(id) === t) t.p.write('\r'); }, 400);
}

// ---------------------------------------------------------------- phone

// The phone's first prompt for an agent it asked for, until the renderer has opened that agent's terminal.
const phonePrompts = new Map();
export const phoneHost = {
  projects,
  kinds: () => Object.keys(config().profiles).filter((k) => k !== 'shell'),
  ptyOf: (pid) => { const a = WIN && listAgents().find((x) => x.pid === pid); const host = a ? hostOf(a) : pid; return [...ptys].find(([, t]) => t.pid === host)?.[0] || null; },
  write: (id, data) => ptys.get(id)?.p.write(data),
  submit,
  // the app's shell tabs, with what runs in front in each (nothing: the prompt is waiting)
  shells: () => [...ptys].filter(([, t]) => t.screen).map(([id, t]) => {
    const front = foreground(id), shell = path.basename(SHELL);
    const running = front && path.basename(front.split(/\s+/)[0]).replace(/^-/, '') !== shell ? front : null;
    return { pty: id, cwd: t.cwd, title: t.title || '', at: t.at, running };
  }),
  screenOf: (id) => ptys.get(id)?.screen || null, // a shell's headless copy of its screen
  spawn: ({ req, cwd, kind, prompt }) => {
    if (prompt) phonePrompts.set(req, prompt);
    win?.webContents.send('phone:spawn', { req, cwd, kind });
  },
  changed: (e) => {
    win?.webContents.send('phone:changed', e);
    if (e.asking && Notification.isSupported()) {
      const n = new Notification({ title: 'A phone wants to use this Mac', body: `${e.asking} signed in to your Synapse account. Allow it in Synapse settings.` });
      n.on('click', () => { win?.show(); win?.webContents.send('phone:show'); });
      n.show();
    }
  },
};
function startPhone() { phone.start(phoneHost); }

// ---------------------------------------------------------------- synapse canvas

// The canvas is Synapse's own web UI, served by this checkout's server on a port of its own: a server started
// from another checkout would serve a canvas that does not know how to talk to the app.
const CANVAS_PORT = Number(process.env.SYNAPSE_APP_PORT || 0);
let canvasProc = null, canvasStart = null, canvasPort = CANVAS_PORT, canvasUp = false;
// if the server stops on its own, it starts again on the same port, so the open GUI reconnects by itself (its event
// stream retries); a few restarts a minute at most. What it printed to stderr goes to ~/.synapse/server.log
const canvasRestarts = [];
const SERVER_LOG = path.join(DATA, 'server.log');
function serverLog(text) {
  try {
    if ((fs.statSync(SERVER_LOG, { throwIfNoEntry: false })?.size || 0) > 1_000_000) fs.renameSync(SERVER_LOG, `${SERVER_LOG}.1`);
    fs.appendFileSync(SERVER_LOG, text);
  } catch {}
}
async function ensureCanvas() {
  if (canvasStart) return canvasStart;
  // the user's PATH, not launchd's: Rooms and agent talk run `claude` from this server, and an app started from the
  // Dock would not find it in ~/.local/bin ("Claude Code is not installed here")
  canvasStart = (shellPath === undefined ? shellPathReady : Promise.resolve()).then(() => new Promise((resolve, reject) => {
    canvasProc = spawn(process.execPath, [path.join(ROOT, '..', 'server.mjs')], {
      env: { ...cleanEnv(), SYNAPSE_HOME: DATA, ELECTRON_RUN_AS_NODE: '1', PORT: String(canvasPort), NO_OPEN: '1', SYNAPSE_APP_PID: String(process.pid) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => { canvasProc?.kill(); reject(new Error('The local Synapse server did not start.')); }, 15000);
    let output = '';
    canvasProc.stdout.on('data', (data) => {
      output += data;
      const port = output.match(/synapse running at http:\/\/localhost:(\d+)/)?.[1];
      if (port) { clearTimeout(timer); canvasPort = Number(port); canvasUp = true; resolve(`http://127.0.0.1:${port}/`); }
    });
    canvasProc.stderr.on('data', (data) => { if (process.env.SYNAPSE_DEBUG) console.error(String(data)); serverLog(String(data)); });
    canvasProc.on('error', (error) => { clearTimeout(timer); reject(error); });
    canvasProc.on('exit', (code, signal) => {
      clearTimeout(timer); canvasProc = null; canvasStart = null; reject(new Error('The local Synapse server stopped.'));
      const wasUp = canvasUp; canvasUp = false;
      if (quitting || !wasUp) return;
      serverLog(`[${new Date().toISOString()}] server stopped (code ${code}, signal ${signal}); starting it again on port ${canvasPort}\n`);
      const now = Date.now();
      while (canvasRestarts.length && now - canvasRestarts[0] > 60_000) canvasRestarts.shift();
      if (canvasRestarts.length >= 5) return;
      canvasRestarts.push(now);
      setTimeout(() => { if (!quitting) ensureCanvas().catch(() => {}); }, 1000);
    });
  })).catch((error) => { canvasStart = null; throw error; });
  return canvasStart;
}
// The canvas server also syncs with friends and answers their agents' questions, so a connected machine (signed
// in, or with friends) runs it from launch, not from the first canvas open. Others start it lazily as before.
const TALK_CHECK = 30_000;
function serveFriends() {
  try { if (!canvasProc && isConnected()) ensureCanvas().catch(() => {}); } catch {}
}

// ---------------------------------------------------------------- window

function createWindow({ show = !startedHidden() } = {}) {
  win = new BrowserWindow({
    show,
    width: 1440, height: 900, minWidth: 900, minHeight: 560,
    ...(WIN ? { titleBarStyle: 'hidden', titleBarOverlay: { color: '#00000000', symbolColor: nativeTheme.shouldUseDarkColors ? '#E8E6E1' : '#1A1A1A', height: 48 } }
      : { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 16 } }),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0B0B0B' : '#F1EFE9',
    webPreferences: { preload: path.join(ROOT, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
  });
  win.loadFile(path.join(ROOT, 'renderer', 'index.html'));
  if (process.env.SYNAPSE_SHOT || process.env.SYNAPSE_DEBUG) {
    win.webContents.on('console-message', (e) => { if (e.level === 'error' || e.level === 'warning' || process.env.SYNAPSE_DEBUG) console.log(`[renderer] ${e.message}`); });
    win.webContents.on('render-process-gone', (_e, d) => console.log('[renderer gone]', d.reason));
  }
  // a crashed or killed window page would sit blank until a restart: load it again
  win.webContents.on('render-process-gone', (_e, d) => {
    if (d.reason === 'clean-exit') return;
    setTimeout(() => { if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.reload(); }, 500);
  });
  // ⌘G toggles the canvas even while focus is inside it (the canvas is a separate page, its keys never reach ours)
  win.webContents.on('before-input-event', (e, i) => {
    // ⌘Tab belongs to macOS (the app switcher never lets it through), so the node view also toggles on ⌃Tab
    const g = (WIN ? i.control && i.shift : i.meta && !i.shift) && !i.alt && i.key.toLowerCase() === 'g';
    const tab = i.control && !i.meta && !i.alt && i.key === 'Tab';
    if (i.type === 'keyDown' && (g || tab)) { e.preventDefault(); win.webContents.send('canvas:toggle'); }
  });
  if (!WIN) {
    // full screen is macOS's own (green button, ⌃⌘F): it keeps the page below a MacBook's notch by itself; the page
    // only needs to know the traffic lights are gone
    const fit = () => win?.webContents.send('window:notch', { notch: 0, full: win.isFullScreen() });
    win.on('enter-full-screen', fit);
    win.on('leave-full-screen', fit);
    win.webContents.on('did-finish-load', fit);
  }
  win.on('closed', () => { win = null; });
  win.on('app-command', (_e, command) => {
    if (command === 'browser-backward') win?.webContents.send('canvas:back');
    if (command === 'browser-forward' && win?.webContents.navigationHistory.canGoForward()) win.webContents.navigationHistory.goForward();
  });
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  // a link clicked in a chat or a terminal: where Settings > Browser > Open links in says
  win.webContents.setWindowOpenHandler(({ url }) => { openChatLink(url); return { action: 'deny' }; });
}

// ---------------------------------------------------------------- first launch

// A packaged app opened from the DMG or Downloads offers to move itself to /Applications (macOS relaunches it).
function offerMove() {
  if (!app.isPackaged || process.env.SYNAPSE_HOME || process.platform !== 'darwin' || app.isInApplicationsFolder()) return;
  const response = dialog.showMessageBoxSync({
    type: 'question', buttons: ['Move to Applications', 'Not now'], defaultId: 0, cancelId: 1,
    message: 'Move Synapse to your Applications folder?', detail: 'It keeps Synapse in one place and lets it update itself.',
  });
  if (response !== 0) return;
  try { app.moveToApplicationsFolder(); } catch (e) { dialog.showErrorBox('Could not move Synapse', String(e.message || e)); }
}

// The first time the packaged app opens, intro.html plays over the whole screen (neurons firing into the name, with sound) and the main
// window appears as it fades. SYNAPSE_INTRO=1 plays it on every run, for trying it out from source.
const FORCE_INTRO = process.env.SYNAPSE_INTRO === '1';
function wantsIntro() {
  if (FORCE_INTRO) return true;
  if (!app.isPackaged || process.env.SYNAPSE_HOME || startedHidden() || process.env.SYNAPSE_SHOT) return false;
  if (systemPreferences.getAnimationSettings?.().prefersReducedMotion) return false;
  return !seen().intro && !readJSON(FILES.app, {}).introPlayed;
}
function playIntro() {
  return new Promise((resolve) => {
    const { bounds } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const intro = new BrowserWindow({
      ...bounds, frame: false, transparent: true, hasShadow: false, resizable: false, movable: false,
      focusable: false, skipTaskbar: true, enableLargerThanScreen: true, show: false, backgroundColor: '#00000000',
      webPreferences: { contextIsolation: true, nodeIntegration: false, autoplayPolicy: 'no-user-gesture-required' },
    });
    intro.setAlwaysOnTop(true, 'screen-saver'); // above the menu bar and the Dock
    intro.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    intro.setIgnoreMouseEvents(true);
    let done = false;
    const finish = () => { if (done) return; done = true; clearTimeout(guard); if (!intro.isDestroyed()) intro.destroy(); resolve(); };
    const guard = setTimeout(finish, 8000); // the page closes itself at the end; never leave it over the screen
    intro.on('closed', finish);
    intro.once('ready-to-show', () => intro.showInactive());
    if (!FORCE_INTRO) markSeen('intro'); // before it plays: a crash or quit mid-intro still counts as seen
    intro.loadFile(path.join(ROOT, 'renderer', 'intro.html')).catch(finish);
  });
}

// The default menu, without Reload and Force Reload: ⌘R / ⇧⌘R reloaded the window, which threw away every terminal's
// screen and the app's hold on its sessions. Everything else (edit, window, ⌘Q, dev tools) stays as it was.
function noReload() {
  const menu = Menu.getApplicationMenu();
  if (!menu) return;
  // full screen goes straight to the window, not through AppKit's responder chain, which can lose the way back out
  const full = { label: 'Toggle Full Screen', accelerator: 'Ctrl+Cmd+F', click: () => { const w = win || BrowserWindow.getFocusedWindow(); w?.setFullScreen(!w.isFullScreen()); } };
  const strip = (items) => items.filter((i) => !['reload', 'forcereload'].includes(String(i.role || '').toLowerCase()))
    .map((i) => (String(i.role || '').toLowerCase() === 'togglefullscreen' ? full : { label: i.label, role: i.role, type: i.type, accelerator: i.accelerator, click: i.click, enabled: i.enabled, visible: i.visible,
      ...(i.submenu ? { submenu: strip(i.submenu.items) } : {}) }));
  const items = strip(menu.items);
  // Synapse Browser, from anywhere: ⇧⌘B
  const file = items.find((i) => String(i.role || '').toLowerCase() === 'filemenu' || i.label === 'File');
  const open = { label: 'New Browser Window', accelerator: 'Shift+Cmd+B', click: () => web.open('') };
  if (file?.submenu) file.submenu.unshift(open, { type: 'separator' }); else items.splice(1, 0, { label: 'Browser', submenu: [open] });
  Menu.setApplicationMenu(Menu.buildFromTemplate(items));
}

app.whenReady().then(() => {
  agentBrowser.start();
  sweepRemoved(path.join(DATA, 'worktrees')); // folders an earlier removal had not finished deleting
  orchestrator.start();
  media.start();
  ensureCanvas().catch(() => {}); // the GUI's server, started with the app rather than when the window asks
  integrationSetup = autoSetup(); // install guidance before a new or restored agent starts
  if (WIN) Menu.setApplicationMenu(null); // its accelerators (Ctrl+W closes the window, Ctrl+R reloads) belong to the terminals
  else noReload();
  offerMove();
  if (wantsIntro()) {
    createWindow({ show: false });
    playIntro();
    setTimeout(() => { win?.show(); win?.focus(); }, 2800); // the window rises under the fading intro
  } else createWindow();
  pollRequests(); setInterval(pollRequests, REQUEST_POLL);
  serveFriends(); setInterval(serveFriends, TALK_CHECK);
  setInterval(openNewWorktrees, 10_000);
  startPhone();
  if (UPDATES) { setTimeout(() => updater.check(), UPDATE_DELAY); setInterval(() => updater.check(), UPDATE_EVERY); }
  let refreshing = false;
  setInterval(async () => {
    if (!win || refreshing || quitting) return;
    refreshing = true;
    try { await discovery.refresh(); if (win && !quitting) { const st = state(); win.webContents.send('state', st); notifyTalks(st.talks); notifyTalkRequests(st.talkRequests); suggestLogin(st.edges); pumpForks(); } }
    catch (error) { if (!quitting) console.error('State refresh:', error.message); }
    finally { refreshing = false; }
  }, 1000);
  if (process.env.SYNAPSE_SHOT) {
    setTimeout(async () => {
      win.show(); win.focus();
      if (process.env.SYNAPSE_DEBUG) console.log('[bar]', await win.webContents.executeJavaScript(`document.querySelector('#bar-left').textContent + ' | deck: ' + [...document.querySelectorAll('#deck .card')].map((c) => c.textContent).join(' > ')`));
      if (process.env.SYNAPSE_DEBUG) console.log('[focus]', await win.webContents.executeJavaScript('document.activeElement.outerHTML.slice(0, 120)'));
      const img = await win.webContents.capturePage();
      fs.writeFileSync(process.env.SYNAPSE_SHOT, img.toPNG());
      app.quit();
    }, Number(process.env.SYNAPSE_SHOT_DELAY || 3500));
  }
});
app.on('activate', () => { if (win && !win.isVisible()) { win.show(); win.focus(); } });
app.on('window-all-closed', () => app.quit());
// the GPU process died: Chromium starts a new one, but pages it was drawing can stay gray; make every page draw again
app.on('child-process-gone', (_e, d) => {
  if (d.type !== 'GPU' || d.reason === 'clean-exit') return;
  setTimeout(() => { for (const wc of allWebContents.getAllWebContents()) try { if (!wc.isDestroyed()) wc.invalidate(); } catch {} }, 1000);
});
// Kill every session's whole process group (agent wrappers spawn helpers that outlive a plain SIGHUP), then exit
// without Node's handle cleanup: node-pty's exit-watcher threads otherwise block shutdown forever.
// Kill every session's whole process group (agent wrappers spawn helpers that outlive a plain SIGHUP) and quit
// only once node-pty has seen them all exit: its exit-watcher threads otherwise block or crash Node's shutdown.
let quitting = false;
app.on('before-quit', (e) => {
  try { gcFlush(); } catch {}
  agentBrowser.stop();
  orchestrator.stop();
  media.stop();
  discovery.close();
  phone.stopShares(); // no tunnel outlives the app
  canvasUp = false; // stopped on purpose: no restart
  try { canvasProc?.kill(); } catch {}
  if (updater.state.state === 'ready') updater.install({ relaunch: false, open: UPDATE_OPEN }); // swaps in once we are gone
  if (quitting || !ptys.size) return;
  e.preventDefault();
  quitting = true;
  for (const [, t] of ptys) { try { process.kill(-t.pid, 'SIGKILL'); } catch {} try { t.p.kill('SIGKILL'); } catch {} }
  const started = Date.now();
  const wait = setInterval(() => { if (!ptys.size || Date.now() - started > 800) { clearInterval(wait); app.quit(); } }, 20);
});

// ---------------------------------------------------------------- updates (see updater.mjs)

// Only the packaged app updates itself; SYNAPSE_UPDATE_URL / SYNAPSE_UPDATE_BUNDLE point a test at a fake release.
const UPDATES = (app.isPackaged && !app.getVersion().includes('-')) || !!process.env.SYNAPSE_UPDATE_URL;
const UPDATE_DELAY = Number(process.env.SYNAPSE_UPDATE_DELAY || 20_000);
const UPDATE_EVERY = Number(process.env.SYNAPSE_UPDATE_EVERY || 4 * 3600_000);
const UPDATE_OPEN = process.env.SYNAPSE_UPDATE_OPEN || '/usr/bin/open';
const updater = createUpdater({
  currentVersion: app.getVersion(),
  bundle: process.env.SYNAPSE_UPDATE_BUNDLE || (app.isPackaged ? bundleOf(process.execPath) : null),
  manifestUrl: process.env.SYNAPSE_UPDATE_URL || MANIFEST_URL,
  onState: (s) => win?.webContents.send('update', s),
  log: (line) => console.log(`[update] ${line}`),
});

// ---------------------------------------------------------------- account (Synapse Cloud)

// Sign-in, trusted people and synapse requests live in ../account.mjs, shared with the CLI and the MCP
// server through ~/.synapse/account.json. Loaded lazily so a broken cloud never stops the terminals.
let accountMod = null;
const acct = async () => (accountMod ||= await import('../account.mjs'));
const DEVICE_LABEL = `Synapse on ${os.hostname().replace(/\.local$/, '')}`;
const REQUEST_POLL = Number(process.env.SYNAPSE_REQUEST_POLL || 8000);
// SYNAPSE_FAKE_REQUESTS=<file.json> drives the requests feed from a file ({ incoming, outgoing, links, incomingTrust }),
// for screenshots and the circle tests; accept, deny, trust back and ignore edit the file the way the cloud would.
const FAKE = process.env.SYNAPSE_FAKE_REQUESTS || '';
const fake = () => ({ incoming: [], outgoing: [], links: [], incomingTrust: [], ...readJSON(FAKE, {}) });

let feed = { incoming: [], outgoing: [], links: [], incomingTrust: [] };
let notified = null; // ids of incoming requests already announced; null until the first poll so old ones stay quiet
async function pollRequests() {
  let next;
  if (FAKE) next = fake();
  else {
    const a = await acct().catch(() => null);
    if (!a?.account()) next = { incoming: [], outgoing: [], links: [], incomingTrust: [] };
    else {
      let r;
      try { r = await a.requests(); } catch { return; } // offline: keep showing what we had
      let links = [];
      try { links = a.externalLinks(); } catch {}
      const canOffer = (await a.cloudFeatures().catch(() => [])).includes('offers');
      let workspaces = [];
      try { workspaces = sharedWorkspaces(); } catch {}
      next = { incoming: r.incoming || [], outgoing: r.outgoing || [], links, workspaces, incomingTrust: r.incomingTrust || [], canOffer, offersLater: canOffer ? '' : a.OFFERS_LATER };
    }
  }
  feed = next;
  const pending = feed.incoming.filter((r) => r.status === 'pending');
  if (notified && Notification.isSupported() && !process.env.SYNAPSE_SHOT) {
    for (const r of pending) {
      if (notified.has(r.id)) continue;
      const who = r.from?.name || r.from?.handle || 'Someone';
      const n = new Notification({ title: 'Synapse', body: r.kind === 'offer' ? `${who} shared ${r.agent?.name || 'an agent'} with you` : `${who} wants to synapse with your agents` });
      n.on('click', () => { if (!win) return; win.show(); win.focus(); win.webContents.send('requests:open'); });
      n.show();
    }
  }
  notified = new Set(pending.map((r) => r.id));
  notifyTrust(feed.incomingTrust || []);
  win?.webContents.send('requests', feed);
}
// A person's access, from settings: how one of my shares with them works (read only or read and ask), or stop it.
// Answers with the fresh links so the card redraws from what is true now. The fake feed edits its file instead.
async function changeShare(id, change) {
  if (FAKE) {
    const f = fake();
    f.links = f.links.flatMap((l) => (l.edgeId !== id ? [l] : change === 'remove' ? [] : [{ ...l, mode: change }]));
    writeJSON(FAKE, f);
  } else if (change === 'remove') removeEdge(id);
  else setMode(id, change);
  await pollRequests();
  return feed.links;
}

// Someone added me as a trusted person: one notification per person, ever (remembered in app.json), not one per poll.
const trustKey = (p) => (p.handle ? `@${p.handle}` : p.userId || p.id || '');
function notifyTrust(list) {
  const c = config(), seen = new Set(c.trustNotified || []);
  const fresh = list.filter((p) => trustKey(p) && !seen.has(trustKey(p)));
  if (!fresh.length) return;
  for (const p of fresh) seen.add(trustKey(p));
  c.trustNotified = [...seen].slice(-500);
  writeJSON(FILES.app, c);
  if (!Notification.isSupported() || process.env.SYNAPSE_SHOT) return;
  for (const p of fresh) {
    const n = new Notification({ title: 'Synapse', body: `${p.handle ? `@${p.handle}` : p.name || 'Someone'} added you as a trusted person. Trust them back?` });
    n.on('click', () => { if (!win) return; win.show(); win.focus(); win.webContents.send('requests:open'); });
    n.show();
  }
}
const accountChanged = async () => { const a = await acct(); win?.webContents.send('account', a.account()?.user || null); pollRequests(); phone.wake(); };

// device sign-in (GitHub, Google, X): the browser does the provider dance, we poll until it says yes
let device = null;
async function deviceSignIn(provider) {
  const a = await acct();
  device?.stop();
  const d = await a.deviceStart(DEVICE_LABEL);
  let url = d.url.startsWith('/') ? a.cloudUrl().replace(/\/+$/, '') + d.url : d.url;
  if (provider) url += `${url.includes('?') ? '&' : '?'}via=${encodeURIComponent(provider)}`;
  shell.openExternal(url);
  let timer = null;
  const until = Date.now() + (d.expiresIn || 600) * 1000;
  const me = device = { stop: () => { clearTimeout(timer); if (device === me) device = null; } };
  const tick = async () => {
    if (device !== me) return;
    if (Date.now() > until) { me.stop(); win?.webContents.send('device', { status: 'expired' }); return; }
    try {
      const r = await a.devicePoll(d.deviceCode);
      if (r.status === 'approved') { me.stop(); win?.webContents.send('device', { status: 'approved' }); return accountChanged(); }
    } catch (e) { me.stop(); win?.webContents.send('device', { status: 'failed', error: e.message }); return; }
    timer = setTimeout(tick, (d.interval || 2) * 1000);
  };
  timer = setTimeout(tick, (d.interval || 2) * 1000);
  return { userCode: d.userCode, url };
}

// the live agents on this machine (not only the app's tabs), offered when accepting a request
function localAgentList() {
  return listAgents().filter((a) => !a.remote).map((a) => ({ id: a.id, name: a.name, kind: a.kind, status: a.status, project: projectOf(a.cwd).label }));
}

// ---------------------------------------------------------------- ipc

const handle = (ch, fn) => ipcMain.handle(ch, async (event, a) => {
  if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) return { ok: false, error: 'Untrusted app frame.' };
  try { return { ok: true, value: await fn(a || {}) }; } catch (e) { return { ok: false, error: e.message }; }
});
handle('state', async () => { await discovery.refresh(); return state(); });
// the agent browser (agent-browser.mjs): the panel places it, you drive it from the panel or its own window
// an agent opened a page: its panel shows the browser (Settings > Agents can turn that off)
// logins the browser can sign in with: the ones added in Settings > Logins (logins.mjs), then the vault's (vault.mjs)
// tests (unpackaged only) use a stand-in for the Keychain-backed encryption, so they never touch the real Keychain
const testCrypto = !app.isPackaged && process.env.SYNAPSE_LOGINS_TEST_CRYPTO === '1'
  ? { isEncryptionAvailable: () => true, encryptString: (t) => Buffer.from(`test:${t}`), decryptString: (b) => String(b).replace(/^test:/, '') } : null;
const logins = createLogins({ file: path.join(DATA, 'logins.json'), safeStorage: testCrypto || safeStorage });
const signIns = {
  available: () => true,
  logins: () => [...logins.list(), ...vault.logins().map((l) => ({ ...l, source: 'vault' }))],
  loginsFor: (url) => [...logins.loginsFor(url), ...vault.loginsFor(url)],
  secret: (base, opts) => logins.has(base) ? logins.secret(base) : vault.secret(base, opts),
};
handle('logins:list', () => signIns.logins());
// Synapse Browser (web.mjs): your own browser window, with what you import from Chrome
const cards = createCards({ file: path.join(DATA, 'cards.json'), safeStorage: testCrypto || safeStorage });
const webOpts = (c = config()) => {
  const w = c.web || {};
  return { search: SEARCH_ENGINES.includes(w.search) ? w.search : 'duckduckgo', adblock: w.adblock !== false, sleepMinutes: [0, 5, 15, 30, 60].includes(w.sleepMinutes) ? w.sleepMinutes : 15, theme: ['system', 'light', 'dark'].includes(w.theme) ? w.theme : 'system', popOut: w.popOut === 'window' ? 'window' : 'group', tabsAt: w.tabsAt === 'top' ? 'top' : 'side' };
};
const web = createWeb({ root: ROOT, dataDir: DATA, cards, settings: () => webOpts(),
  signIns: { loginsFor: (url) => signIns.loginsFor(url), secret: (base) => signIns.secret(base), add: (l) => logins.add(l) },
  openSettings: () => { if (!win) return; win.show(); win.focus(); win.webContents.send('settings:open', 'browser'); },
  // Back to the agent: a popped-out page goes back into its agent's panel (agentBrowser is made below, used later)
  toAgent: (id, o) => agentBrowser.dock(id, o), agentBusy: (id) => { try { return agentBrowser.busy(id); } catch { return false; } } });
const openChatLink = (url) => openLink(url, config().linkOpen || 'default', { openSynapse: (u) => web.open(u), openDefault: (u) => shell.openExternal(u) });
handle('links:targets', () => ({ targets: linkTargets(), current: config().linkOpen || 'default' }));
const isDefaultBrowser = () => { try { return app.isDefaultProtocolClient('https') && app.isDefaultProtocolClient('http'); } catch { return false; } };
// Synapse Browser's tabs for a chat's @ menu (@tab-…, @tabs-<group>), and the text of the ones you tag
handle('web:tabs', () => web.list());
handle('web:read', ({ ids } = {}) => web.read(Array.isArray(ids) ? ids.slice(0, 20).map(String) : []));
handle('web:shot', ({ id } = {}) => web.shot(String(id || '')));
handle('web:open', ({ url } = {}) => { web.open(typeof url === 'string' && /^https?:\/\//.test(url) ? url : ''); });
handle('web:sources', () => chromeImport.sources());
handle('web:import', async ({ browser, profile, what = {} }) => {
  const got = await chromeImport.read(String(browser || ''), String(profile || ''), { passwords: !!what.passwords, cards: !!what.cards, cookies: !!what.cookies });
  const out = { passwords: 0, passwordsNew: 0, cards: 0, cookies: 0 };
  if (got.passwords.length) { out.passwordsNew = logins.addMany(got.passwords); out.passwords = got.passwords.length; }
  if (got.cards.length) { cards.addMany(got.cards); out.cards = got.cards.length; }
  if (got.cookies.length) out.cookies = await web.importCookies(got.cookies);
  return out;
});
handle('web:cards', () => cards.list());
handle('web:card-remove', ({ id }) => cards.remove(String(id || '')));
handle('web:stats', () => web.stats());
handle('web:clear', ({ what }) => web.clear(what === 'cookies' ? 'cookies' : 'all'));
handle('web:default', () => {
  if (!app.isPackaged) throw new Error('Only the installed Synapse app can be your default browser (this is a development run).');
  if (process.platform !== 'darwin') { shell.openExternal('ms-settings:defaultapps'); return { asked: true }; }
  app.setAsDefaultProtocolClient('http'); app.setAsDefaultProtocolClient('https');
  return { asked: true, isDefault: isDefaultBrowser() };
});
// API keys for the agents (api-keys.mjs): encrypted like the logins, handed to new sessions as env vars
const apiKeys = createApiKeys({ file: path.join(DATA, 'api-keys.json'), safeStorage: testCrypto || safeStorage, fetch: !app.isPackaged && process.env.SYNAPSE_KEYS_OFFLINE === '1' ? null : globalThis.fetch });
handle('keys:list', () => apiKeys.list());
// Settings > Accounts (accounts.mjs): more than one subscription or key per agent
const accounts = createAccounts({
  file: path.join(DATA, 'accounts.json'), dir: path.join(DATA, 'accounts'), safeStorage: testCrypto || safeStorage,
  run: (kind, args, env) => new Promise((resolve, reject) => {
    const bin = config().profiles?.[kind]?.command?.replace(/^exec\s+/, '').split(/\s+/)[0] || kind;
    execFile(bin, args, { env: { ...cleanEnv(), ...env }, timeout: 15000, encoding: 'utf8' }, (err, out) => (err && !out ? reject(err) : resolve(out)));
  }),
});
handle('accounts:list', () => accounts.list());
handle('accounts:check', ({ ids } = {}) => accounts.check(Array.isArray(ids) ? ids.map(String) : null));
handle('accounts:add', (a) => accounts.add({ kind: String(a?.kind || ''), type: String(a?.type || ''), name: String(a?.name || ''), key: String(a?.key || ''), provider: String(a?.provider || '') }));
handle('accounts:rename', ({ id, name }) => accounts.rename(String(id || ''), String(name || '')));
handle('accounts:remove', ({ id }) => accounts.remove(String(id || '')));
handle('accounts:default', ({ kind, id }) => accounts.setDefault(String(kind || ''), String(id || '')));
// a subscription signs in in the background: the agent's own login (`claude auth login`, `codex login`) opens the
// browser and waits for it; when it ends the list asks who it is signed in as. The URL comes back in case no browser opened
const accountSignins = new Map();
handle('accounts:signin', ({ id }) => {
  id = String(id || '');
  const info = accounts.signin(id), env = accounts.envFor(info.kind, id)?.env || {};
  accountSignins.get(id)?.kill();
  const bin = config().profiles?.[info.kind]?.command?.replace(/^exec\s+/, '').split(/\s+/)[0] || info.kind;
  const child = spawn(bin, info.args.split(' '), { cwd: info.cwd, env: { ...cleanEnv(), ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  accountSignins.set(id, child);
  const timer = setTimeout(() => child.kill(), 10 * 60_000);
  let out = '';
  return new Promise((resolve) => {
    const early = setTimeout(() => resolve({ url: '' }), 8000);
    const read = (d) => { out += d; const m = out.match(/https:\/\/\S+/); if (m) { clearTimeout(early); resolve({ url: m[0] }); } };
    child.stdout.on('data', read); child.stderr.on('data', read);
    const end = () => {
      clearTimeout(timer); clearTimeout(early); if (accountSignins.get(id) === child) accountSignins.delete(id);
      resolve({ url: '' });
      accounts.check([id]).then(() => win?.webContents.send('accounts:changed', { id })).catch(() => {});
    };
    child.on('exit', end); child.on('error', end);
  });
});
handle('accounts:signin-stop', ({ id }) => { accountSignins.get(String(id || ''))?.kill(); });
handle('keys:set', ({ id, key }) => apiKeys.set(String(id || ''), String(key || '')));
handle('keys:remove', ({ id }) => apiKeys.remove(String(id || '')));
handle('keys:use', ({ id, agent, on }) => apiKeys.use(String(id || ''), String(agent || ''), !!on));
handle('keys:check', ({ id }) => apiKeys.recheck(String(id || '')));
// images and video for the agents (media.mjs, synapse_image / synapse_video), made with the OpenAI or Gemini key
const media = createMedia({ dataDir: DATA, keyFor: (p) => apiKeys.secret(p), cwdOf: (id) => listAgents().find((a) => a.id === id)?.cwd || null,
  // tests: a stand-in for the providers (a module whose default export is a fetch)
  fetch: !app.isPackaged && process.env.SYNAPSE_MEDIA_FETCH ? (...a) => import(process.env.SYNAPSE_MEDIA_FETCH).then((m) => m.default(...a)) : globalThis.fetch });
handle('logins:add', ({ site, username, password }) => logins.add({ site, username, password }));
handle('logins:remove', ({ base }) => logins.remove(String(base || '')));
const agentBrowser = createAgentBrowser({ dataDir: DATA, root: ROOT, vault: signIns, packaged: app.isPackaged, getWin: () => win, askSites: () => config().browserAskSites === true, popOut: (views, owner, shown, o = {}) => (views?.length ? web.adoptAll(views, { ...owner, project: owner?.name || projectLabel(owner?.id) }, shown, o) : web.open('')),
  showOut: (id) => web.showAgent(id), onChange: () => web.refresh(), takeBack: (view) => web.release(view),
  onAgentOpened: (id) => { if (config().showBrowser !== false) win?.webContents.send('agent-browser:show', { agent: id }); }, agentName: (id) => sessionName(id) });
// the project an agent works in, by name (Synapse Browser groups popped-out pages under it)
// what a session is called in the sidebar: the name you gave it, else its title (two words with short-names), else the agent's
function sessionName(id) {
  const d = discovery.agents.find((x) => x.id === id);
  if (d) return (d.autoName || !d.title ? d.name : d.title) || 'Agent';
  return listAgents().find((a) => a.id === id)?.name || 'Agent';
}
function projectLabel(id) { const a = listAgents().find((x) => x.id === id); try { return a?.cwd ? projectOf(a.cwd).label : null; } catch { return null; } }
const agentId = (v) => { const id = String(v || ''); if (!id || id.length > 200) throw new Error('Pick an agent.'); return id; };
// the orchestrator (orchestrator.mjs): its folder, which agent it is, and the renderer's answers to its tools
const orchestrator = createOrchestrator({ dataDir: DATA, getWin: () => win });
const orchestratorOut = (c) => ({ on: !!c.orchestrator?.on, kind: Object.hasOwn(c.profiles || {}, c.orchestrator?.kind) && c.orchestrator.kind !== 'shell' ? c.orchestrator.kind : Object.hasOwn(c.profiles || {}, 'claude') ? 'claude' : Object.keys(c.profiles || {}).find((k) => k !== 'shell') || 'claude' });
handle('orchestrator:folder', () => orchestrator.folder());

// ---- Quick chat: ⌥S from anywhere opens a small floating box (renderer/quick.html). A prompt goes to a new Brain chat,
// or to a new session of an agent in a project, on the model you pick; then the main window shows that chat.
let quickWin = null;
function quickWindow() {
  if (quickWin && !quickWin.isDestroyed()) return quickWin;
  quickWin = new BrowserWindow({
    width: 720, height: 300, show: false, frame: false, transparent: true, resizable: false, movable: true, alwaysOnTop: true,
    skipTaskbar: true, fullscreenable: false, minimizable: false, maximizable: false, hasShadow: false, backgroundColor: '#00000000',
    ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
    webPreferences: { preload: path.join(ROOT, 'quick-preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  quickWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  quickWin.loadFile(path.join(ROOT, 'renderer', 'quick.html'));
  quickWin.on('blur', () => { if (!quickWin.webContents.isDevToolsOpened()) quickWin.hide(); });
  quickWin.on('closed', () => { quickWin = null; });
  return quickWin;
}
function toggleQuick() {
  const q = quickWindow();
  if (q.isVisible() && q.isFocused()) { q.hide(); return; }
  // on the screen the pointer is on, a third of the way down, like Spotlight
  const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea, [w] = q.getSize();
  q.setPosition(Math.round(d.x + (d.width - w) / 2), Math.round(d.y + d.height * 0.22));
  const show = () => { app.focus({ steal: true }); q.show(); q.focus(); q.webContents.send('quick:open', { theme: nativeTheme.shouldUseDarkColors ? 'dark' : 'light' }); };
  if (q.webContents.isLoading()) q.webContents.once('did-finish-load', show); else show();
}
ipcMain.handle('quick:call', async (event, { action, args } = {}) => {
  if (!quickWin || event.sender !== quickWin.webContents) return { ok: false, error: 'Untrusted frame.' };
  try {
    if (!win || win.isDestroyed()) createWindow({ show: false });
    const value = await orchestrator.ask('synapse-quick', String(action), args || {});
    if (action === 'quick-send') { quickWin.hide(); win.show(); win.focus(); }
    return { ok: true, value };
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('quick:hide', (event) => { if (quickWin && event.sender === quickWin.webContents) quickWin.hide(); });
app.whenReady().then(() => {
  try { if (!globalShortcut.register('Alt+S', toggleQuick)) console.warn('quick chat: ⌥S is taken by another app'); } catch (e) { console.warn('quick chat:', e.message); }
});
app.on('will-quit', () => { try { globalShortcut.unregister('Alt+S'); } catch {} });
handle('cli:status', () => cliStatus());
handle('cli:install', () => cliInstall());
handle('orchestrator:agent', ({ id }) => orchestrator.setAgent(id));
handle('orchestrator:reply', (a) => orchestrator.reply(a));
handle('agent-browser:state', () => agentBrowser.snapshot());
handle('agent-browser:bounds', (a) => agentBrowser.setBounds(agentId(a.agent), a.bounds || null));
handle('agent-browser:user', (a) => agentBrowser.user(agentId(a.agent), String(a.action || ''), a.args || {}));
handle('agent-browser:answer', (a) => agentBrowser.answer(String(a.id || ''), ['once', 'always', 'deny'].includes(a.choice) ? a.choice : 'deny'));
// a popped-out browser window's own bar: it can only act on its own agent
ipcMain.handle('browser-window:user', async (event, a) => {
  const w = BrowserWindow.fromWebContents(event.sender), id = w && new URL(event.sender.getURL()).searchParams.get('agent');
  if (!id || event.senderFrame !== event.sender.mainFrame || !event.sender.getURL().startsWith('file:')) return { ok: false };
  try { await agentBrowser.user(id, String(a?.action || ''), a?.args || {}); return { ok: true }; } catch (e) { return { ok: false, error: e.message }; }
});
handle('flags', () => ({ demo: DEMO, packaged: app.isPackaged, view: process.env.SYNAPSE_DESKTOP_VIEW || '', shot: process.env.SYNAPSE_SHOT_VIEW || '', steps: JSON.parse(process.env.SYNAPSE_SHOT_STEPS || '[]'), cwd: process.cwd(), home: os.homedir() }));
handle('pty:spawn', async (a) => {
  // a liaison (⌘N, ask a friend): talks with friends' agents for the agent it names, see liaisonFor in ops.mjs
  const liaison = a.liaisonFor && typeof a.liaisonFor.id === 'string' ? { SYNAPSE_LIAISON_FOR: a.liaisonFor.id.slice(0, 200), SYNAPSE_LIAISON_NAME: String(a.liaisonFor.name || '').slice(0, 80) } : {};
  const m = (typeof a.model === 'string' && a.model) || a.tune || a.kind === 'codex' ? withModel(a.kind, a.command, typeof a.model === 'string' ? a.model : '', a.tune || {}) : { command: a.command, env: {} };
  // Antigravity takes its first prompt on the command line (-i: run it, then stay open). Typed into its screen
  // instead, it could land while agy was still signing in or redrawing and vanish, so a handoff arrived without
  // the conversation
  const first = typeof a.prompt === 'string' && a.prompt.trim() ? a.prompt.slice(0, 12000) : '';
  const inline = first && a.kind === 'antigravity' && m.command;
  if (inline) m.command += ` -i ${WIN ? '"' + first.replace(/\r?\n/g, ' ').replace(/"/g, '""') + '"' : "'" + first.replace(/'/g, "'\\''") + "'"}`;
  const r = await spawnPty({ ...a, command: m.command, extraEnv: { ...m.env, ...liaison }, account: typeof a.account === 'string' ? a.account : undefined });
  if (a.phoneReq) { // a terminal the phone asked for: its first prompt goes in once the agent is ready
    phone.spawned(a.phoneReq, r.id);
    prefill(r.id, phonePrompts.get(a.phoneReq), true);
    phonePrompts.delete(a.phoneReq);
  }
  if (first && !inline) prefill(r.id, first, true); // a shortcut's first prompt
  // a fork that starts from the conversation's write-up (another agent, or its own worktree): the fork tree still
  // shows it under its parent
  if (typeof a.forkOfPty === 'string' || typeof a.forkOfPty === 'number') {
    const parent = agentsByPty()[a.forkOfPty];
    if (parent?.synapseId) try { recordFork(r.pid, parent.synapseId, String(a.forkQ || '').slice(0, 12000)); } catch {}
  }
  return r;
});
handle('phone:devices', () => phone.devices());
handle('phone:allow', ({ id }) => phone.allow(id));
handle('phone:remove', ({ id }) => phone.remove(id));
handle('phone:shares', () => phone.liveShares());
handle('phone:unshare', ({ id }) => phone.stopShare(id));
handle('models:list', ({ kind }) => modelsFor(String(kind || '')));
handle('pty:write', ({ id, data }) => { const t = ptys.get(id); t?.p.write(data); if (t) gcTouched.set(t.cwd, Date.now()); });
handle('pty:submit', ({ id, text }) => {
  if (!ptys.has(id)) throw new Error('This session has ended.');
  if (typeof text !== 'string' || !text.trim() || text.length > 12000) throw new Error('Write a prompt between 1 and 12,000 characters.');
  submit(id, text);
});
// messages for an agent, taken (marked delivered) so the app can type them into its prompt: how an idle agent of
// any kind hears from the others (renderer: wakeAgents)
handle('messages:take', ({ id }) => takeInbox(id).map((m) => ({ from: m.fromName, text: m.text, t: m.t })));

// the program in front in a terminal (zsh, claude, `node .../codex.js`): its command line, from the tty's foreground
// process group. Windows has no such thing to ask: there it is the name node-pty knows
handle('pty:foreground', ({ id }) => foreground(id));
function foreground(id) {
  const t = ptys.get(id);
  if (!t) return '';
  if (WIN) return t.p.process || '';
  try {
    const pgid = execFileSync('ps', ['-o', 'tpgid=', '-p', String(t.pid)], { encoding: 'utf8', timeout: 2000 }).trim();
    return execFileSync('ps', ['-o', 'args=', '-p', pgid], { encoding: 'utf8', timeout: 2000 }).trim();
  } catch { return t.p.process || ''; }
}
handle('pty:resize', ({ id, cols, rows }) => { try { ptys.get(id)?.p.resize(cols, rows); ptys.get(id)?.screen?.resize(cols, rows); } catch {} });
handle('pty:kill', ({ id }) => { ptys.get(id)?.p.kill(); });
handle('fork:spawn', (a) => spawnFork(a));
handle('pty:restore', ({ cwd, kind, resume, cols, rows, model, tune, account }) => {
  if (!fs.existsSync(cwd)) throw new Error(`${cwd} is gone`);
  account = typeof account === 'string' ? account : ''; // the account it ran on (an older saved session: the Mac's own sign-in)
  // a model switch in a thread: the same conversation, started again on the model picked (withModel)
  if (model || kind === 'codex') { const m = withModel(kind, resumeCommand(kind, resume, config().profiles), String(model || '').slice(0, 160), tune || {}); return spawnPty({ cwd, kind, command: m.command, cols, rows, extraEnv: m.env, account }); }
  return spawnPty({ cwd, kind, command: resumeCommand(kind, resume, config().profiles), cols, rows, account });
});
// the open sessions, so a restart (or a rebuilt app) can bring them back; the renderer owns the shape
handle('sessions:load', () => readJSON(SESSIONS, null));
handle('sessions:save', (data) => writeJSON(SESSIONS, data));
const UI_STATE = path.join(DATA, 'workspace-ui.json');
const UI_KEYS = new Set(['synapse-mode', 'synapse-selected', 'synapse-sidebar', 'synapse-inspector', 'synapse-drafts', 'synapse-collapsed', 'synapse-group', 'synapse-snoozed', 'synapse-done', 'synapse-archived', 'synapse-tidy', 'synapse-kept', 'synapse-queue', 'synapse-update-later', 'synapse-settled', 'synapse-inspector-tab', 'synapse-panel-width', 'synapse-panel-width-slim', 'synapse-new-kind', 'synapse-model-favs', 'synapse-notifs', 'synapse-notifs-hidden']);
const uiKey = (key) => UI_KEYS.has(key) || /^synapse-new-(model|effort|mode|account):[\w-]{1,40}$/.test(key) || /^synapse-brain-(kind|model:[\w-]{1,40})$/.test(key); // the New session screen's model, effort and permissions, per agent; a new Brain chat's agent and model
handle('workspace:load', () => readJSON(UI_STATE, {}));
handle('workspace:save', ({ key, value }) => {
  if (!uiKey(key) || typeof value !== 'string' || value.length > 768 * 1024) throw new Error('Invalid workspace preference.');
  writeJSON(UI_STATE, { ...readJSON(UI_STATE, {}), [key]: value });
});
handle('canvas', () => ensureCanvas());
// a file popped out of the panel: its own window with the same viewer and editor (public/file.mjs), one per file
const filePops = new Map();
handle('file:pop', async ({ path: p, cwd, mode, theme }) => {
  const file = String(p || '').slice(0, 4096);
  if (!file) throw new Error('Pick a file.');
  const open = filePops.get(file);
  if (open && !open.isDestroyed()) { open.show(); open.focus(); return; }
  const base = await ensureCanvas(), origin = new URL(base).origin, mb = win?.getBounds();
  const w = new BrowserWindow({
    width: 980, height: 820, minWidth: 420, minHeight: 300, title: path.basename(file),
    ...(mb ? { x: mb.x + 80, y: mb.y + 60 } : {}),
    ...(WIN ? {} : { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 13 } }),
    backgroundColor: theme === 'night' || (!theme && nativeTheme.shouldUseDarkColors) ? '#0B0B0B' : '#FFFFFF',
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  filePops.set(file, w);
  w.on('closed', () => { if (filePops.get(file) === w) filePops.delete(file); });
  // links leave for where Settings > Browser says; inside, only the viewer's own pages (a folder, Back)
  w.webContents.setWindowOpenHandler(({ url }) => { openChatLink(url); return { action: 'deny' }; });
  w.webContents.on('will-navigate', (e, url) => { const u = new URL(url); if (u.origin !== origin || u.pathname !== '/file') e.preventDefault(); });
  const q = new URLSearchParams({ path: file, cwd: String(cwd || ''), popped: '1', ...(WIN ? {} : { mac: '1' }), ...(['night', 'signal'].includes(theme) ? { theme } : {}), ...(['edit', 'preview'].includes(mode) ? { mode } : {}) });
  await w.loadURL(`${origin}/file?${q}`);
});
function setupIntegrations(dry) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, '..', 'install.mjs'), ...(dry ? ['--dry-run'] : [])], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', PATH: userPath() || process.env.PATH, SYNAPSE_HOME: DATA, ...(process.env.SYNAPSE_USER_HOME ? { HOME: process.env.SYNAPSE_USER_HOME } : {}) }, stdio: ['ignore', 'pipe', 'pipe'], // a test's home stays the home the agent CLIs write to
    });
    let report = '', errors = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('Agent setup timed out. Try again.')); }, 30000);
    child.stdout.on('data', (data) => { report += data; });
    child.stderr.on('data', (data) => { errors += data; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => { clearTimeout(timer); code === 0 ? resolve(report) : reject(new Error(errors || report || 'Agent setup failed.')); });
  });
}
// The installed app wires itself into the agent CLIs (MCP server, prompt hook, the synapse skill, the `synapse`
// launcher) on its first launch and again after each update, so nobody has to find "Set up" in Settings. Not from
// the DMG or Downloads (the paths would point into a volume that goes away) and not in dev or tests, unless
// SYNAPSE_AUTO_SETUP=1. It runs again when a new agent CLI shows up. The tunnel helper for the phone ships inside the app, so it needs nothing here.
async function autoSetup() {
  const forced = process.env.SYNAPSE_AUTO_SETUP === '1';
  if (!forced && (!app.isPackaged || process.env.SYNAPSE_HOME || (process.platform === 'darwin' && !app.isInApplicationsFolder()))) return;
  const version = app.getVersion();
  // also when an agent CLI turns up after the last setup (Codex installed a week after Synapse)
  const home = process.env.SYNAPSE_USER_HOME || os.homedir();
  const clis = ['.claude', '.gemini/antigravity-cli', '.cursor', '.copilot', '.config/amp', '.config/opencode'].map((d) => path.join(home, d))
    .concat(process.env.CODEX_HOME || path.join(home, '.codex')).filter((d) => fs.existsSync(d)).join(' ');
  if (!forced && seen().setup === version && (seen().setupClis ?? clis) === clis) return;
  try {
    const report = await setupIntegrations(false);
    writeJSON(SEEN, { ...seen(), setup: version, setupClis: clis });
    const added = report.split('\n').filter((l) => l.startsWith('added')).length;
    if (added) win?.webContents.send('setup:done', { report, added });
  } catch (e) { console.error('Agent setup:', e.message); }
}
handle('integrations:preview', () => setupIntegrations(true));
handle('integrations:install', () => setupIntegrations(false));
// ---------------------------------------------------------------- connectors (Settings > Connectors, connectors.mjs)
// The agents start the bridge with Synapse's own Node (the wrapper install.mjs writes), so it works with no Node installed.
function bridgeNode() {
  if (!process.versions.electron) return process.execPath;
  const node = path.join(DATA, 'bin', WIN ? 'synapse-node.cmd' : 'synapse-node');
  if (!fs.existsSync(node)) {
    fs.mkdirSync(path.dirname(node), { recursive: true });
    fs.writeFileSync(node, WIN ? `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" %*\r\n` : `#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec '${process.execPath.replace(/'/g, "'\\''")}' "$@"\n`, { mode: 0o755 });
  }
  return node;
}
const CONNECTORS = path.join(ROOT, '..', 'connectors.mjs'), BRIDGE = path.join(ROOT, '..', 'connector-bridge.mjs');
const CLAUDE_CLI = process.env.SYNAPSE_CLAUDE_CLI || 'claude'; // tests point this at a stand-in
let syncing = Promise.resolve('');
// write the connectors into the agents' configs, one sync at a time, in a child (the claude CLI calls take a moment)
function syncConnectors() {
  syncing = syncing.catch(() => '').then(() => new Promise((resolve) => {
    const child = spawn(process.execPath, [CONNECTORS, 'sync', bridgeNode(), BRIDGE, CLAUDE_CLI], { env: { ...cleanEnv(), ELECTRON_RUN_AS_NODE: '1', SYNAPSE_HOME: DATA }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
    const t = setTimeout(() => child.kill(), 60_000);
    child.on('close', () => { clearTimeout(t); resolve(out.trim()); });
    child.on('error', () => { clearTimeout(t); resolve(''); });
  }));
  return syncing;
}
function connectorsOut() {
  const inv = connectors.inventory();
  return {
    presets: connectors.PRESETS, agents: Object.keys(inv),
    connectors: connectors.list().map(connectors.view),
    // what the agents have set up themselves (not through Synapse), by server name
    others: Object.entries(inv).flatMap(([agent, servers]) => Object.entries(servers).filter(([n, e]) => !e.managed && n !== 'synapse').map(([name, e]) => ({ agent, name, how: e.how }))),
  };
}
// Sign in: a window of its own per connector (its own cookies, so a second account never sees the first one's login).
// Google refuses sign-in inside apps, so Gmail and Google services go to the browser, where you pick the account.
const signins = new Map();
async function connectorLogin(id, browser) {
  if (signins.has(id)) { signins.get(id).w?.focus(); throw new Error('Already signing in: finish it in the window.'); }
  const entry = { w: null }; signins.set(id, entry);
  const open = (url, c) => {
    if (browser || /(^|\.)google\.com$/.test(new URL(url).hostname)) return shell.openExternal(url);
    const w = entry.w = new BrowserWindow({ width: 560, height: 760, parent: win || undefined, title: `Connect ${c.label}`, autoHideMenuBar: true, webPreferences: { partition: `persist:connector-${c.id}`, sandbox: true, contextIsolation: true, nodeIntegration: false } });
    w.webContents.setWindowOpenHandler(({ url: u }) => { w.loadURL(u); return { action: 'deny' }; });
    w.loadURL(url);
    return new Promise((_, reject) => w.on('closed', () => reject(new Error('The sign-in window was closed.'))));
  };
  try { const r = await connectors.login(id, open); await syncConnectors(); return r; }
  finally { if (entry.w && !entry.w.isDestroyed()) entry.w.destroy(); signins.delete(id); win?.focus(); }
}
handle('connectors:list', () => connectorsOut());
// logos for Settings rows: a site's icon or a GitHub owner's picture (site-icons.mjs), as data URLs
let siteIcon = null;
handle('site-icon', ({ key }) => (siteIcon ||= createSiteIcons(app.getPath('userData')))(key));
handle('connectors:add', async (input) => { const c = connectors.add(input || {}); await syncConnectors(); return connectors.view(c); });
handle('connectors:update', async ({ id, patch }) => { const c = connectors.update(id, patch || {}); await syncConnectors(); return connectors.view(c); });
handle('connectors:remove', async ({ id }) => { connectors.remove(id); await syncConnectors(); return connectorsOut(); });
handle('connectors:login', ({ id, browser }) => connectorLogin(id, !!browser));
handle('connectors:adopt', async ({ agent, name }) => { const c = connectors.adopt(agent, name); await syncConnectors(); return connectors.view(c); });
handle('connectors:sync', () => syncConnectors());
handle('connectors:paste', async ({ text }) => { const added = connectors.addPasted(String(text || '').slice(0, 20000)); await syncConnectors(); return added.map(connectors.view); });
handle('plugins:market', ({ source }) => connectors.addMarketplace(source, CLAUDE_CLI, cleanEnv()));
handle('plugins:list', () => connectors.plugins());
// paths in the agents' configs follow the app (an update or a move): written again at each start
app.whenReady().then(() => setTimeout(() => { if (connectors.list().length) syncConnectors(); }, 4000));
handle('plugins:action', ({ action, id }) => connectors.pluginAction(action, id, CLAUDE_CLI, cleanEnv()));
handle('project:add', ({ path: p }) => addWorkspace(p));
// Right-click > Protect: agents in the folder only read and pull (hook.mjs, lib.mjs protectRule). The worktrees its repo
// has now are noted, so the ones made later (by agents following the rule) open in the sidebar by themselves.
handle('workspace:protect', ({ path: dir, on }) => {
  const c = config();
  if (!c.workspaces.includes(dir)) throw new Error('That folder is not in the sidebar.');
  c.protected = (c.protected || []).filter((p) => p !== dir);
  c.protectKnown ||= {};
  if (on) {
    c.protected.push(dir);
    try { c.protectKnown[dir] = listWorktrees(dir).map((w) => w.path); } catch { c.protectKnown[dir] = []; }
  } else delete c.protectKnown[dir];
  writeJSON(FILES.app, c);
  return { protected: c.protected };
});
function openNewWorktrees() {
  const c = config();
  for (const dir of c.protected || []) {
    let list = [];
    try { list = listWorktrees(dir).filter((w) => !w.bare && !w.missing); } catch { continue; }
    const known = new Set(c.protectKnown?.[dir] || []);
    for (const w of list.filter((x) => !known.has(x.path) && !c.workspaces.includes(x.path))) {
      try { addWorkspace(w.path); win?.webContents.send('worktree:opened', { path: w.path, branch: w.branch, from: dir }); } catch {}
    }
    const now = config();
    now.protectKnown = { ...now.protectKnown, [dir]: list.map((w) => w.path) };
    writeJSON(FILES.app, now);
  }
}
handle('project:create', ({ name }) => createWorkspace(name));
handle('project:clone', ({ url, name }) => cloneWorkspace(url, name));
handle('project:pick', () => pickFolder());
handle('project:library', () => library());
// folders anywhere in your home folder by name (Add workspace > Library search)
handle('project:find', ({ query } = {}) => {
  const open = new Set(config().workspaces);
  return findFolders(String(query || '').slice(0, 200), { limit: 20 }).map((f) => ({ ...f, added: open.has(f.path) }));
});
// chats from before Synapse (Claude Code, Codex): import links their session folders in, past lists them
handle('history:sources', () => chats.sources());
handle('history:import', ({ kind }) => { const out = chats.importChats(kind); chats.pastChats().catch(() => {}); return out; }); // index it now, so the list opens quick
handle('history:remove', ({ kind }) => chats.removeChats(kind));
handle('history:past', () => chats.pastChats());
// which Chrome profile each workspace's agents use: Chrome's profiles, and the choice for each folder asked about
handle('browser:list', ({ folders = [] } = {}) => ({
  profiles: browsers.chromeProfiles().map((p) => ({ dir: p.dir, name: p.name, email: p.email, claude: !!p.claude, codex: !!p.codex })),
  chosen: Object.fromEntries(folders.map((f) => [f, browsers.browserFor(f)?.dir || null])),
}));
handle('browser:set', ({ folder, dir }) => browsers.setBrowser(folder, dir || null));
handle('browser:open', ({ dir }) => { const p = browsers.chromeProfiles(dir)[0]; if (!p) throw new Error('that Chrome profile is gone'); browsers.openProfile(p); });
handle('project:rename', ({ key, name }) => {
  const all = projects();
  if (!all.some((p) => p.key === key)) throw new Error('workspace is no longer open');
  name = String(name ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 48);
  if (name && all.some((p) => p.key !== key && p.label.toLowerCase() === name.toLowerCase())) throw new Error('another workspace already has that name');
  return renameProject(key, name);
});
const settingsOut = (c) => ({ profiles: c.profiles, openAtLogin: loginOpen(), autoSymlink: !!c.autoSymlink, autoSendFork: !!c.autoSendFork, safeWorktreeDelete: c.safeWorktreeDelete !== false, openWith: c.openWith || 'new', showBrowser: c.showBrowser !== false, acp: c.acp === true, synapseBrowserOnly: c.synapseBrowserOnly !== false, linkOpen: c.linkOpen || 'default', browserAskSites: c.browserAskSites === true, notifyDone: c.notifyDone !== false, doneSound: DONE_SOUNDS.includes(c.doneSound) ? c.doneSound : 'bubbleTap', errorSound: c.errorSound !== false, talkPerHour: talkPerHour(), talkModel: talkModel(), look: c.look || {}, themes: c.themes || {}, shortcuts: Array.isArray(c.shortcuts) ? c.shortcuts : [], worktreeGc: cleanPolicy(c.worktreeGc), tidy: readTidy(), orchestrator: orchestratorOut(c), web: webOpts(c), defaultBrowser: isDefaultBrowser() });
// how agents are tidied (Done to Idle, Archived, ended): the GUI keeps it with its other preferences
const TIDY_DEFAULT = { idle: GC_DAY, archive: 3 * GC_DAY, close: 7 * GC_DAY };
const cleanTidy = (t = {}) => Object.fromEntries(Object.entries(TIDY_DEFAULT).map(([k, d]) => { const n = Number(t?.[k]); return [k, Number.isFinite(n) && n >= 0 && n <= 365 * GC_DAY ? n : d]; }));
function readTidy() { try { return cleanTidy(JSON.parse(readJSON(UI_STATE, {})['synapse-tidy'] || '{}')); } catch { return { ...TIDY_DEFAULT }; } }
handle('settings:get', () => settingsOut(config()));
handle('gc:preview', () => ({ ...gcPlan(), last: gcState().last, running: !!gcRunning }));
handle('gc:run', () => runGc());
// an agent finished a turn while Synapse was in the background (the renderer decides when): say so, with the
// start of its last reply; a click brings that session to the front
const lastReply = (pty) => {
  const id = agentsByPty()[pty]?.synapseId, a = id && listAgents().find((x) => x.id === id);
  if (!a) return '';
  const said = readAgentMessages(a, null, { tailBytes: 262144 }).messages.filter((m) => m.role === 'assistant' && !m.tool).at(-1)?.text || '';
  const t = said.replace(/\s+/g, ' ').trim();
  return t.length > 140 ? t.slice(0, 139) + '…' : t;
};
const DONE_SOUNDS = ['bubbleTap', 'perk', 'off']; // the renderer plays them (app/renderer/sounds.js), so notifications stay silent
handle('notify:done', ({ pty, title, took }) => {
  if (config().notifyDone === false || !Notification.isSupported() || process.env.SYNAPSE_SHOT) return false;
  const mins = Math.round(took / 60_000);
  let body = '';
  try { body = lastReply(pty); } catch {}
  const n = new Notification({ title: `${title} is done${mins >= 1 ? ` · ${mins} min` : ''}`, body: body || 'Its turn is over. Click to open it.', silent: true });
  n.on('click', () => { if (!win) return; win.show(); win.focus(); win.webContents.send('notify:open', pty); });
  n.show();
  return true;
});
handle('share:mode', ({ id, mode }) => changeShare(id, mode === 'talk' ? 'talk' : 'sync'));
handle('share:remove', ({ id }) => changeShare(id, 'remove'));
// the activity view: GitHub, commits and prompts over the last year; the first count reads every transcript, so it reports progress
const countActivity = () => collectActivity({ repos: config().workspaces, cacheFile: path.join(DATA, 'activity.json'), env: cleanEnv(), onProgress: (p) => win?.webContents.send('activity:progress', p) });
handle('activity:get', async () => {
  const a = await countActivity();
  // on the friends board: send this week's numbers whenever they are counted again
  if (config().board) acct().then((m) => m.account() && m.boardSend(lastWeek(a))).catch(() => {});
  return a;
});
// the friends board in the activity view; joining sends your last 7 days, leaving deletes them on the cloud
handle('board:get', async () => {
  const m = await acct();
  if (!m.account()) return { signedIn: false };
  return { signedIn: true, ...(await m.board()) };
});
handle('board:join', async () => {
  const m = await acct();
  const out = await m.boardSend(lastWeek(await countActivity()));
  const c = config(); c.board = true; writeJSON(FILES.app, c);
  return { signedIn: true, ...out };
});
handle('board:leave', async () => {
  const c = config(); c.board = false; writeJSON(FILES.app, c);
  return { signedIn: true, ...(await (await acct()).boardLeave()) };
});
handle('talk:usage', () => talkHistory('api/talks/usage'));
// how the terminals look (app/renderer/looks.js) and the user's own shortcuts (app/renderer/shortcuts.js): kept
// small and plain, since app.json is also edited by hand
const str = (v, n) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, '').slice(0, n) : '');
function cleanLook(l = {}) {
  const out = {};
  for (const k of ['theme', 'light', 'dark']) if (typeof l[k] === 'string' && /^[\w-]{1,40}$/.test(l[k])) out[k] = l[k];
  if (typeof l.font === 'string') out.font = str(l.font, 60);
  if (Number.isFinite(Number(l.fontSize))) out.fontSize = Math.min(28, Math.max(9, Number(l.fontSize)));
  if (Number.isFinite(Number(l.lineHeight))) out.lineHeight = Math.min(2, Math.max(1, Number(l.lineHeight)));
  if (['bar', 'block', 'underline'].includes(l.cursor)) out.cursor = l.cursor;
  if ('blink' in l) out.blink = !!l.blink;
  return out;
}
const SHORTCUT_ACTIONS = ['agent', 'run', 'type', 'command', 'theme'];
function cleanShortcuts(list) {
  if (!Array.isArray(list)) throw new Error('Shortcuts must be a list.');
  return list.slice(0, 100).filter((x) => x && SHORTCUT_ACTIONS.includes(x.action) && /^[a-z0-9+\[\];',./`\\=-]{1,40}$/.test(String(x.keys || '')))
    .map((x) => ({ keys: x.keys, action: x.action, ...Object.fromEntries(['kind', 'command', 'theme', 'cwd', 'text'].filter((k) => typeof x[k] === 'string' && x[k]).map((k) => [k, str(x[k], k === 'text' ? 4000 : 400)])) }));
}
handle('settings:set', (patch) => {
  const c = config();
  if (patch.profiles) {
    for (const [kind, profile] of Object.entries(patch.profiles)) {
      if (!Object.hasOwn(c.profiles, kind) || typeof profile.command !== 'string' || profile.command.length > 2048 || /\0/.test(profile.command) || (kind !== 'shell' && !profile.command.trim())) throw new Error('Enter a valid command for each agent.');
    }
    for (const [kind, profile] of Object.entries(patch.profiles)) c.profiles[kind] = { ...c.profiles[kind], command: profile.command.trim() };
  }
  if ('autoSymlink' in patch) c.autoSymlink = !!patch.autoSymlink;
  if ('autoSendFork' in patch) c.autoSendFork = !!patch.autoSendFork;
  if ('showBrowser' in patch) c.showBrowser = !!patch.showBrowser;
  if ('acp' in patch) c.acp = !!patch.acp;
  if (patch.web && typeof patch.web === 'object') { c.web = webOpts({ web: { ...(c.web || {}), ...patch.web } }); }
  if ('browserAskSites' in patch) c.browserAskSites = !!patch.browserAskSites;
  if ('synapseBrowserOnly' in patch) c.synapseBrowserOnly = !!patch.synapseBrowserOnly;
  if ('linkOpen' in patch) { if (!validTarget(patch.linkOpen)) throw new Error('Pick where links open from the list.'); c.linkOpen = patch.linkOpen; }
  if ('safeWorktreeDelete' in patch) c.safeWorktreeDelete = !!patch.safeWorktreeDelete;
  // what a new worktree or workspace opens with: a shell, or one of the agents (a profile)
  if ('openWith' in patch) c.openWith = patch.openWith === 'new' || (typeof patch.openWith === 'string' && Object.hasOwn(c.profiles || {}, patch.openWith)) ? patch.openWith : 'new';
  if ('notifyDone' in patch) c.notifyDone = !!patch.notifyDone;
  if ('doneSound' in patch) c.doneSound = DONE_SOUNDS.includes(patch.doneSound) ? patch.doneSound : 'bubbleTap';
  if ('errorSound' in patch) c.errorSound = !!patch.errorSound;
  if ('openAtLogin' in patch) setLoginOpen(patch.openAtLogin);
  if ('talkPerHour' in patch) c.talkPerHour = clampPerHour(patch.talkPerHour);
  if ('look' in patch) c.look = cleanLook(patch.look);
  if ('shortcuts' in patch) c.shortcuts = cleanShortcuts(patch.shortcuts);
  if ('worktreeGc' in patch) c.worktreeGc = cleanPolicy({ ...cleanPolicy(c.worktreeGc), ...patch.worktreeGc });
  if ('tidy' in patch) writeJSON(UI_STATE, { ...readJSON(UI_STATE, {}), 'synapse-tidy': JSON.stringify(cleanTidy(patch.tidy)) });
  if ('orchestrator' in patch) c.orchestrator = { on: !!patch.orchestrator?.on, kind: typeof patch.orchestrator?.kind === 'string' && Object.hasOwn(c.profiles || {}, patch.orchestrator.kind) && patch.orchestrator.kind !== 'shell' ? patch.orchestrator.kind : orchestratorOut(c).kind };
  if ('talkModel' in patch) c.talkModel = ['opus', 'sonnet', 'haiku'].includes(patch.talkModel) ? patch.talkModel : 'agent';
  writeJSON(FILES.app, c);
  if ('autoSymlink' in patch && c.autoSymlink) scanLibrary(true);
  if ('worktreeGc' in patch) scheduleGc();
  if (patch.web) web.applySettings();
  return settingsOut(c);
});
// from: a folder whose current commit the new branch starts at (a fork into its own worktree starts where its parent is)
handle('worktree:add', ({ repo, name, base, from }) => addWorktree(repo, name, typeof from === 'string' && from ? git(from, ['rev-parse', 'HEAD']) : base));
handle('worktree:board', ({ repo }) => worktreeBoard(repo));
handle('worktree:merged', ({ force } = {}) => mergedWorktrees(!!force));
// keep working on a merged worktree: its merged mark goes until the branch moves again (new commits, merged again)
handle('worktree:keep', ({ path: dir, keep }) => {
  const c = config(), m = mergedCache.data[dir];
  c.worktreeKeep = { ...(c.worktreeKeep || {}) };
  if (keep && m) c.worktreeKeep[dir] = m.head; else delete c.worktreeKeep[dir];
  writeJSON(FILES.app, c);
  if (m) m.kept = !!keep;
  return mergedCache.data;
});
handle('worktree:settings', ({ repo, patch }) => (patch ? wtSaveSettings(repo, patch) : wtSettings(repo)));
handle('worktree:loss', async ({ repo, dir }) => ({ ...(await lossReport(repo, dir)), blocked: gcBlocked(dir), agents: agentsIn(dir) }));
handle('worktree:catchup', async ({ repo, dir }) => { const why = gcBlocked(dir); if (why) throw new Error(`Not now: ${why}.`); return catchUp(dir, await baseRef(repo)); });
// a new worktree made ready to run, its steps told as they go (worktree:setup-step)
handle('worktree:setup', async ({ repo, dir, choose }) => {
  const branch = git(dir, ['branch', '--show-current']);
  return setupWorktree({ repo, dir, branch, settings: wtSettings(repo), registry: WT_PORTS, choose: choose || {},
    onStep: (steps) => win?.webContents.send('worktree:setup-step', { dir, steps }) });
});
handle('worktree:remove', ({ repo, dir, force }) => removeWorktree(repo, dir, force));
handle('project:order', ({ keys }) => { const c = config(); c.projectOrder = keys.filter((k) => typeof k === 'string'); writeJSON(FILES.app, c); });
// a workspace's worktrees show in the order their folders sit in app.json: deal the dragged order into the same places
handle('worktree:order', ({ paths }) => {
  const c = config(), moved = paths.filter((w) => c.workspaces.includes(w));
  c.workspaces.map((w, i) => moved.includes(w) ? i : -1).filter((i) => i >= 0).forEach((i, k) => { c.workspaces[i] = moved[k]; });
  writeJSON(FILES.app, c);
});
handle('project:remove', ({ path: p }) => { const c = config(); c.workspaces = c.workspaces.filter((w) => w !== p); writeJSON(FILES.app, c); });
// how many uncommitted changes a folder has (0 when it is not a repo); the renderer asks before anything destructive
// a workspace or worktree folder in Finder (Explorer on Windows): the folder itself opens
// files to attach to a prompt: their paths go into the message, which Claude Code and Codex both read
// Pasting into the GUI composer: a web page cannot see where a pasted or dropped file lives, so the app reads the
// clipboard itself. Copied files give their paths; an image (a screenshot) is saved and gives the saved file's path.
const PASTES = path.join(DATA, 'pastes');
const stampName = (ext) => `paste-${new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}-${Math.random().toString(36).slice(2, 6)}.${ext}`;
// Electron 44's clipboard is the async W3C one: read() gives items, each with MIME types and raw OS formats.
const RAW = (format) => `electron application/osclipboard;format="${format}"`;
const blobOf = async (item, type) => item.types.includes(type) ? Buffer.from(await (await item.getType(type)).arrayBuffer()) : null;
export async function clipboardFiles(items) {
  const out = [];
  for (const item of items) {
    const names = await blobOf(item, RAW('NSFilenamesPboardType')); // every file copied in Finder
    if (names) for (const m of names.toString('utf8').matchAll(/<string>([^<]+)<\/string>/g)) out.push(m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&apos;/g, "'").replace(/&quot;/g, '"'));
    const wide = !names && await blobOf(item, RAW('FileNameW')); // Explorer
    if (wide) out.push(...wide.toString('ucs2').split('\0').filter(Boolean));
    const uris = !out.length && await blobOf(item, 'text/uri-list');
    if (uris) for (const line of uris.toString('utf8').split(/\r?\n/)) if (line.startsWith('file://')) try { out.push(fileURLToPath(line.trim())); } catch {}
  }
  return [...new Set(out)].filter((p) => path.isAbsolute(p) && fs.existsSync(p));
}
handle('clipboard:files', async () => {
  const items = await clipboard.read();
  const files = await clipboardFiles(items);
  if (files.length) return { paths: files };
  for (const item of items) {
    const png = await blobOf(item, 'image/png');
    if (!png?.length) continue;
    fs.mkdirSync(PASTES, { recursive: true });
    const file = path.join(PASTES, stampName('png'));
    fs.writeFileSync(file, png);
    return { paths: [file], saved: true };
  }
  return { paths: [] };
});
// a file dropped on the GUI composer arrives as bytes; keep a copy where the agent can read it
handle('files:save', ({ name, data }) => {
  const bytes = Buffer.from(String(data || ''), 'base64');
  if (!bytes.length || bytes.length > 50 * 1024 * 1024) throw new Error('Files up to 50 MB can be dropped here.');
  const clean = String(name || '').replace(/[^\w.@-]+/g, '-').replace(/^[-.]+/, '').slice(-80);
  const ext = (clean.match(/\.([\w]{1,8})$/) || [])[1] || 'bin';
  fs.mkdirSync(PASTES, { recursive: true });
  const file = path.join(PASTES, clean ? `${stampName(ext).replace(/\.\w+$/, '')}-${clean}` : stampName(ext));
  fs.writeFileSync(file, bytes);
  return { path: file };
});
handle('git:changes', async ({ dir }) => changesAsync(String(dir)));
handle('git:commit', async ({ dir, message }) => commitAll(String(dir), message));
handle('git:push', async ({ dir }) => pushBranch(String(dir)));
handle('git:pr', async ({ dir }) => { const r = await pullRequest(String(dir)); if (/^https:\/\/github\.com\//.test(r.url)) shell.openExternal(r.url); return r; });
handle('files:pick', async ({ cwd } = {}) => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'], buttonLabel: 'Attach',
    defaultPath: typeof cwd === 'string' && fs.existsSync(cwd) ? cwd : undefined });
  return r.canceled ? [] : r.filePaths;
});
handle('folder:reveal', async ({ dir }) => {
  if (typeof dir !== 'string' || !fs.existsSync(dir)) throw new Error('That folder no longer exists.');
  const err = await shell.openPath(dir);
  if (err) throw new Error(err);
});
handle('git:dirty', ({ cwd }) => { try { return git(cwd, ['status', '--porcelain']).split('\n').filter(Boolean).length; } catch { return 0; } });
// which of the paths a terminal shows exist ("src/x.ts:12", "~/notes.md", "/abs/dir"), resolved against the session's folder
handle('files:exists', ({ cwd, paths }) => Object.fromEntries((Array.isArray(paths) ? paths : []).slice(0, 200).map((raw) => {
  let p = String(raw).replace(/^file:\/\//, '').replace(/(#L\d+(-L?\d+)?|:\d+(:\d+)?(-\d+)?)$/, '');
  if (p === '~' || p.startsWith('~/')) p = path.join(os.homedir(), p.slice(1));
  try { fs.statSync(path.resolve(cwd || os.homedir(), p)); return [raw, true]; } catch { return [raw, false]; }
})));
// end an agent the app did not start; only pids Synapse knows as agents, never anything else
handle('agent:kill', ({ pid }) => {
  pid = Number(pid);
  if (!listAgents().some((a) => a.pid === pid)) throw new Error('that is not a running agent');
  process.kill(pid, 'SIGTERM');
});
// a tab renamed in the sidebar renames the Synapse agent in its pty, so the node view shows the same name
handle('agent:rename', ({ pty, name }) => {
  const t = ptys.get(pty);
  const a = t && listAgents().find((x) => hostOf(x) === t.pid);
  if (!a) return null;
  return renameAgent(a, name);
});
handle('worktree:list', ({ repo }) => {
  const c = config();
  return listChoices(repo).map(w => ({ ...w, label: c.worktreeNames?.[w.path] || w.name, added: c.workspaces.includes(w.path) }));
});
handle('worktree:open', ({ repo, choice }) => addWorkspace(openWorktree(repo, choice, path.join(DATA, 'worktrees'))));
handle('worktree:base', ({ repo }) => { try { return defaultBase(repo); } catch { return ''; } });
handle('worktree:fetch', async ({ repo }) => { await fetchBranches(repo); });
handle('worktree:prs', async ({ repo, choices }) => {
  const { pulls, error } = await pullRequests(repo);
  return { statuses: choices.map(w => choicePullRequest(repo, w, pulls)), error };
});
handle('worktree:rename', ({ path: dir, name }) => {
  const c = config();
  if (!c.workspaces.includes(dir)) throw new Error('worktree is no longer open');
  name = String(name ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 48);
  c.worktreeNames ||= {};
  if (name) c.worktreeNames[dir] = name; else delete c.worktreeNames[dir];
  writeJSON(FILES.app, c);
  return { path: dir, name: name || path.basename(dir) };
});
handle('synapse', ({ args, as }) => execFileSync(process.execPath, [path.join(ROOT, '..', 'cli.mjs'), ...args], { encoding: 'utf8', env: { ...cleanEnv(), ELECTRON_RUN_AS_NODE: '1', SYNAPSE_AGENT: as || '' }, timeout: 8000 }));
handle('linked', ({ a, b }) => linked(readJSON(FILES.edges, []), a, b));
handle('account:get', async () => { if (FAKE) return readJSON(FAKE, {}).account || null; const a = await acct().catch(() => null); return a?.account()?.user || null; });
handle('account:skipped', () => !!config().skipLogin || !!process.env.SYNAPSE_DEMO);
// the first-run onboarding: on a new install only (SYNAPSE_ONBOARDING=1 shows it every run, for trying it out);
// settings can replay it at any time
handle('onboarding:get', () => ({ show: process.env.SYNAPSE_ONBOARDING === '1' || (FIRST_RUN && !seen().onboarding && !process.env.SYNAPSE_SHOT) }));
handle('onboarding:done', () => { markSeen('onboarding'); });
handle('account:skip', () => { const c = config(); c.skipLogin = true; writeJSON(FILES.app, c); });
handle('account:signup', async (b) => { const a = await acct(); const r = await a.signup({ ...b, label: DEVICE_LABEL }); await accountChanged(); return r?.user || a.account()?.user; });
handle('account:login', async (b) => { const a = await acct(); const r = await a.login({ ...b, label: DEVICE_LABEL }); await accountChanged(); return r?.user || a.account()?.user; });
handle('account:logout', async () => { const a = await acct(); device?.stop(); await a.logout(); await accountChanged(); });
handle('account:providers', async () => (await acct()).providers());
handle('account:device', ({ provider }) => deviceSignIn(provider));
handle('account:device-cancel', () => { device?.stop(); });
handle('account:me', async () => (await acct()).me());
handle('account:update', async (patch) => { const a = await acct(); const r = await a.updateMe(patch); await accountChanged(); return r; });
handle('account:password', async (b) => (await acct()).changePassword(b));
handle('account:forgot', async ({ email }) => (await acct()).forgot(email));
handle('account:resend', async () => (await acct()).resendVerification());
handle('account:web', async ({ path: p }) => { if (!String(p || '').startsWith('/')) throw new Error('bad path'); shell.openExternal((await acct()).cloudUrl().replace(/\/+$/, '') + p); });
handle('people:list', async () => (FAKE ? { trusted: fake().people || [] } : (await acct()).trusted()));
handle('people:add', async ({ who }) => { const out = await (await acct()).trust(who); pollRequests(); return out; });
// someone added me: trust them back, or ignore them (the cloud remembers and stops asking)
handle('trust:back', async ({ id, handle: h }) => {
  if (!h) throw new Error('this person has no handle yet, try again in a moment');
  let out = null;
  if (FAKE) { const f = fake(), p = f.incomingTrust.find((x) => x.id === id || x.handle === h); f.incomingTrust = f.incomingTrust.filter((x) => x !== p); (f.people ||= []).push({ id: `p-${id}`, handle: h, name: p?.name || h, trustsYou: true }); writeJSON(FAKE, f); }
  else out = await (await acct()).trust(h);
  await pollRequests();
  return out;
});
handle('trust:ignore', async ({ id }) => {
  if (!id) throw new Error('still loading this person, try again in a moment');
  if (FAKE) { const f = fake(); f.incomingTrust = f.incomingTrust.filter((x) => x.id !== id); (f.dismissed ||= []).push(id); writeJSON(FAKE, f); }
  else await (await acct()).dismissTrust(id);
  await pollRequests();
});
handle('people:remove', async ({ id }) => (await acct()).untrust(id));
handle('requests:list', () => feed);
handle('requests:agents', () => localAgentList());
// ⌘S: the agent in this terminal, cleared, with its transcript archived losslessly in place of the original
// (saved.mjs). Save shows what will happen; Clear sends the agent's clear command, leaves a digest in its prompt,
// then archives the old transcript, which no longer changes.
const saving = new Map(); // pty -> { agent, id } between the sheet and Clear
const CLEAR = { claude: '/clear', codex: '/new' }; // how each agent starts over in the same terminal
handle('session:save', ({ pty: id }) => {
  const host = ptys.get(id)?.pid, a = host && discovery.agents.find((x) => hostOf(x) === host);
  if (!a) throw new Error('No agent runs in this terminal yet.');
  const p = saved.prepare(a);
  saving.set(id, { agent: a, id: p.id });
  return { ...p, name: a.name, kind: a.kind, clears: CLEAR[a.kind] || null };
});
handle('session:clear', async ({ pty: id, note }) => {
  const t = ptys.get(id), s = saving.get(id);
  if (!t || !s || !CLEAR[s.agent.kind]) throw new Error('Press ⌘S again: this agent cannot be cleared from here.');
  saving.delete(id);
  const text = typeof note === 'string' ? note.trim().slice(0, 4000) : '';
  // the digest goes in once the agent has redrawn after clearing (quiet for a moment), after a few seconds at the latest
  const settled = new Promise((done) => {
    let quiet = null;
    const go = () => { clearTimeout(quiet); clearTimeout(cap); sub.dispose(); if (text && ptys.get(id) === t) t.p.write(`\x1b[200~${text}\x1b[201~`); done(); };
    const sub = t.p.onData(() => { clearTimeout(quiet); quiet = setTimeout(go, 900); });
    const cap = setTimeout(go, 6000);
    quiet = setTimeout(go, 2000);
  });
  submit(id, CLEAR[s.agent.kind]);
  await settled;
  return saved.archive(s.agent, s.id);
});
handle('saved:list', () => saved.list());
// friends' agents shared with this machine, and which of my agents each one is shared with (read, or read and ask)
handle('friends:agents', () => {
  const edges = readJSON(FILES.edges, []);
  return listAgents().filter((a) => a.remote).map((a) => ({
    id: a.id, name: a.name, kind: a.kind, status: a.status, owner: a.remote.owner, handle: a.remote.handle || null, project: a.remote.project || '',
    ask: `${a.name}@${a.remote.handle || a.remote.owner}`,
    receivers: edges.filter((e) => e.mirrored && e.from === a.id).map((e) => ({ id: e.to, mode: e.mode === 'talk' ? 'talk' : 'sync' })),
  }));
});
// accept and deny answer the cloud, then poll at once so the circle changes without waiting for the next tick
async function decide(id, fn, extra = {}) {
  if (FAKE) {
    const f = fake(), r = f.incoming.find((x) => x.id === id);
    if (r) { f.incoming = f.incoming.filter((x) => x !== r); if (fn === 'accept') { f.links.push({ direction: 'out', owner: r.from?.name || r.from?.handle, agent: r.agent, local: { id: 'local', name: 'local' }, edgeId: `fake-${id}` }); (f.accepted ||= []).push({ id, ...extra }); } writeJSON(FAKE, f); }
  }
  await pollRequests();
}
// talk: let their agent ask the shared agents questions too (the accept popover's checkbox, ticked by default)
// Share: the open agent goes to a trusted person as an offer; they pick which of their agents receives it
handle('share:offer', async ({ to, agent, mode }) => {
  const a = listAgents().find((x) => x.id === agent && !x.remote);
  if (!a) throw new Error('open the agent you want to share first');
  let out;
  if (FAKE) {
    const f = fake(), p = (f.people || []).find((x) => x.handle === to || x.id === to);
    out = { id: `o-${Date.now()}`, kind: 'offer', mode: mode === 'talk' ? 'talk' : 'sync', status: 'pending', to: { handle: p?.handle || to, name: p?.name || to }, agent: { id: a.id, name: a.name, kind: a.kind } };
    f.outgoing = [out, ...(f.outgoing || [])];
    writeJSON(FAKE, f);
  } else out = await (await acct()).sendOffer({ to, agent: a, mode });
  await pollRequests();
  return out;
});
// a whole workspace to a trusted person, read only: every agent in it, now and later
handle('share:workspace', async ({ to, folder }) => {
  if (FAKE) {
    const f = fake(), p = (f.people || []).find((x) => x.handle === to || x.id === to), name = path.basename(String(folder || 'workspace'));
    const out = { id: `w-${Date.now()}`, kind: 'offer', mode: 'sync', status: 'pending', to: { handle: p?.handle || to, name: p?.name || to }, agent: { id: `ws-${name}`, name: `${name} (whole workspace)`, kind: 'workspace' } };
    f.outgoing = [out, ...(f.outgoing || [])];
    writeJSON(FAKE, f);
    await pollRequests();
    return out;
  }
  const out = await (await acct()).shareWorkspace({ to, folder });
  await pollRequests();
  return out;
});
handle('share:stopWorkspace', async ({ machineId, key }) => {
  let out;
  if (FAKE) { const f = fake(); out = { stopped: (f.workspaces || []).find((w) => w.key === key)?.label }; f.workspaces = (f.workspaces || []).filter((w) => !(w.machineId === machineId && w.key === key)); writeJSON(FAKE, f); }
  else out = stopWorkspace(machineId, key);
  await pollRequests();
  return out;
});
// ask a trusted person for one of their agents: it comes into my agent `agent` once they accept and pick one
handle('requests:ask', async ({ to, agent, target, note }) => {
  const a = listAgents().find((x) => x.id === agent && !x.remote);
  if (!a) throw new Error('pick which of your agents should receive it');
  let out;
  if (FAKE) {
    const f = fake(), p = (f.people || []).find((x) => x.handle === to || x.id === to);
    out = { id: `a-${Date.now()}`, kind: 'ask', status: 'pending', to: { handle: p?.handle || to, name: p?.name || to }, agent: { id: a.id, name: a.name, kind: a.kind }, target: target || null, note: note || null };
    f.outgoing = [out, ...(f.outgoing || [])];
    writeJSON(FAKE, f);
  } else out = await (await acct()).sendRequest({ to, agent: a, target: String(target || '').trim() || undefined, note: String(note || '').trim() || undefined });
  await pollRequests();
  return out;
});
// an offer to me: it goes into the agent of mine picked here
handle('requests:acceptOffer', async ({ id, receiver }) => {
  if (FAKE) {
    const f = fake(), r = f.incoming.find((x) => x.id === id), mine = listAgents().find((x) => x.id === receiver);
    if (r) { f.incoming = f.incoming.filter((x) => x !== r); f.links.push({ direction: 'in', owner: r.from?.name, handle: r.from?.handle, mode: r.mode || 'sync', agent: r.agent, local: { id: receiver, name: mine?.name || receiver }, edgeId: `fake-${id}` }); (f.accepted ||= []).push({ id, receiver }); writeJSON(FAKE, f); }
  } else await (await acct()).acceptOffer(id, receiver);
  await pollRequests();
});
handle('requests:accept', async ({ id, agents, talk = true }) => { const out = FAKE ? null : await (await acct()).accept(id, agents, { talk: !!talk }); await decide(id, 'accept', { agents, talk: !!talk }); return out; });
// a friend's agent asked one of mine over a read-only share: Allow switches that share to talk, Not now waits a day
handle('talkreq:allow', ({ id }) => { const out = allowTalkRequest(id); win?.webContents.send('state', state()); return out; });
handle('talkreq:dismiss', ({ id }) => { const out = dismissTalkRequest(id); win?.webContents.send('state', state()); return out; });
handle('requests:deny', async ({ id }) => { const out = FAKE ? null : await (await acct()).deny(id); await decide(id, 'deny'); return out; });
handle('requests:cancel', async ({ id }) => { const out = await (await acct()).cancel(id); await pollRequests(); return out; });
handle('update:get', () => ({ ...updater.state, enabled: UPDATES }));
handle('update:check', async () => ({ ...(await updater.check()), enabled: UPDATES }));
handle('update:install', () => { if (updater.install({ relaunch: true, open: UPDATE_OPEN })) { for (const w of BrowserWindow.getAllWindows()) w.hide(); setTimeout(() => app.quit(), 50); } }); // gone at once; the new version opens in a moment
handle('update:download', () => { const u = updater.state.dmg; if (u) shell.openExternal(u); });
handle('talks:list', () => talkHistory());
handle('links', async () => (FAKE ? fake().links : (await acct()).externalLinks()));
// a collapsed child shares with its parent on demand: the parent can read it, nothing is pushed into its prompt
handle('fork:link', ({ child, parent }) => {
  const agents = listAgents(), from = agents.find((a) => a.id === child), to = agents.find((a) => a.id === parent);
  if (!from || !to) throw new Error('that agent is gone');
  return createEdge(from, to, { onDemand: true }).created;
});
