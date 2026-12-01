import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { safeDeleteWorktree, deleteWorktree, listWorktrees, sweepRemoved } from '../app/worktrees.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
const gone = async (p, ms = 60000) => { const end = Date.now() + ms; while (fs.existsSync(p) && Date.now() < end) await new Promise((r) => setTimeout(r, 100)); return !fs.existsSync(p); };

function setup(files) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-remove-')));
  const repo = path.join(root, 'repo'), home = path.join(root, 'worktrees', 'repo');
  fs.mkdirSync(repo); fs.mkdirSync(home, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'init');
  const dir = path.join(home, 'feature');
  git(repo, 'worktree', 'add', '-q', '-b', 'feature', dir);
  // a node_modules like a real project's: many small files
  for (let i = 0; i < files / 250; i++) { const d = path.join(dir, 'node_modules', `p${i}`); fs.mkdirSync(d, { recursive: true }); for (let j = 0; j < 250; j++) fs.writeFileSync(path.join(d, `f${j}.js`), 'x'); }
  fs.writeFileSync(path.join(dir, 'work.txt'), 'not committed yet\n');
  return { root, repo, home, dir };
}

test('removing a worktree with a big node_modules is quick, saves the work, frees the branch', async () => {
  const { repo, dir } = setup(200000); // like a real project with node_modules (yours: 100k to 220k files)
  const t0 = Date.now();
  const r = safeDeleteWorktree(repo, dir);
  const took = Date.now() - t0;
  assert.ok(took < 4000, `took ${took} ms (git worktree remove would take many seconds and time out)`);
  assert.equal(r.saved, true); assert.equal(r.files, 1);
  assert.ok(git(repo, 'show', '--stat', 'feature').includes('work.txt'), 'the change is on the branch');
  assert.equal(listWorktrees(repo).some((w) => w.path === dir), false, 'git forgot the worktree');
  assert.equal(fs.existsSync(dir), false, 'the folder is gone from its place');
  git(repo, 'worktree', 'add', '-q', path.join(path.dirname(dir), 'again'), 'feature'); // the branch is free again
  assert.ok(await gone(fs.readdirSync(path.dirname(dir)).filter((n) => n.startsWith('.synapse-removed-')).map((n) => path.join(path.dirname(dir), n))[0] || '/nonexistent'), 'its files are deleted in the background');
});

test('without force, changes still stop a deletion; leftovers from a quit app are swept', async () => {
  const { repo, home, dir } = setup(250);
  assert.throws(() => deleteWorktree(repo, dir), /modified or untracked/);
  assert.ok(fs.existsSync(path.join(dir, 'work.txt')), 'nothing deleted');
  deleteWorktree(repo, dir, true);
  const left = path.join(home, '.synapse-removed-old-1'); fs.mkdirSync(path.join(left, 'x'), { recursive: true });
  sweepRemoved(path.dirname(home));
  assert.ok(await gone(left), 'swept');
});
