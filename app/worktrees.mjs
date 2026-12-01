import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const git = (cwd, args) => {
  try { return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 }).trim(); }
  catch (e) { throw new Error((e.stderr || e.message || '').toString().trim()); }
};

export function listWorktrees(repo) {
  return git(repo, ['worktree', 'list', '--porcelain', '-z']).split('\0\0').filter(Boolean).map((record, i) => {
    const fields = Object.fromEntries(record.split('\0').filter(Boolean).map(line => {
      const at = line.indexOf(' ');
      return at < 0 ? [line, true] : [line.slice(0, at), line.slice(at + 1)];
    }));
    // git prints C:/forward/slashes on Windows; resolve so they compare equal to paths from anywhere else
    return { path: path.resolve(fields.worktree), branch: (fields.branch || '').replace(/^refs\/heads\//, ''), home: i === 0, locked: !!fields.locked, missing: !fs.existsSync(fields.worktree), bare: !!fields.bare };
  });
}

export function listChoices(repo) {
  const worktrees = listWorktrees(repo).filter(w => !w.bare);
  const branches = git(repo, ['for-each-ref', '--format=%(refname)%09%(symref)%09%(upstream)', 'refs/heads/', 'refs/remotes/'])
    .split('\n').filter(Boolean).map(line => {
      const [ref, symref, upstream] = line.split('\t');
      const remote = ref.startsWith('refs/remotes/');
      return { ref, symref, upstream, kind: remote ? 'remote' : 'local', name: ref.replace(/^refs\/(heads|remotes)\//, '') };
    }).filter(b => !b.symref);
  return [
    ...worktrees.map(w => ({ ...w, kind: 'worktree', name: w.branch || 'detached HEAD' })),
    ...branches.filter(b => b.kind === 'remote' || !worktrees.some(w => `refs/heads/${w.branch}` === b.ref)),
  ];
}

// Keep branch names out of paths; slashes, aliases, and same-named repositories cannot collide.
function destination(repo, name, home) {
  const parent = path.join(home, path.basename(repo));
  fs.mkdirSync(parent, { recursive: true });
  const stem = name.replace(/[^\w.-]+/g, '-').replace(/^\.+/, '') || 'checkout';
  let dir = path.join(parent, stem), n = 2;
  while (fs.existsSync(dir)) dir = path.join(parent, `${stem}-${n++}`);
  return dir;
}

// A new branch starts from `base`: a remote branch (origin/main), a local one, or HEAD when none is given. It does not
// track a remote base, so its first push makes a branch of its own name instead of pushing onto the base.
export function createWorktree(repo, name, base, home) {
  name = String(name || '').trim();
  git(repo, ['check-ref-format', `refs/heads/${name}`]);
  if (name.startsWith('-') || name === 'HEAD') throw new Error('invalid branch name');
  base = String(base || '').trim();
  if (base.startsWith('-')) throw new Error('invalid base branch');
  if (base) { try { git(repo, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`]); } catch { throw new Error(`There is no branch "${base}". Fetch remotes and pick again.`); } }
  const dir = destination(repo, name, home);
  git(repo, ['worktree', 'add', '--no-track', '-b', name, dir, base || 'HEAD']);
  return dir;
}

// The branch a new worktree starts from by default: the remote's default branch (origin/HEAD, so origin/main), else ''
// for the current HEAD.
export function defaultBase(repo) {
  const remotes = git(repo, ['remote']).split('\n').filter(Boolean);
  for (const r of [...remotes.filter((x) => x === 'origin'), ...remotes.filter((x) => x !== 'origin')]) {
    try { return git(repo, ['symbolic-ref', '--short', `refs/remotes/${r}/HEAD`]); } catch {}
  }
  return '';
}

// Bring a remote base up to date just before branching from it, so the new branch starts from what is on the remote
// now. Offline or a failed fetch leaves the last fetched copy, which is still a fine start.
export async function freshenBase(repo, base) {
  base = String(base || '');
  let remotes = [];
  try { remotes = git(repo, ['remote']).split('\n').filter(Boolean); } catch { return; }
  const remote = remotes.sort((a, b) => b.length - a.length).find((r) => base.startsWith(r + '/'));
  if (!remote) return;
  try { git(repo, ['rev-parse', '--verify', '--quiet', `refs/remotes/${base}`]); } catch { return; }
  const branch = base.slice(remote.length + 1);
  await exec('git', ['-C', repo, 'fetch', '--quiet', remote, `+refs/heads/${branch}:refs/remotes/${base}`], { timeout: 30000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).catch(() => {});
}

export function openWorktree(repo, choice, home) {
  const choices = listChoices(repo);
  if (choice.kind === 'worktree') {
    const found = choices.find(w => w.kind === 'worktree' && w.path === choice.path);
    if (!found || found.missing) throw new Error('This worktree no longer exists.');
    return found.path;
  }
  // A checkout may have been opened since the picker loaded. Reuse it.
  if (choice.kind === 'local') {
    const existing = choices.find(w => w.kind === 'worktree' && `refs/heads/${w.branch}` === choice.ref);
    if (existing) return openWorktree(repo, existing, home);
  }
  const branch = choices.find(b => b.ref === choice.ref && b.kind === choice.kind);
  if (!branch) throw new Error('This branch no longer exists. Refresh the list.');
  if (branch.kind === 'local') {
    const dir = destination(repo, branch.name, home);
    git(repo, ['worktree', 'add', dir, branch.name]);
    return dir;
  }
  if (branch.kind !== 'remote') throw new Error('Choose a local or remote branch.');
  const remote = git(repo, ['remote']).split('\n').sort((a, b) => b.length - a.length).find(r => branch.name.startsWith(r + '/'));
  if (!remote) throw new Error('The remote for this branch no longer exists.');
  const name = branch.name.slice(remote.length + 1);
  const locals = git(repo, ['for-each-ref', '--format=%(refname)%09%(upstream)', 'refs/heads/']).split('\n');
  const tracking = locals.find(l => l.split('\t')[1] === branch.ref)?.split('\t')[0];
  if (tracking) return openWorktree(repo, { kind: 'local', ref: tracking }, home);
  // Do not silently open an unrelated local branch with the same name.
  let localName = name;
  if (locals.some(l => l.split('\t')[0] === `refs/heads/${localName}`)) localName = `${name}-${remote}`;
  let candidate = localName, n = 2;
  while (locals.some(l => l.split('\t')[0] === `refs/heads/${candidate}`)) candidate = `${localName}-${n++}`;
  const dir = destination(repo, candidate, home);
  git(repo, ['worktree', 'add', '--track', '-b', candidate, dir, branch.ref]);
  return dir;
}

export function deleteWorktree(repo, dir, force = false) {
  const w = listWorktrees(repo).find(w => w.path === dir);
  if (!w || w.home || w.bare) throw new Error('Only a linked worktree can be deleted.');
  if (w.locked) throw new Error('This worktree is locked. Unlock it in Git before deleting it.');
  // Normal deletion protects local changes; the existing context menu explicitly confirms force.
  // without force, changes stop it, as git worktree remove would
  if (force !== true && slow(dir, ['status', '--porcelain', '--untracked-files=normal'])) throw new Error(`'${dir}' contains modified or untracked files, use --force to delete it`);
  dropWorktree(repo, dir);
}

// Safe deletion: nothing in the checkout is lost. Uncommitted work (staged, unstaged, untracked, conflicted) becomes
// a commit on its branch; a detached HEAD whose commits no branch holds gets a branch of its own first. The branch
// outlives the folder, so `git switch <branch>` (or a new worktree on it) brings everything back.
// Ignored files (node_modules, build output, .env) are not saved: they go with the folder.
const slow = (cwd, args, env) => {
  try { return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, env: { ...process.env, ...env } }).trim(); }
  catch (e) { throw new Error((e.stderr || e.message || '').toString().trim()); }
};
const has = (cwd, args) => { try { git(cwd, args); return true; } catch { return false; } };
const stamp = () => new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');

export function saveWorktree(dir) {
  const files = slow(dir, ['status', '--porcelain', '--untracked-files=all']).split('\n').filter(Boolean).length;
  let branch = git(dir, ['branch', '--show-current']);
  let made = false;
  if (!branch) { // detached (or mid-rebase): keep HEAD reachable before anything else
    const held = has(dir, ['rev-parse', '--verify', 'HEAD']) && git(dir, ['branch', '--contains', 'HEAD', '--format=%(refname:short)']).split('\n').filter(Boolean).length > 0;
    if (!files && held) return { saved: false, files: 0, branch: null };
    let name = `synapse/saved/${path.basename(dir).replace(/[^\w.-]+/g, '-')}-${stamp()}`, n = 2;
    while (has(dir, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`])) name = `${name.replace(/-\d+$/, '')}-${n++}`;
    git(dir, ['branch', name, 'HEAD']); // HEAD stays detached; the commit below is moved onto the branch after
    branch = name; made = true;
  }
  if (!files) return { saved: made, files: 0, branch, created: made };
  slow(dir, ['add', '-A', '--', '.']);
  // no hooks (a failing lint must not block saving), no signing prompt, an identity even where none is configured
  const who = has(dir, ['config', 'user.email']) ? [] : ['-c', 'user.name=Synapse', '-c', 'user.email=synapse@localhost'];
  slow(dir, [...who, '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-q', '-m', `Saved by Synapse before deleting worktree ${path.basename(dir)}`,
    '-m', `${files} uncommitted change${files === 1 ? '' : 's'} kept here so deleting the checkout lost nothing.`]);
  if (made) git(dir, ['branch', '-f', branch, 'HEAD']);
  return { saved: true, files, branch, commit: git(dir, ['rev-parse', '--short', 'HEAD']), created: made };
}

// git worktree remove deletes the folder file by file, and a worktree with node_modules has 100,000+ files: that takes
// longer than the app can wait (and a git killed halfway leaves half a folder). So the folder is moved aside first
// (a rename on the same disk, instant), git forgets the worktree, and the files are deleted in the background.
export function dropWorktree(repo, dir) {
  const aside = path.join(path.dirname(dir), `.synapse-removed-${path.basename(dir)}-${Date.now()}`);
  fs.renameSync(dir, aside);
  try { slow(repo, ['worktree', 'prune']); }
  catch (e) { try { fs.renameSync(aside, dir); } catch {} throw e; }
  if (listWorktrees(repo).some((w) => w.path === dir)) { try { fs.renameSync(aside, dir); } catch {} throw new Error('Git still lists this worktree; nothing was deleted.'); }
  fs.promises.rm(aside, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  return aside;
}
// what an earlier removal left to delete (the app quit before it finished)
export function sweepRemoved(home) {
  let projects = []; try { projects = fs.readdirSync(home, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { return; }
  for (const p of projects) {
    let items = []; try { items = fs.readdirSync(path.join(home, p.name)); } catch { continue; }
    for (const n of items) if (n.startsWith('.synapse-removed-')) fs.promises.rm(path.join(home, p.name, n), { recursive: true, force: true }).catch(() => {});
  }
}

export function safeDeleteWorktree(repo, dir) {
  const w = listWorktrees(repo).find(w => w.path === dir);
  if (!w || w.home || w.bare) throw new Error('Only a linked worktree can be deleted.');
  if (w.missing) { git(repo, ['worktree', 'prune']); return { saved: false, files: 0, branch: w.branch || null }; }
  const result = saveWorktree(dir);
  if (w.locked) git(repo, ['worktree', 'unlock', '--', dir]);
  if (slow(dir, ['status', '--porcelain', '--untracked-files=all'])) throw new Error('Could not save every change in this worktree; nothing was deleted.');
  dropWorktree(repo, dir); // clean now: only ignored files (node_modules, build output) and submodules go with it
  return result;
}

export async function fetchBranches(repo) {
  await exec('git', ['-C', repo, 'fetch', '--all'], { timeout: 60000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
}

const prCache = new Map();
// Status is optional: local Git operations still work offline or without an authenticated gh.
export function pullRequests(repo) {
  let key;
  try {
    if (!git(repo, ['remote'])) return Promise.resolve({ pulls: [], error: '' });
    key = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  } catch { return Promise.resolve({ pulls: [], error: '' }); }
  const cached = prCache.get(key);
  if (cached && Date.now() - cached.time < 60000) return cached.promise;
  const promise = (async () => {
    try {
      const { stdout } = await exec('gh', ['api', 'repos/{owner}/{repo}/pulls?state=all&per_page=100&sort=updated&direction=desc', '--paginate', '--slurp'], { cwd: repo, timeout: 20000, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: '1' } });
      return { pulls: JSON.parse(stdout).flat().map(p => ({ branch: p.head.ref, repository: p.head.repo?.full_name?.toLowerCase(), state: p.merged_at ? 'MERGED' : p.state.toUpperCase(), number: p.number, url: p.html_url })), error: '' };
    } catch { return { pulls: [], error: 'PR status unavailable. Check GitHub CLI sign-in or your connection.' }; }
  })();
  prCache.set(key, { time: Date.now(), promise });
  return promise;
}

export function choicePullRequest(repo, choice, pulls) {
  if (!pulls.length) return null;
  let branch = choice.branch || choice.name, remote = 'origin';
  try {
    const ref = choice.kind === 'remote' ? choice.ref : git(repo, ['for-each-ref', '--format=%(upstream)', `refs/heads/${branch}`]);
    if (ref.startsWith('refs/remotes/')) {
      const name = ref.slice('refs/remotes/'.length);
      remote = git(repo, ['remote']).split('\n').sort((a, b) => b.length - a.length).find(r => name.startsWith(r + '/'));
      if (!remote) return null;
      branch = name.slice(remote.length + 1);
    }
    const url = git(repo, ['remote', 'get-url', remote]);
    const repository = url.replace(/\.git$/, '').match(/[:/]([^/:]+\/[^/]+)$/)?.[1]?.toLowerCase();
    if (!repository) return null;
    const matches = pulls.filter(p => p.branch === branch && p.repository === repository);
    return matches.find(p => p.state === 'OPEN') || matches[0] || null;
  } catch { return null; }
}

// ---------------------------------------------------------------- changes panel (GUI): what a session's checkout
// has changed, and the three steps after: commit, push, pull request.
const NUM = (v) => (v === '-' ? 0 : Number(v) || 0);
function lineCount(file) {
  try { const st = fs.statSync(file); if (!st.isFile() || st.size > 2_000_000) return 0; const t = fs.readFileSync(file, 'utf8'); return t ? t.split('\n').length - (t.endsWith('\n') ? 1 : 0) : 0; } catch { return 0; }
}
export function changes(dir) {
  if (!has(dir, ['rev-parse', '--is-inside-work-tree'])) return { git: false };
  const branch = git(dir, ['branch', '--show-current']) || null;
  const hasHead = has(dir, ['rev-parse', '--verify', 'HEAD']);
  const stat = new Map();
  if (hasHead) for (const line of git(dir, ['diff', '--numstat', 'HEAD', '--']).split('\n').filter(Boolean)) {
    const [a, d, ...p] = line.split('\t'); stat.set(p.join('\t'), [NUM(a), NUM(d)]);
  }
  // raw, not trimmed: a status line starts with a meaningful space (" M file")
  const raw = execFileSync('git', ['-C', dir, 'status', '--porcelain=v1', '--untracked-files=all'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 });
  const files = raw.split('\n').filter(Boolean).slice(0, 500).map((line) => {
    const code = line.slice(0, 2), rest = line.slice(3), file = rest.includes(' -> ') ? rest.split(' -> ').pop() : rest;
    const clean = file.replace(/^"|"$/g, '');
    const [add, del] = code === '??' ? [lineCount(path.join(dir, clean)), 0] : stat.get(clean) || [0, 0];
    return { path: clean, status: code === '??' ? 'A' : code.trim()[0] || 'M', add, del };
  });
  let upstream = null, ahead = 0, behind = 0, base = null, baseAdd = 0, baseDel = 0;
  try { upstream = git(dir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']); } catch {}
  if (upstream) { try { [behind, ahead] = git(dir, ['rev-list', '--left-right', '--count', '@{u}...HEAD']).split(/\s+/).map(Number); } catch {} }
  try { base = git(dir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']); } catch {}
  if (!base) for (const b of ['origin/main', 'origin/master', 'main', 'master']) if (has(dir, ['rev-parse', '--verify', '--quiet', b])) { base = b; break; }
  if (base && hasHead && base.replace(/^origin\//, '') !== branch) {
    try { for (const line of git(dir, ['diff', '--numstat', `${base}...HEAD`]).split('\n').filter(Boolean)) { const [a, d] = line.split('\t'); baseAdd += NUM(a); baseDel += NUM(d); } } catch { base = null; }
  } else base = null;
  let remote = false; try { remote = !!git(dir, ['remote']); } catch {}
  // a linked worktree has its own git dir inside the main repo's; a branch with no upstream may still be on origin
  let worktree = false; try { worktree = path.resolve(dir, git(dir, ['rev-parse', '--git-dir'])) !== path.resolve(dir, git(dir, ['rev-parse', '--git-common-dir'])); } catch {}
  const published = !!upstream || (!!branch && has(dir, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`]));
  return { git: true, branch, upstream, worktree, published, ahead, behind, remote, files, add: files.reduce((n, f) => n + f.add, 0), del: files.reduce((n, f) => n + f.del, 0), base, baseAdd, baseDel };
}
const agit = async (cwd, args) => {
  try { return (await exec('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 5000, maxBuffer: 32 << 20 })).stdout.trim(); }
  catch (e) { throw new Error((e.stderr || e.message || '').toString().trim()); }
};
const ahas = async (cwd, args) => { try { await agit(cwd, args); return true; } catch { return false; } };
// the same, without blocking: the app's main process runs this each time the GUI shows a session
export async function changesAsync(dir) {
  if (!await ahas(dir, ['rev-parse', '--is-inside-work-tree'])) return { git: false };
  const branch = await agit(dir, ['branch', '--show-current']) || null;
  const hasHead = await ahas(dir, ['rev-parse', '--verify', 'HEAD']);
  const stat = new Map();
  if (hasHead) for (const line of (await agit(dir, ['diff', '--numstat', 'HEAD', '--'])).split('\n').filter(Boolean)) {
    const [a, d, ...p] = line.split('\t'); stat.set(p.join('\t'), [NUM(a), NUM(d)]);
  }
  // raw, not trimmed: a status line starts with a meaningful space (" M file")
  const raw = (await exec('git', ['-C', dir, 'status', '--porcelain=v1', '--untracked-files=all'], { encoding: 'utf8', timeout: 5000, maxBuffer: 32 << 20 })).stdout;
  const files = raw.split('\n').filter(Boolean).slice(0, 500).map((line) => {
    const code = line.slice(0, 2), rest = line.slice(3), file = rest.includes(' -> ') ? rest.split(' -> ').pop() : rest;
    const clean = file.replace(/^"|"$/g, '');
    const [add, del] = code === '??' ? [lineCount(path.join(dir, clean)), 0] : stat.get(clean) || [0, 0];
    return { path: clean, status: code === '??' ? 'A' : code.trim()[0] || 'M', add, del };
  });
  let upstream = null, ahead = 0, behind = 0, base = null, baseAdd = 0, baseDel = 0;
  try { upstream = await agit(dir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']); } catch {}
  if (upstream) { try { [behind, ahead] = (await agit(dir, ['rev-list', '--left-right', '--count', '@{u}...HEAD'])).split(/\s+/).map(Number); } catch {} }
  try { base = await agit(dir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']); } catch {}
  if (!base) for (const b of ['origin/main', 'origin/master', 'main', 'master']) if (await ahas(dir, ['rev-parse', '--verify', '--quiet', b])) { base = b; break; }
  if (base && hasHead && base.replace(/^origin\//, '') !== branch) {
    try { for (const line of (await agit(dir, ['diff', '--numstat', `${base}...HEAD`])).split('\n').filter(Boolean)) { const [a, d] = line.split('\t'); baseAdd += NUM(a); baseDel += NUM(d); } } catch { base = null; }
  } else base = null;
  let remote = false; try { remote = !!await agit(dir, ['remote']); } catch {}
  // a linked worktree has its own git dir inside the main repo's; a branch with no upstream may still be on origin
  let worktree = false; try { worktree = path.resolve(dir, await agit(dir, ['rev-parse', '--git-dir'])) !== path.resolve(dir, await agit(dir, ['rev-parse', '--git-common-dir'])); } catch {}
  const published = !!upstream || (!!branch && await ahas(dir, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`]));
  return { git: true, branch, upstream, worktree, published, ahead, behind, remote, files, add: files.reduce((n, f) => n + f.add, 0), del: files.reduce((n, f) => n + f.del, 0), base, baseAdd, baseDel };
}
export function commitAll(dir, message) {
  const text = String(message || '').trim();
  if (!text) throw new Error('Write a commit message first.');
  slow(dir, ['add', '-A', '--', '.']);
  slow(dir, ['commit', '-q', '-m', text]); // your hooks and signing run as they would in a terminal
  return { commit: git(dir, ['rev-parse', '--short', 'HEAD']) };
}
export async function pushBranch(dir) {
  const branch = git(dir, ['branch', '--show-current']);
  if (!branch) throw new Error('Check out a branch before pushing.');
  try { await exec('git', ['-C', dir, 'push', '-u', 'origin', branch], { timeout: 120000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }); }
  catch (e) { throw new Error((e.stderr || e.message || '').toString().trim().split('\n').pop()); }
  return { branch };
}
// the open pull request for this branch, or a new one filled from its commits
export async function pullRequest(dir) {
  const run = (args) => exec('gh', args, { cwd: dir, timeout: 60000 }).then((r) => r.stdout.trim());
  try { const url = JSON.parse(await run(['pr', 'view', '--json', 'url,state'])); if (url.state === 'OPEN') return { url: url.url, created: false }; } catch {}
  try { const out = await run(['pr', 'create', '--fill']); return { url: out.split('\n').filter((l) => /^https?:\/\//.test(l)).pop() || out, created: true }; }
  catch (e) { throw new Error((e.stderr || e.message || '').toString().trim().split('\n').pop() || 'Could not open a pull request. Is the GitHub CLI signed in?'); }
}
