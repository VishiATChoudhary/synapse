// Worktrees that work: what git alone leaves out.
// - Setup: a new worktree is a checkout of committed files only. Synapse copies the files git leaves out (.env...),
//   clones node_modules copy-on-write (APFS: instant, no extra disk), runs the install and the project's setup script.
// - Its own place to run: a port (and a database name, a compose project) per worktree, written to .env.local between
//   markers, so parallel dev servers and test databases never collide. Agents are told at start (hook.mjs).
// - The board: every worktree's state at a glance (changed files, ahead/behind, merged, unpushed, port, size),
//   files two worktrees both change (they will conflict), and which merged, idle ones can go.
// - Removal that loses nothing: what would be lost is shown first; ignored files that cannot be made again (.env.local,
//   a key you added) are kept in ~/.synapse/removed before the folder goes.
// Settings: .synapse/worktrees.json in the repo (shared with the team), else what Synapse finds in the project.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const run = async (cwd, args, ms = 20000) => (await exec('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: ms, maxBuffer: 32 << 20, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })).stdout.replace(/\s+$/, ''); // never the start: status lines begin with a space
const tryRun = (cwd, args, ms) => run(cwd, args, ms).catch(() => '');

export const SETTINGS = '.synapse/worktrees.json';
const MARK_START = '# >>> synapse worktree (written by Synapse; edit outside these lines)';
const MARK_END = '# <<< synapse worktree';
// ignored things that are made again by an install or a build: never "lost" when a worktree goes
const REGENERABLE = /(^|\/)(node_modules|\.venv|venv|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|dist|build|out|\.next|\.nuxt|\.svelte-kit|\.turbo|\.parcel-cache|\.cache|coverage|target|\.gradle|DerivedData|Pods|\.DS_Store|.*\.log|.*\.pyc|\.eslintcache|tsconfig\.tsbuildinfo)(\/|$)/;

// ---------------------------------------------------------------- settings
const LOCKS = [['pnpm-lock.yaml', 'pnpm install --prefer-offline'], ['yarn.lock', 'yarn install'], ['bun.lockb', 'bun install'], ['bun.lock', 'bun install'], ['package-lock.json', 'npm install --prefer-offline --no-audit --no-fund'], ['uv.lock', 'uv sync'], ['poetry.lock', 'poetry install'], ['Gemfile.lock', 'bundle install']];
export function detect(repo) {
  const has = (f) => fs.existsSync(path.join(repo, f));
  const install = LOCKS.find(([f]) => has(f))?.[1] || (has('package.json') ? 'npm install --no-audit --no-fund' : '');
  const env = readEnv(repo);
  return {
    include: ['.env', '.env.*', '**/.env', '**/.env.*'],
    install,
    setup: ['.synapse/setup.sh', 'scripts/worktree-setup.sh'].find(has) || '',
    portFrom: 3001,
    database: env.DATABASE_URL ? '{project}_{branch}' : '',
    compose: ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'].some(has),
    // the slow steps are yours to turn on: by default a new worktree is ready at once (files copied, its own port)
    cloneModules: false,
    runInstall: false,
    runScript: false,
    tidyMerged: true,
  };
}
export function readSettings(repo) {
  const found = detect(repo);
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(path.join(repo, SETTINGS), 'utf8')); } catch {}
  const s = { ...found, ...saved };
  s.include = (Array.isArray(s.include) ? s.include : String(s.include || '').split(',')).map((x) => String(x).trim()).filter(Boolean);
  s.portFrom = Math.min(Math.max(Number(s.portFrom) || 3001, 1024), 64000);
  return { ...s, saved: Object.keys(saved).length > 0, found };
}
export function saveSettings(repo, patch) {
  const keep = ['include', 'install', 'setup', 'portFrom', 'database', 'compose', 'cloneModules', 'runInstall', 'runScript', 'tidyMerged'];
  const s = Object.fromEntries(Object.entries(patch || {}).filter(([k]) => keep.includes(k)));
  if (typeof s.include === 'string') s.include = s.include.split(',').map((x) => x.trim()).filter(Boolean);
  if (s.setup && (path.isAbsolute(s.setup) || s.setup.split(/[\\/]/).includes('..'))) throw new Error('The setup script is a path inside the project.');
  fs.mkdirSync(path.join(repo, '.synapse'), { recursive: true });
  fs.writeFileSync(path.join(repo, SETTINGS), JSON.stringify(s, null, 2) + '\n');
  return readSettings(repo);
}

// ---------------------------------------------------------------- the files git leaves out
// a glob with * (no slash), ** (any folders) and ? against a path relative to the repo
const globRe = (g) => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\//g, '\u0001').replace(/\*\*/g, '\u0002').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\u0001/g, '(?:.*/)?').replace(/\u0002/g, '.*') + '$');
export const matches = (rel, globs) => globs.some((g) => globRe(g).test(rel));
// ignored files of the main checkout that match the include list (never inside node_modules and the like)
export async function filesToCopy(repo, include) {
  const out = await tryRun(repo, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'], 30000);
  return out.split('\0').filter(Boolean).filter((rel) => !REGENERABLE.test(rel) && matches(rel, include)).slice(0, 500);
}

function readEnv(dir) {
  const out = {};
  for (const f of ['.env', '.env.local']) {
    let text = ''; try { text = fs.readFileSync(path.join(dir, f), 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) { const m = /^\s*(?:export\s+)?([A-Za-z_][\w]*)\s*=\s*(.*)$/.exec(line); if (m) out[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, '$2'); }
  }
  return out;
}

// ---------------------------------------------------------------- ports: one per worktree, kept across restarts
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'wt';
const busyPort = (port) => new Promise((r) => { const s = net.createServer(); s.once('error', () => r(true)); s.once('listening', () => s.close(() => r(false))); s.listen(port, '127.0.0.1'); });
export async function portFor(registry, dir, from) {
  let ports = {};
  try { ports = JSON.parse(fs.readFileSync(registry, 'utf8')); } catch {}
  for (const k of Object.keys(ports)) if (!fs.existsSync(k)) delete ports[k];
  if (ports[dir]) return ports[dir];
  const taken = new Set(Object.values(ports));
  let p = from;
  while (taken.has(p) || await busyPort(p)) p++;
  ports[dir] = p;
  fs.mkdirSync(path.dirname(registry), { recursive: true });
  fs.writeFileSync(registry, JSON.stringify(ports, null, 2));
  return p;
}
export function portOf(registry, dir) { try { return JSON.parse(fs.readFileSync(registry, 'utf8'))[dir] || null; } catch { return null; } }
export function freePort(registry, dir) {
  try { const ports = JSON.parse(fs.readFileSync(registry, 'utf8')); delete ports[dir]; fs.writeFileSync(registry, JSON.stringify(ports, null, 2)); } catch {}
}

// the worktree's own values, between markers in .env.local (anything else in the file stays as it was)
export function runtimeValues({ repo, dir, branch, port, settings }) {
  const project = slug(path.basename(repo)), b = slug(branch || path.basename(dir));
  const v = { PORT: String(port), SYNAPSE_WORKTREE: branch || path.basename(dir) };
  if (settings.database) {
    const name = settings.database.replace('{project}', project).replace('{branch}', b).slice(0, 63);
    const base = readEnv(repo).DATABASE_URL;
    if (base && /^[a-z+]+:\/\//i.test(base)) { const u = new URL(base); u.pathname = '/' + name; v.DATABASE_URL = u.toString(); }
    v.DATABASE_NAME = name;
  }
  if (settings.compose) v.COMPOSE_PROJECT_NAME = `${project}-${b}`.replace(/_/g, '-');
  return v;
}
export function writeRuntime(dir, values) {
  const file = path.join(dir, '.env.local');
  let text = ''; try { text = fs.readFileSync(file, 'utf8'); } catch {}
  const block = [MARK_START, ...Object.entries(values).map(([k, v]) => `${k}=${v}`), MARK_END].join('\n');
  const at = text.indexOf(MARK_START), end = text.indexOf(MARK_END);
  if (at >= 0 && end > at) text = text.slice(0, at) + block + text.slice(end + MARK_END.length);
  else {
    // values the copied .env.local already sets for these keys would win over ours if they came after: drop them
    const keys = new Set(Object.keys(values));
    text = text.split('\n').filter((l) => !keys.has((/^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=/.exec(l) || [])[1])).join('\n');
    text = `${text.replace(/\n*$/, '')}${text.trim() ? '\n\n' : ''}${block}\n`;
  }
  fs.writeFileSync(file, text);
}
// what an agent starting in dir is told about its worktree, or ''
export function runtimeNote(dir) {
  let text = ''; try { text = fs.readFileSync(path.join(dir, '.env.local'), 'utf8'); } catch { return ''; }
  const at = text.indexOf(MARK_START), end = text.indexOf(MARK_END);
  if (at < 0 || end < at) return '';
  const lines = text.slice(at + MARK_START.length, end).trim();
  return `This is a git worktree with its own place to run (in .env.local): ${lines.split('\n').join(', ')}. Run dev servers on that PORT and use that database, never another worktree's, so parallel work does not collide.`;
}

// ---------------------------------------------------------------- setup
const sh = (cmd, cwd, env, log, ms = 15 * 60000) => new Promise((resolve) => {
  const p = spawn(process.env.SHELL || '/bin/sh', ['-lc', cmd], { cwd, env: { ...process.env, ...env, CI: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let tail = '';
  const take = (d) => { const s = d.toString(); tail = (tail + s).slice(-4000); log?.(s); };
  p.stdout.on('data', take); p.stderr.on('data', take);
  const timer = setTimeout(() => { try { p.kill(); } catch {} }, ms);
  p.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, code, tail }); });
  p.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, code: -1, tail: e.message }); });
});
// node_modules folders of the main checkout (the root's and its packages', two levels down at most)
function moduleDirs(repo) {
  const out = [];
  const look = (rel, depth) => {
    const abs = path.join(repo, rel);
    if (fs.existsSync(path.join(abs, 'node_modules'))) out.push(path.join(rel, 'node_modules'));
    if (depth >= 2) return;
    let entries = []; try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch {}
    for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules' && fs.existsSync(path.join(abs, e.name, 'package.json'))) look(path.join(rel, e.name), depth + 1);
    // workspaces in packages/*, apps/*
    if (depth === 0) for (const g of ['packages', 'apps']) { let sub = []; try { sub = fs.readdirSync(path.join(abs, g), { withFileTypes: true }); } catch {} for (const e of sub) if (e.isDirectory() && fs.existsSync(path.join(abs, g, e.name, 'package.json'))) look(path.join(g, e.name), 2); }
  };
  look('', 0);
  return [...new Set(out)];
}

// steps: [{ id, label, state: wait|run|done|skip|fail, detail }]; onStep gets them every time one changes
export async function setupWorktree({ repo, dir, branch, settings, registry, choose = {}, onStep = () => {}, onLog = () => {} }) {
  // fast by default: copying the files git leaves out and a port take a moment; node_modules, install and the script only
  // when the project's settings (or this one worktree) ask for them
  const want = { copy: true, runtime: true, modules: !!settings.cloneModules, install: !!settings.runInstall, script: !!settings.runScript, ...choose };
  const steps = [];
  const step = (id, label) => { const s = { id, label, state: 'wait', detail: '' }; steps.push(s); return s; };
  const set = (s, state, detail = s.detail) => { Object.assign(s, { state, detail }); onStep(steps.map((x) => ({ ...x }))); };
  const copy = step('copy', 'Copy files git leaves out');
  const mods = step('modules', 'Clone node_modules (copy-on-write)');
  const rt = step('runtime', 'Its own port' + (settings.database ? ' and database' : ''));
  const inst = step('install', settings.install ? settings.install : 'Install dependencies');
  const script = step('script', settings.setup || 'Setup script');
  onStep(steps.map((x) => ({ ...x })));

  // 1. the files git leaves out
  if (want.copy && settings.include.length) {
    set(copy, 'run');
    const files = await filesToCopy(repo, settings.include);
    let n = 0;
    for (const rel of files) {
      const to = path.join(dir, rel);
      if (fs.existsSync(to)) continue;
      try { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(path.join(repo, rel), to, fs.constants.COPYFILE_FICLONE); n++; } catch {}
    }
    set(copy, 'done', n ? files.filter((f) => fs.existsSync(path.join(dir, f))).slice(0, 4).join(', ') + (n > 4 ? ` +${n - 4}` : '') : 'none found');
  } else set(copy, 'skip');

  // 2. node_modules, cloned (APFS clonefile: instant and shares disk until a file changes)
  if (want.modules && process.platform === 'darwin') {
    set(mods, 'run');
    const t0 = Date.now(), dirs = moduleDirs(repo);
    let n = 0;
    for (const rel of dirs) {
      const to = path.join(dir, rel);
      if (fs.existsSync(to) || !fs.existsSync(path.dirname(to))) continue;
      const r = await new Promise((res) => execFile('cp', ['-c', '-R', path.join(repo, rel), to], { timeout: 300000 }, (e) => res(!e)));
      if (r) n++;
    }
    set(mods, n ? 'done' : 'skip', n ? `${n} folder${n === 1 ? '' : 's'} · ${((Date.now() - t0) / 1000).toFixed(1)}s` : 'nothing to clone');
  } else set(mods, 'skip');

  // 3. its own port (and database, compose project)
  let values = {};
  if (want.runtime) {
    set(rt, 'run');
    const port = await portFor(registry, dir, settings.portFrom);
    values = runtimeValues({ repo, dir, branch, port, settings });
    writeRuntime(dir, values);
    set(rt, 'done', Object.entries(values).filter(([k]) => k !== 'SYNAPSE_WORKTREE').map(([k, v]) => k === 'DATABASE_URL' ? null : `${k}=${v}`).filter(Boolean).join(' · '));
  } else set(rt, 'skip');

  // 4. the install catches up with what the clone brought (or does it all)
  if (want.install && settings.install) {
    set(inst, 'run');
    const r = await sh(settings.install, dir, values, onLog);
    set(inst, r.ok ? 'done' : 'fail', r.ok ? '' : (r.tail.trim().split('\n').pop() || `exit ${r.code}`));
  } else set(inst, 'skip');

  // 5. the project's own setup (migrations, seed data), with the worktree's values
  if (want.script && settings.setup && fs.existsSync(path.join(dir, settings.setup))) {
    set(script, 'run');
    const r = await sh(`sh ${JSON.stringify(settings.setup)}`, dir, { ...values, SYNAPSE_MAIN_CHECKOUT: repo }, onLog);
    set(script, r.ok ? 'done' : 'fail', r.ok ? '' : (r.tail.trim().split('\n').pop() || `exit ${r.code}`));
  } else set(script, 'skip');
  return { steps, values };
}

// ---------------------------------------------------------------- the board
export async function baseRef(repo) {
  const head = await tryRun(repo, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  if (head) return head;
  for (const b of ['origin/main', 'origin/master', 'main', 'master']) if (await tryRun(repo, ['rev-parse', '--verify', '--quiet', `${b}^{commit}`])) return b;
  return 'HEAD';
}
// a branch is merged into base when it had commits of its own and they are all in base: merged as is (contained),
// squashed or rebased (merging it into base would change nothing: git merge-tree gives base's own tree)
export async function mergedInto(repo, branch, base, known = {}) {
  const ref = `refs/heads/${branch}`;
  let { ahead, contained } = known;
  if (ahead == null) ahead = Number((await tryRun(repo, ['rev-list', '--count', `${base}..${ref}`])) || 0);
  if (contained == null) contained = await tryRun(repo, ['merge-base', '--is-ancestor', ref, base]).then(() => true, () => false);
  if (ahead === 0) {
    // contained: only a branch that ever moved (a fresh one sits on base's history without having been merged)
    if (!contained) return false;
    return (await tryRun(repo, ['reflog', 'show', '--format=%H', ref])).split('\n').filter(Boolean).length > 1;
  }
  const [merge, own] = await Promise.all([tryRun(repo, ['merge-tree', '--write-tree', base, ref]), tryRun(repo, ['rev-parse', `${base}^{tree}`])]);
  const tree = merge.split('\n')[0].trim();
  return !!tree && tree === own;
}
async function sizeOf(dir) { try { const { stdout } = await exec('du', ['-sk', dir], { timeout: 20000 }); return Number(stdout.split(/\s/)[0]) * 1024; } catch { return null; } }
const sizes = new Map(); // dir -> { at, bytes }: du is slow, so at most every ten minutes
export async function worktreeState(repo, w, base) {
  const dir = w.path;
  if (w.missing) return { ...w, state: 'missing' };
  const status = (await tryRun(dir, ['status', '--porcelain', '--untracked-files=all'])).split('\n').filter(Boolean);
  const [ab, unpushed, mergedTo, lastCommit] = await Promise.all([
    tryRun(dir, ['rev-list', '--left-right', '--count', `${base}...HEAD`]),
    tryRun(dir, ['rev-list', '--count', 'HEAD', '--not', '--remotes']),
    w.home || !w.branch ? '' : tryRun(repo, ['merge-base', '--is-ancestor', `refs/heads/${w.branch}`, base]).then(() => 'yes', () => ''),
    tryRun(dir, ['log', '-1', '--format=%ct']),
  ]);
  const [behind, ahead] = ab.split(/\s+/).map(Number);
  let size = sizes.get(dir);
  if (!size || Date.now() - size.at > 600000) { size = { at: Date.now(), bytes: await sizeOf(dir) }; sizes.set(dir, size); }
  const merged = !w.home && !!w.branch && await mergedInto(repo, w.branch, base, { ahead, contained: mergedTo === 'yes' });
  // a branch that never moved: no commits of its own, nothing to keep
  const fresh = !w.home && !!w.branch && !merged && (ahead || 0) === 0 && (await tryRun(repo, ['reflog', 'show', '--format=%H', `refs/heads/${w.branch}`])).split('\n').filter(Boolean).length <= 1;
  return { ...w, fresh, changed: status.length, files: status.slice(0, 50).map((l) => l.slice(3)), ahead: ahead || 0, behind: behind || 0, unpushed: Number(unpushed) || 0, merged, size: size.bytes, lastCommit: Number(lastCommit) * 1000 || null };
}
// the files a worktree changes against base (committed since it branched, and not committed yet)
async function changedFiles(dir, base) {
  const mb = await tryRun(dir, ['merge-base', base, 'HEAD']);
  const committed = mb ? (await tryRun(dir, ['diff', '--name-only', mb, 'HEAD'])).split('\n') : [];
  const open = (await tryRun(dir, ['status', '--porcelain'])).split('\n').map((l) => l.slice(3));
  return new Set([...committed, ...open].filter(Boolean));
}
export async function overlaps(list, base) {
  const live = list.filter((w) => !w.home && !w.missing && !w.merged);
  const sets = await Promise.all(live.map((w) => changedFiles(w.path, base)));
  const out = [];
  for (let i = 0; i < live.length; i++) for (let j = i + 1; j < live.length; j++) {
    const both = [...sets[i]].filter((f) => sets[j].has(f));
    if (both.length) out.push({ a: live[i].branch || path.basename(live[i].path), b: live[j].branch || path.basename(live[j].path), files: both.slice(0, 20) });
  }
  return out;
}

// ---------------------------------------------------------------- removal
// what deleting the folder would lose: commits no remote has, changes not committed, and ignored files that cannot be
// made again (not node_modules or build output) and that the main checkout does not have the same
export async function lossReport(repo, dir) {
  const [log, status, ignored] = await Promise.all([
    tryRun(dir, ['log', '--format=%h %s', 'HEAD', '--not', '--remotes', '-n', '20']),
    tryRun(dir, ['status', '--porcelain', '--untracked-files=all']),
    tryRun(dir, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], 30000),
  ]);
  const branch = await tryRun(dir, ['branch', '--show-current']);
  const same = (rel) => { try { return fs.readFileSync(path.join(dir, rel)).equals(fs.readFileSync(path.join(repo, rel))); } catch { return false; } };
  const kept = ignored.split('\0').filter(Boolean).filter((rel) => !REGENERABLE.test(rel.replace(/\/$/, '')) && !rel.endsWith('/') && !same(rel));
  const regenerable = ignored.split('\0').filter(Boolean).filter((rel) => REGENERABLE.test(rel.replace(/\/$/, ''))).map((r) => r.replace(/\/$/, ''));
  return {
    branch,
    commits: log.split('\n').filter(Boolean),
    changes: status.split('\n').filter(Boolean).map((l) => l.slice(3)),
    ignored: kept.slice(0, 200),
    regenerable: [...new Set(regenerable.map((r) => r.split('/').slice(0, 2).join('/')))].slice(0, 10),
  };
}
// keep the ignored files that cannot be made again, before the folder goes
export function keepIgnored(dir, files, into) {
  if (!files.length) return null;
  fs.mkdirSync(into, { recursive: true });
  for (const rel of files) {
    if (rel.split(/[\\/]/).includes('..')) continue;
    const to = path.join(into, rel);
    try { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(path.join(dir, rel), to); } catch {}
  }
  return into;
}

// ---------------------------------------------------------------- catch up with base
export async function catchUp(dir, base) {
  const remote = base.includes('/') ? base.split('/')[0] : '';
  if (remote) await tryRun(dir, ['fetch', '--quiet', remote, base.slice(remote.length + 1)], 60000);
  // changes not committed ride along (autostash) and come back after
  try {
    await run(dir, ['-c', 'core.editor=true', 'rebase', '--autostash', base], 120000);
    return { ok: true };
  } catch (e) {
    const files = (await tryRun(dir, ['diff', '--name-only', '--diff-filter=U'])).split('\n').filter(Boolean);
    await tryRun(dir, ['rebase', '--abort']);
    return { ok: false, error: `It conflicts with ${base}${files.length ? ` in ${files.slice(0, 5).join(', ')}` : ''}; nothing changed. Ask the agent there to rebase and resolve it.` };
  }
}
