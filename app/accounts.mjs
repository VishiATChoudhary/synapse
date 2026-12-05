// Stacked agent accounts (Settings > Accounts). Claude Code and Codex can each be signed in to more than one
// subscription: every extra login lives in its own config folder (CLAUDE_CONFIG_DIR, CODEX_HOME) under
// <data>/accounts, which links everything else back to the usual ~/.claude or ~/.codex (sessions, transcripts,
// settings, hooks, plugins, history), so only the login differs and Synapse still sees every session.
// New sessions start on the first account in the stack that has not hit its usage limit; when a session hits one
// (limitIn reads it from the transcript), the app marks that account until it resets and moves the conversation
// to the next account (main.mjs watchLimits, renderer accountLimit).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

export const KINDS = { claude: { label: 'Claude Code', env: 'CLAUDE_CONFIG_DIR' }, codex: { label: 'Codex', env: 'CODEX_HOME' } };
// what stays per account: the login itself. Claude keeps it in the Keychain (named after the folder) on a Mac and in
// .credentials.json elsewhere, its account and onboarding in .claude.json; Codex in auth.json
const OWN = { claude: new Set(['.credentials.json', '.claude.json', '.synapse-account.json']), codex: new Set(['auth.json', '.synapse-account.json']) };
const HOUR = 3_600_000;

export function createAccounts({ dataDir, homes = {}, run = spawn, now = Date.now, win = process.platform === 'win32', baseEnv = () => process.env, cli = (kind) => kind }) {
  const file = path.join(dataDir, 'accounts.json');
  const root = path.join(dataDir, 'accounts');
  const home = (kind) => homes[kind] || (kind === 'claude' ? process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude') : process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  // Claude's global config sits beside ~/.claude unless CLAUDE_CONFIG_DIR moves both
  const claudeGlobal = () => (homes.claude || process.env.CLAUDE_CONFIG_DIR ? path.join(home('claude'), '.claude.json') : path.join(os.homedir(), '.claude.json'));
  const read = () => { try { const d = JSON.parse(fs.readFileSync(file, 'utf8')); return d && typeof d === 'object' ? d : {}; } catch { return {}; } };
  const write = (d) => { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(file, JSON.stringify(d, null, 2)); };
  const checkKind = (kind) => { if (!KINDS[kind]) throw new Error('Accounts can be stacked for Claude Code and Codex.'); };
  // the stack of one agent: the usual login ('default') plus the added ones, in the order new sessions try them
  function stack(d, kind) {
    const k = d[kind] ||= { order: ['default'], accounts: {} };
    k.accounts ||= {};
    k.accounts.default ||= { id: 'default' };
    k.order = [...new Set([...(k.order || []), ...Object.keys(k.accounts)])].filter((id) => k.accounts[id]);
    return k;
  }
  const dirOf = (kind, id) => (id === 'default' ? null : path.join(root, `${kind}-${id}`));

  // link the shared parts of the usual folder into an account's folder; run before every start, so a file or folder
  // the agent made since (a new plugins dir) is shared too. Never touches what the account keeps for itself.
  function linkShared(kind, dir) {
    const src = home(kind);
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(src, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      if (OWN[kind].has(name)) continue;
      const to = path.join(dir, name), from = path.join(src, name);
      try { fs.lstatSync(to); continue; } catch {} // already there: linked before, or the account's own
      try {
        const isDir = fs.statSync(from).isDirectory();
        if (win && !isDir) fs.copyFileSync(from, to); // file symlinks need admin rights on Windows
        else fs.symlinkSync(from, to, win ? 'junction' : isDir ? 'dir' : 'file');
      } catch {}
    }
    if (kind === 'claude') seedClaudeConfig(dir);
  }
  // an account's .claude.json starts as a copy of the usual one without its login (so no onboarding, trusted folders
  // and MCP servers stay), and keeps getting the usual one's MCP servers, which connectors add there
  function seedClaudeConfig(dir) {
    const own = path.join(dir, '.claude.json');
    let main = {}; try { main = JSON.parse(fs.readFileSync(claudeGlobal(), 'utf8')); } catch {}
    let cur = null; try { cur = JSON.parse(fs.readFileSync(own, 'utf8')); } catch {}
    if (!cur) {
      const { oauthAccount, userID, primaryApiKey, customApiKeyResponses, ...rest } = main;
      fs.writeFileSync(own, JSON.stringify(rest, null, 2), { mode: 0o600 });
      return;
    }
    if (main.mcpServers && JSON.stringify(cur.mcpServers || {}) !== JSON.stringify(main.mcpServers)) {
      cur.mcpServers = main.mcpServers;
      fs.writeFileSync(own, JSON.stringify(cur, null, 2), { mode: 0o600 });
    }
  }

  // who an account is signed in as (Claude: `claude auth status`; Codex: the email in auth.json's id token)
  function who(kind, id) {
    const dir = dirOf(kind, id);
    if (kind === 'codex') {
      try {
        const a = JSON.parse(fs.readFileSync(path.join(dir || home('codex'), 'auth.json'), 'utf8'));
        const tok = a?.tokens?.id_token;
        const claims = tok ? JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString('utf8')) : {};
        const email = claims.email || claims['https://api.openai.com/profile']?.email || '';
        return Promise.resolve({ loggedIn: !!(a?.tokens || a?.OPENAI_API_KEY), email, plan: claims['https://api.openai.com/auth']?.chatgpt_plan_type || '' });
      } catch { return Promise.resolve({ loggedIn: false, email: '' }); }
    }
    return new Promise((resolve) => {
      let out = '';
      const env = { ...baseEnv(), ...(dir ? { CLAUDE_CONFIG_DIR: dir } : {}) };
      let p; try { p = run(cli('claude'), ['auth', 'status', '--json'], { env, stdio: ['ignore', 'pipe', 'ignore'], shell: win }); } catch { return resolve({ loggedIn: false, email: '' }); }
      const t = setTimeout(() => p.kill(), 15_000);
      p.stdout?.on('data', (d) => { out += d; });
      p.on('error', () => { clearTimeout(t); resolve({ loggedIn: false, email: '' }); });
      p.on('close', () => {
        clearTimeout(t);
        try { const s = JSON.parse(out); resolve({ loggedIn: !!s.loggedIn, email: s.email || '', plan: s.subscriptionType || '' }); } catch { resolve({ loggedIn: false, email: '' }); }
      });
    });
  }

  // the stacks for Settings: each account, who it is, and whether it is resting until its limit resets
  async function list({ fresh = false } = {}) {
    const d = read(), out = {};
    for (const kind of Object.keys(KINDS)) {
      const k = stack(d, kind);
      out[kind] = { label: KINDS[kind].label, accounts: [] };
      for (const id of k.order) {
        const a = k.accounts[id];
        if (fresh || a.email === undefined) Object.assign(a, await who(kind, id).then((w) => ({ email: w.email, loggedIn: w.loggedIn, plan: w.plan || '' })));
        out[kind].accounts.push({ id, email: a.email || '', loggedIn: a.loggedIn !== false, plan: a.plan || '', limitedUntil: a.limitedUntil > now() ? a.limitedUntil : 0, usual: id === 'default' });
      }
    }
    out.auto = d.auto !== false;
    write(d);
    return out;
  }

  // the account a new session starts on: the first one in the stack not resting; when all are, the one free soonest
  function pick(kind, skip = []) {
    if (!KINDS[kind]) return null;
    const d = read(), k = stack(d, kind), t = now();
    const ready = k.order.filter((id) => !skip.includes(id) && k.accounts[id].loggedIn !== false);
    const free = ready.find((id) => !(k.accounts[id].limitedUntil > t));
    if (free) return free;
    if (skip.length) return null; // moving off a limited account: only to one that has room
    return [...ready].sort((a, b) => (k.accounts[a].limitedUntil || 0) - (k.accounts[b].limitedUntil || 0))[0] || 'default';
  }
  // the env a session needs to run as an account (none for the usual login)
  function envFor(kind, id) {
    if (!KINDS[kind] || !id || id === 'default') return {};
    const dir = dirOf(kind, id);
    if (!fs.existsSync(dir)) return {};
    try { linkShared(kind, dir); } catch {}
    return { [KINDS[kind].env]: dir };
  }
  function label(kind, id) {
    const a = read()[kind]?.accounts?.[id];
    return a?.email || (id === 'default' ? 'your usual login' : 'another account');
  }

  // a session hit its limit: rest the account until it resets, and say where the conversation can go next
  function limited(kind, id, resetAt) {
    checkKind(kind);
    const d = read(), k = stack(d, kind);
    if (!k.accounts[id]) return { next: null };
    k.accounts[id].limitedUntil = resetAt && resetAt > now() ? resetAt : now() + 5 * HOUR;
    write(d);
    const next = pick(kind, [id]);
    return { until: k.accounts[id].limitedUntil, next, auto: d.auto !== false };
  }
  function clearLimit(kind, id) { const d = read(), k = stack(d, kind); if (k.accounts[id]) { delete k.accounts[id].limitedUntil; write(d); } }

  // add an account: make its folder and run the agent's own sign-in, which opens the browser. Resolves with the
  // account once signed in; a sign-in that fails or is cancelled leaves nothing behind.
  const logins = new Map();
  function add(kind, { onUrl = () => {} } = {}) {
    checkKind(kind);
    const id = Math.random().toString(36).slice(2, 8), dir = dirOf(kind, id);
    linkShared(kind, dir);
    const env = { ...baseEnv(), [KINDS[kind].env]: dir };
    const cmd = cli(kind), args = kind === 'claude' ? ['auth', 'login'] : ['login'];
    const p = run(cmd, args, { env, stdio: ['pipe', 'pipe', 'pipe'], shell: win });
    let out = '', sentUrl = false;
    const done = new Promise((resolve, reject) => {
      const seen = (d) => {
        out += d;
        const url = /https:\/\/\S+/.exec(out.replace(/\x1b\[[0-9;]*m/g, ''))?.[0];
        if (url && !sentUrl) { sentUrl = true; onUrl(url); }
      };
      p.stdout?.on('data', seen); p.stderr?.on('data', seen);
      p.on('error', (e) => { logins.delete(id); fs.rmSync(dir, { recursive: true, force: true }); reject(new Error(`Could not run ${cmd}: ${e.message}`)); });
      p.on('close', async () => {
        logins.delete(id);
        const w = await who(kind, id);
        if (!w.loggedIn) { fs.rmSync(dir, { recursive: true, force: true }); return reject(new Error('Sign-in did not finish. Nothing was added.')); }
        const d = read(), k = stack(d, kind);
        const same = Object.entries(k.accounts).find(([other, a]) => other !== id && w.email && a.email === w.email);
        if (same) { fs.rmSync(dir, { recursive: true, force: true }); return reject(new Error(`${w.email} is already in the stack.`)); }
        k.accounts[id] = { id, email: w.email, loggedIn: true, plan: w.plan || '', addedAt: now() };
        k.order.push(id);
        write(d);
        resolve({ id, email: w.email });
      });
    });
    logins.set(id, p);
    return { id, done };
  }
  // the code the sign-in page shows, for when the browser could not reach the agent's own callback
  function code(id, text) { const p = logins.get(id); if (!p) throw new Error('That sign-in is over.'); p.stdin.write(`${String(text).trim()}\n`); }
  function cancel(id) { logins.get(id)?.kill(); }

  function remove(kind, id) {
    checkKind(kind);
    if (id === 'default') throw new Error('Your usual login stays; move it down the stack instead.');
    const d = read(), k = stack(d, kind);
    if (!k.accounts[id]) throw new Error('That account is not in the stack.');
    delete k.accounts[id]; k.order = k.order.filter((x) => x !== id);
    write(d);
    // sign the folder out first (Claude keeps the login in the Keychain, outside the folder), then drop the folder:
    // it only holds links and the login, and links are removed, never followed
    const dir = dirOf(kind, id), gone = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} };
    if (kind !== 'claude') return gone();
    try {
      const p = run(cli('claude'), ['auth', 'logout'], { env: { ...baseEnv(), CLAUDE_CONFIG_DIR: dir }, stdio: 'ignore', shell: win });
      const t = setTimeout(() => p.kill(), 15_000);
      p.on('close', () => { clearTimeout(t); gone(); }); p.on('error', () => { clearTimeout(t); gone(); });
    } catch { gone(); }
  }
  function move(kind, id, by) {
    checkKind(kind);
    const d = read(), k = stack(d, kind), i = k.order.indexOf(id), j = i + (by < 0 ? -1 : 1);
    if (i < 0 || j < 0 || j >= k.order.length) return;
    [k.order[i], k.order[j]] = [k.order[j], k.order[i]];
    write(d);
  }
  function setAuto(on) { const d = read(); d.auto = !!on; write(d); }

  return { list, pick, envFor, label, limited, clearLimit, add, code, cancel, remove, move, setAuto, dirOf };
}

// ---------------------------------------------------------------- limits

// The usage limit at the end of a session's transcript, if its last turn ended on one: { at, resetAt } or null.
// Claude writes an API error message ("You've hit your 5-hour limit · resets 2:10pm (America/Los_Angeles)",
// error rate_limit); Codex ends the turn with codex_error_info usage_limit_exceeded and reports its windows in
// token_count's rate_limits.
export function limitIn(transcript, format, { tailBytes = 64 * 1024, now = Date.now() } = {}) {
  let text = '';
  try {
    const fd = fs.openSync(transcript, 'r'), size = fs.fstatSync(fd).size, start = Math.max(0, size - tailBytes);
    const buf = Buffer.alloc(size - start); fs.readSync(fd, buf, 0, buf.length, start); fs.closeSync(fd);
    text = buf.toString('utf8');
  } catch { return null; }
  const lines = text.split('\n').filter((l) => l.trim().startsWith('{'));
  if (format === 'codex') {
    let hit = null, windows = null;
    for (const l of lines) {
      if (l.includes('"rate_limits"')) try { windows = JSON.parse(l).payload?.rate_limits || windows; } catch {}
      if (l.includes('"task_complete"') || l.includes('"task_started"') || l.includes('"user_message"')) {
        let e; try { e = JSON.parse(l); } catch { continue; }
        const p = e.payload || {};
        if (p.type === 'task_complete' && p.error?.codex_error_info === 'usage_limit_exceeded') hit = { at: Date.parse(e.timestamp) || now };
        else if (p.type === 'task_started' || p.type === 'user_message') hit = null; // a later turn went through
      }
    }
    if (!hit) return null;
    const full = [windows?.primary, windows?.secondary].filter((w) => w?.resets_at).sort((a, b) => (b.used_percent || 0) - (a.used_percent || 0))[0];
    return { ...hit, resetAt: full ? full.resets_at * 1000 : 0 };
  }
  // claude: only the last real entry counts, so a limit the user already got past does not move anything
  for (let i = lines.length - 1; i >= 0; i--) {
    let e; try { e = JSON.parse(lines[i]); } catch { continue; }
    if (e.type !== 'assistant' && e.type !== 'user') continue;
    if (e.type === 'user' && (e.isMeta || e.toolUseResult)) continue;
    if (e.type === 'assistant' && e.isApiErrorMessage && e.error === 'rate_limit') {
      const msg = (Array.isArray(e.message?.content) ? e.message.content.map((c) => c.text || '').join(' ') : String(e.message?.content || ''));
      if (!/limit/i.test(msg)) return null;
      const at = Date.parse(e.timestamp) || now;
      return { at, resetAt: resetFrom(msg, at), text: msg };
    }
    return null;
  }
  return null;
}

// "resets 2:10pm (America/Los_Angeles)", "resets Dec 8, 9am (Europe/Berlin)", "resets 5pm": when, in ms, or 0
export function resetFrom(msg, from = Date.now()) {
  const m = /resets\s+(?:([A-Z][a-z]{2,8})\s+(\d{1,2}),?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]+)\))?/i.exec(msg);
  if (!m) return 0;
  const [, mon, day, h, min = '0', ampm, tz] = m;
  let hour = Number(h) % 12; if (ampm?.toLowerCase() === 'pm') hour += 12; if (!ampm) hour = Number(h);
  const zone = tz && isZone(tz) ? tz : undefined;
  // the wall clock in that zone now, then step forward to the named time
  const parts = (t) => Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(t).map((p) => [p.type, p.value]));
  const p = parts(from);
  const wallNow = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  const offset = wallNow - Math.floor(from / 1000) * 1000; // zone minus UTC
  let target;
  if (mon && day) {
    const mi = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(mon.slice(0, 3).toLowerCase());
    if (mi < 0) return 0;
    target = Date.UTC(+p.year, mi, +day, hour, +min);
    if (target < wallNow - 86_400_000) target = Date.UTC(+p.year + 1, mi, +day, hour, +min);
  } else {
    target = Date.UTC(+p.year, +p.month - 1, +p.day, hour, +min);
    if (target <= wallNow) target += 86_400_000;
  }
  return target - offset;
}
function isZone(tz) { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; } }
