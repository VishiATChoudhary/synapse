// More than one account per agent: several Claude or ChatGPT subscriptions, several API keys, side by side.
// A subscription account is its own sign-in folder (CLAUDE_CONFIG_DIR, CODEX_HOME) whose every other entry links
// back to the agent's usual folder, so history, settings, skills and MCP servers stay one; only the sign-in differs,
// and a chat can move to another account and go on (same transcript). An API key account is a key, encrypted on
// this Mac like Settings > API keys. Each agent has a default account for new sessions, or takes turns (rotate).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { PROVIDERS } from './api-keys.mjs';

// what each agent can stack: a sign-in folder (login) and which providers' keys (key)
export const KINDS = {
  claude: { label: 'Claude Code', login: { env: 'CLAUDE_CONFIG_DIR', home: () => path.join(os.homedir(), '.claude'), keep: ['.credentials.json', '.claude.json'] }, keys: ['anthropic'] },
  codex: { label: 'Codex', login: { env: 'CODEX_HOME', home: () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), keep: ['auth.json'] }, keys: ['openai'] },
  gemini: { label: 'Gemini CLI', keys: ['google'] },
  opencode: { label: 'OpenCode', keys: ['anthropic', 'openai', 'google', 'openrouter', 'xai', 'groq', 'deepseek', 'mistral'] },
};
// ~/.claude.json keys that belong to one sign-in; everything else (MCP servers, trusted folders...) is shared
const CLAUDE_OWN = new Set(['oauthAccount', 'userID', 'primaryApiKey', 'customApiKeyResponses', 'hasCompletedOnboarding', 'lastOnboardingVersion', 'subscriptionNoticeCount', 'hasAvailableSubscription', 'claudeCodeFirstTokenDate', 's1mAccessCache', 's1mNonSubscriberAccessCache', 'cachedStatsigGates', 'cachedDynamicConfigs', 'cachedGrowthBookFeatures', 'fallbackAvailableWarningThreshold', 'passesEligibilityCache', 'groveConfigCache', 'isQualifiedForDataSharing']);
// folders the agent makes on first use: made in the usual folder first, so they are links (shared) from the start
const SHARED_DIRS = { claude: ['projects', 'sessions', 'todos', 'shell-snapshots', 'plugins', 'skills', 'agents', 'commands'], codex: ['sessions', 'log', 'skills'] };

const providerOf = (id) => PROVIDERS.find((p) => p.id === id);
const readJson = (f, fallback) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; } };
const jwtEmail = (t) => { try { return JSON.parse(Buffer.from(String(t).split('.')[1], 'base64url').toString()).email || ''; } catch { return ''; } };

// run: (kind, args, env) => stdout of the agent's own command (`claude auth status`, `codex login status`)
export function createAccounts({ file, dir, safeStorage, run = null }) {
  const read = () => { const d = readJson(file, {}); return { accounts: Array.isArray(d.accounts) ? d.accounts : [], defaults: d.defaults && typeof d.defaults === 'object' ? d.defaults : {}, turn: d.turn || {} }; };
  const write = (d) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(d, null, 2), { mode: 0o600 }); };
  const canEncrypt = () => { try { return safeStorage.isEncryptionAvailable(); } catch { return false; } };
  const open = (a) => { try { return safeStorage.decryptString(Buffer.from(a.enc, 'base64')); } catch { return ''; } };
  const home = (a) => path.join(dir, a.id);

  // who a sign-in folder is signed in as (Claude keeps the account in .claude.json, Codex in auth.json)
  function signedIn(a) {
    if (a.type !== 'login') return null;
    if (a.status) return a.status.email || a.status.plan ? a.status : null;
    if (a.kind === 'claude') { const o = readJson(path.join(home(a), '.claude.json'), {}).oauthAccount; return o?.emailAddress ? { email: o.emailAddress, org: o.organizationName || '' } : null; }
    if (a.kind === 'codex') { const j = readJson(path.join(home(a), 'auth.json'), null); if (!j) return null; return { email: jwtEmail(j.tokens?.id_token) || (j.OPENAI_API_KEY ? 'API key' : 'signed in') }; }
    return null;
  }
  const out = (a) => ({ id: a.id, kind: a.kind, type: a.type, name: a.name, provider: a.provider || '', last4: a.last4 || '', addedAt: a.addedAt, ...(a.type === 'login' ? { signedIn: signedIn(a) } : {}) });

  function list() {
    const d = read();
    return { kinds: Object.fromEntries(Object.entries(KINDS).map(([k, v]) => [k, { label: v.label, login: !!v.login, keys: v.keys.map((p) => ({ id: p, label: providerOf(p)?.label || p, hint: providerOf(p)?.hint || '' })) }])), accounts: d.accounts.map(out), defaults: d.defaults };
  }
  const find = (id) => { const a = read().accounts.find((x) => x.id === id); if (!a) throw new Error('No such account.'); return a; };

  // link the usual folder's entries into the account's folder (all but its own sign-in); new ones appear as made
  function link(a) {
    const spec = KINDS[a.kind]?.login; if (!spec) return;
    const base = spec.home(), mine = home(a);
    fs.mkdirSync(mine, { recursive: true, mode: 0o700 });
    for (const d of SHARED_DIRS[a.kind] || []) fs.mkdirSync(path.join(base, d), { recursive: true });
    let names = []; try { names = fs.readdirSync(base); } catch {}
    for (const n of names) {
      if (spec.keep.includes(n)) continue;
      const at = path.join(mine, n);
      let st = null; try { st = fs.lstatSync(at); } catch {}
      if (st && !st.isSymbolicLink()) continue; // something the agent made here itself: leave it
      if (st && fs.readlinkSync(at) === path.join(base, n)) continue;
      try { if (st) fs.unlinkSync(at); fs.symlinkSync(path.join(base, n), at); } catch {}
    }
    if (a.kind === 'claude') { // the shared part of ~/.claude.json (MCP servers, trusted folders), its own sign-in kept
      const shared = readJson(path.join(os.homedir(), '.claude.json'), {}), own = readJson(path.join(mine, '.claude.json'), {});
      const next = Object.fromEntries(Object.entries(shared).filter(([k]) => !CLAUDE_OWN.has(k)));
      for (const k of CLAUDE_OWN) if (k in own) next[k] = own[k];
      try { fs.writeFileSync(path.join(mine, '.claude.json'), JSON.stringify(next, null, 2), { mode: 0o600 }); } catch {}
    }
  }

  async function add({ kind, type, name, key, provider }) {
    const spec = KINDS[kind];
    if (!spec) throw new Error('That agent cannot have accounts.');
    name = String(name || '').trim().slice(0, 40);
    const d = read();
    const a = { id: `${kind}-${crypto.randomBytes(4).toString('hex')}`, kind, type, name, addedAt: Date.now() };
    if (type === 'login') {
      if (!spec.login) throw new Error(`${spec.label} signs in one way only; add an API key instead.`);
      a.name = name || `${spec.label} ${d.accounts.filter((x) => x.kind === kind && x.type === 'login').length + 2}`;
    } else if (type === 'key') {
      provider = provider || spec.keys[0];
      if (!spec.keys.includes(provider)) throw new Error(`${spec.label} does not use ${providerOf(provider)?.label || provider} keys.`);
      key = String(key || '').trim().replace(/^(?:export\s+)?[A-Z][A-Z0-9_]*=/, '').replace(/^["']|["']$/g, '').trim();
      if (!key) throw new Error('Paste the key.');
      if (key.length < 8 || key.length > 512 || /\s/.test(key)) throw new Error('That does not look like an API key.');
      if (!canEncrypt()) throw new Error('This Mac cannot encrypt the key right now (is the Keychain locked?).');
      Object.assign(a, { provider, enc: safeStorage.encryptString(key).toString('base64'), last4: key.slice(-4) });
      a.name = name || `${providerOf(provider)?.label || provider} key ••${a.last4}`;
    } else throw new Error('Pick a subscription or an API key.');
    if (d.accounts.some((x) => x.kind === kind && x.name.toLowerCase() === a.name.toLowerCase())) throw new Error(`There is already a ${spec.label} account called ${a.name}.`);
    d.accounts.push(a); write(d);
    if (type === 'login') link(a);
    return out(a);
  }

  function rename(id, name) {
    const d = read(), a = d.accounts.find((x) => x.id === id); if (!a) throw new Error('No such account.');
    name = String(name || '').trim().slice(0, 40); if (!name) throw new Error('Give it a name.');
    if (d.accounts.some((x) => x !== a && x.kind === a.kind && x.name.toLowerCase() === name.toLowerCase())) throw new Error('Another account has that name.');
    a.name = name; write(d); return out(a);
  }

  function remove(id) {
    const d = read(), a = d.accounts.find((x) => x.id === id); if (!a) throw new Error('No such account.');
    d.accounts = d.accounts.filter((x) => x !== a);
    if (d.defaults[a.kind] === id) delete d.defaults[a.kind];
    write(d);
    // its sign-in folder: only its own files go (the links point at the shared folder and are just unlinked)
    if (a.type === 'login') try { fs.rmSync(home(a), { recursive: true, force: true }); } catch {}
  }

  // '' is the agent's own sign-in on this Mac; 'rotate' takes turns over all of them
  function setDefault(kind, id) {
    if (!KINDS[kind]) throw new Error('That agent cannot have accounts.');
    const d = read();
    if (id && id !== 'rotate' && !d.accounts.some((x) => x.id === id && x.kind === kind)) throw new Error('No such account.');
    if (id) d.defaults[kind] = id; else delete d.defaults[kind];
    write(d);
  }

  // the account a new session of this agent uses when none is picked
  function pick(kind) {
    const d = read(), want = d.defaults[kind] || '';
    if (want !== 'rotate') return d.accounts.some((x) => x.id === want) ? want : '';
    const ring = ['', ...d.accounts.filter((x) => x.kind === kind).map((x) => x.id)];
    const next = ring[((ring.indexOf(d.turn[kind] ?? '') + 1) % ring.length + ring.length) % ring.length];
    d.turn[kind] = next; write(d);
    return next;
  }

  // what a session started on an account gets: env vars, and whether Settings > API keys still applies
  // (an account replaces them: a subscription must not be billed to a key, a key account brings its own)
  function envFor(kind, id) {
    if (!id) return null;
    const a = read().accounts.find((x) => x.id === id && x.kind === kind);
    if (!a) return null;
    if (a.type === 'login') { link(a); return { env: { [KINDS[kind].login.env]: home(a) }, from: [], account: a.id }; }
    const key = open(a); if (!key) throw new Error(`This Mac could not unlock the ${a.name} key. Add it again in Settings > Accounts.`);
    const env = Object.fromEntries((providerOf(a.provider)?.env || []).map((v) => [v, key]));
    if (kind === 'gemini') env.GEMINI_DEFAULT_AUTH_TYPE = 'gemini-api-key';
    return { env, from: [a.provider], account: a.id };
  }

  // a subscription account signs in from a terminal: Claude asks on its first start, Codex has `codex login`
  function signin(id) {
    const a = find(id); if (a.type !== 'login') throw new Error('Only a subscription signs in.');
    link(a);
    return { id: a.id, kind: a.kind, cwd: home(a), args: a.kind === 'codex' ? 'login' : 'auth login', name: a.name };
  }

  // ask the agent who each sign-in folder is signed in as (and on which plan); kept for the list
  async function check(ids = null) {
    if (!run) return list();
    const d = read();
    await Promise.all(d.accounts.filter((a) => a.type === 'login' && (!ids || ids.includes(a.id))).map(async (a) => {
      const env = { [KINDS[a.kind].login.env]: home(a) };
      try {
        if (a.kind === 'claude') {
          const j = JSON.parse(await run('claude', ['auth', 'status'], env));
          a.status = j.loggedIn ? { email: j.email || '', org: j.orgName || '', plan: j.planTier || j.subscriptionType || j.authMethod || '' } : { email: '', plan: '' };
        } else if (a.kind === 'codex') {
          const t = String(await run('codex', ['login', 'status'], env)).trim();
          const j = readJson(path.join(home(a), 'auth.json'), null);
          a.status = /not logged in/i.test(t) || !j ? { email: '', plan: '' } : { email: jwtEmail(j.tokens?.id_token) || '', plan: /api key/i.test(t) ? 'API key' : 'ChatGPT' };
        }
      } catch {}
    }));
    const now = read(); // keep what changed meanwhile, add the statuses
    for (const a of now.accounts) { const c = d.accounts.find((x) => x.id === a.id); if (c?.status) a.status = c.status; }
    write(now);
    return list();
  }

  return { list, add, rename, remove, setDefault, pick, envFor, signin, check, home: (id) => home(find(id)) };
}
