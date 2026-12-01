import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { mergedInto, readSettings, saveSettings, setupWorktree, worktreeState, overlaps, lossReport, keepIgnored, catchUp, runtimeNote, portFor, matches } from '../app/worktree-setup.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
const write = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };

function repo() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-setup-')));
  const remote = path.join(root, 'remote.git'), main = path.join(root, 'shop');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(root, 'clone', '-q', remote, main);
  write(path.join(main, '.gitignore'), '.env*\nnode_modules/\ndist/\nsecret.key\n');
  write(path.join(main, 'package.json'), '{"name":"shop"}');
  write(path.join(main, 'a.js'), 'a\n');
  git(main, 'add', '-A'); git(main, 'commit', '-qm', 'init'); git(main, 'push', '-q', 'origin', 'HEAD:main');
  git(main, 'remote', 'set-head', 'origin', 'main');
  write(path.join(main, '.env'), 'DATABASE_URL=postgres://localhost:5432/shop\nAPI_KEY=abc\n');
  write(path.join(main, 'app/.env.local'), 'X=1\n');
  write(path.join(main, 'node_modules/left-pad/index.js'), 'module.exports = 1;\n');
  return { root, main };
}

test('globs: * stays in a folder, **/ crosses them', () => {
  assert.ok(matches('app/.env', ['**/.env']));
  assert.ok(matches('.env', ['**/.env']));
  assert.ok(!matches('src/x.js', ['.env*']));
  assert.ok(!matches('a/.env', ['.env']));
});

test('settings: found in the project, then what the repo saves', () => {
  const { main } = repo();
  const s = readSettings(main);
  assert.equal(s.database, '{project}_{branch}', 'DATABASE_URL in .env means a database per worktree');
  assert.match(s.install, /npm install/);
  assert.equal(s.saved, false);
  const saved = saveSettings(main, { portFrom: 4100, include: '.env, config/*.local', setup: 'scripts/x.sh' });
  assert.equal(saved.portFrom, 4100);
  assert.deepEqual(saved.include, ['.env', 'config/*.local']);
  assert.equal(saved.saved, true);
  assert.throws(() => saveSettings(main, { setup: '../../evil.sh' }), /inside the project/);
});

test('setup: copies ignored files, clones node_modules, gives a port and database, runs the setup script', async () => {
  const { root, main } = repo();
  write(path.join(main, '.synapse/setup.sh'), 'echo "port=$PORT db=$DATABASE_NAME" > setup-ran.txt\n');
  git(main, 'add', '.synapse'); git(main, 'commit', '-qm', 'setup'); git(main, 'push', '-q', 'origin', 'HEAD:main');
  const dir = path.join(root, 'wt-a');
  git(main, 'worktree', 'add', '-q', '-b', 'feature/search', dir, 'origin/main');
  const settings = { ...readSettings(main), install: '', portFrom: 45110 };
  const registry = path.join(root, 'ports.json');
  const seen = [];
  const r = await setupWorktree({ repo: main, dir, branch: 'feature/search', settings, registry, choose: { modules: true, script: true }, onStep: (s) => seen.push(s) });
  const st = Object.fromEntries(r.steps.map((s) => [s.id, s.state]));
  assert.equal(st.copy, 'done');
  assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8').includes('API_KEY=abc'), true);
  assert.equal(fs.readFileSync(path.join(dir, 'app/.env.local'), 'utf8'), 'X=1\n');
  if (process.platform === 'darwin') { assert.equal(st.modules, 'done'); assert.ok(fs.existsSync(path.join(dir, 'node_modules/left-pad/index.js'))); }
  assert.equal(st.runtime, 'done');
  const local = fs.readFileSync(path.join(dir, '.env.local'), 'utf8');
  assert.match(local, /PORT=4511\d/);
  assert.match(local, /DATABASE_URL=postgres:\/\/localhost:5432\/shop_feature_search/);
  assert.equal(st.install, 'skip');
  assert.equal(st.script, 'done');
  assert.match(fs.readFileSync(path.join(dir, 'setup-ran.txt'), 'utf8'), /port=4511\d db=shop_feature_search/);
  assert.ok(seen.length > 5, 'steps reported as they go');
  assert.match(runtimeNote(dir), /own place to run.*PORT=4511\d/);
  // setting up again keeps the same port and rewrites only its own block
  fs.appendFileSync(path.join(dir, '.env.local'), 'MINE=1\n');
  const again = await setupWorktree({ repo: main, dir, branch: 'feature/search', settings, registry, choose: { copy: false, modules: false, script: false } });
  assert.equal(again.values.PORT, r.values.PORT);
  const after = fs.readFileSync(path.join(dir, '.env.local'), 'utf8');
  assert.equal(after.split('>>> synapse worktree').length, 2, 'one block');
  assert.match(after, /MINE=1/);
});

test('by default a new worktree is ready at once: files and a port, no node_modules, install or script', async () => {
  const { root, main } = repo();
  write(path.join(main, '.synapse/setup.sh'), 'touch setup-ran.txt\n');
  git(main, 'add', '.synapse'); git(main, 'commit', '-qm', 'setup'); git(main, 'push', '-q', 'origin', 'HEAD:main');
  const dir = path.join(root, 'wt-fast');
  git(main, 'worktree', 'add', '-q', '-b', 'fast', dir, 'origin/main');
  const s = readSettings(main);
  assert.equal(s.cloneModules, false); assert.equal(s.runInstall, false); assert.equal(s.runScript, false);
  const t0 = Date.now();
  const r = await setupWorktree({ repo: main, dir, branch: 'fast', settings: { ...s, install: 'sleep 5' }, registry: path.join(root, 'p.json') });
  assert.ok(Date.now() - t0 < 2000, 'quick');
  const st = Object.fromEntries(r.steps.map((x) => [x.id, x.state]));
  assert.deepEqual(st, { copy: 'done', modules: 'skip', runtime: 'done', install: 'skip', script: 'skip' });
  assert.ok(fs.existsSync(path.join(dir, '.env')) && !fs.existsSync(path.join(dir, 'node_modules')) && !fs.existsSync(path.join(dir, 'setup-ran.txt')));
});

test('ports: two worktrees never get the same one', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-ports-'));
  const reg = path.join(root, 'p.json');
  fs.mkdirSync(path.join(root, 'a')); fs.mkdirSync(path.join(root, 'b'));
  const a = await portFor(reg, path.join(root, 'a'), 45200), b = await portFor(reg, path.join(root, 'b'), 45200);
  assert.notEqual(a, b);
  assert.equal(await portFor(reg, path.join(root, 'a'), 45200), a);
});

test('board: changed, ahead and behind, unpushed, merged by squash, overlap', async () => {
  const { root, main } = repo();
  const a = path.join(root, 'wt-a'), b = path.join(root, 'wt-b'), c = path.join(root, 'wt-c');
  git(main, 'worktree', 'add', '-q', '-b', 'a', a, 'origin/main');
  git(main, 'worktree', 'add', '-q', '-b', 'b', b, 'origin/main');
  git(main, 'worktree', 'add', '-q', '-b', 'c', c, 'origin/main');
  write(path.join(a, 'a.js'), 'a changed\n'); git(a, 'commit', '-qam', 'a1');
  write(path.join(a, 'new.txt'), 'x');
  write(path.join(b, 'a.js'), 'b changed\n');
  // c is squash-merged into main
  write(path.join(c, 'c.txt'), 'c\n'); git(c, 'add', '-A'); git(c, 'commit', '-qm', 'c1');
  git(main, 'checkout', '-q', 'main'); git(main, 'merge', '-q', '--squash', 'c'); git(main, 'commit', '-qm', 'squash c'); git(main, 'push', '-q', 'origin', 'HEAD:main');
  const base = 'origin/main';
  const sa = await worktreeState(main, { path: a, branch: 'a' }, base);
  assert.equal(sa.changed, 1); assert.equal(sa.ahead, 1); assert.equal(sa.behind, 1); assert.equal(sa.unpushed, 1); assert.equal(sa.merged, false);
  const sc = await worktreeState(main, { path: c, branch: 'c' }, base);
  assert.equal(sc.merged, true, 'a squash merge counts as merged');
  const sb = await worktreeState(main, { path: b, branch: 'b' }, base);
  assert.equal(sb.merged, false, 'a branch with no commits of its own is not merged');
  const o = await overlaps([sa, { path: b, branch: 'b' }, sc], base);
  assert.deepEqual(o, [{ a: 'a', b: 'b', files: ['a.js'] }]);
});

test('removal: reports what would be lost, keeps ignored files that cannot be made again', async () => {
  const { root, main } = repo();
  const a = path.join(root, 'wt-a');
  git(main, 'worktree', 'add', '-q', '-b', 'a', a, 'origin/main');
  fs.copyFileSync(path.join(main, '.env'), path.join(a, '.env'));
  write(path.join(a, '.env.local'), 'TOKEN=only-here\n');
  write(path.join(a, 'secret.key'), 'k');
  write(path.join(a, 'dist/out.js'), 'built');
  write(path.join(a, 'b.js'), 'new file\n');
  write(path.join(a, 'a.js'), 'edit\n'); git(a, 'commit', '-qam', 'local commit');
  const r = await lossReport(main, a);
  assert.equal(r.commits.length, 1);
  assert.deepEqual(r.changes, ['b.js']);
  assert.deepEqual(r.ignored.sort(), ['.env.local', 'secret.key'], 'the .env equal to main and dist/ are not lost');
  assert.ok(r.regenerable.includes('dist'));
  const into = keepIgnored(a, r.ignored, path.join(root, 'removed', 'a'));
  assert.equal(fs.readFileSync(path.join(into, '.env.local'), 'utf8'), 'TOKEN=only-here\n');
});

test('catch up: rebases onto main, or changes nothing on a conflict', async () => {
  const { root, main } = repo();
  const a = path.join(root, 'wt-a');
  git(main, 'worktree', 'add', '-q', '-b', 'a', a, 'origin/main');
  write(path.join(a, 'mine.txt'), '1\n'); git(a, 'add', '-A'); git(a, 'commit', '-qm', 'mine');
  write(path.join(main, 'theirs.txt'), '1\n'); git(main, 'add', '-A'); git(main, 'commit', '-qm', 'theirs'); git(main, 'push', '-q', 'origin', 'HEAD:main');
  assert.deepEqual(await catchUp(a, 'origin/main'), { ok: true });
  assert.ok(fs.existsSync(path.join(a, 'theirs.txt')));
  write(path.join(a, 'a.js'), 'mine\n'); git(a, 'commit', '-qam', 'a mine');
  write(path.join(main, 'a.js'), 'theirs\n'); git(main, 'commit', '-qam', 'a theirs'); git(main, 'push', '-q', 'origin', 'HEAD:main');
  const head = git(a, 'rev-parse', 'HEAD');
  const r = await catchUp(a, 'origin/main');
  assert.equal(r.ok, false); assert.match(r.error, /conflicts with origin\/main in a\.js/);
  assert.equal(git(a, 'rev-parse', 'HEAD'), head, 'nothing changed');
});

test('merged: a multi-commit branch squashed into main counts, a branch with more work after does not', async () => {
  const { root, main } = repo();
  const a = path.join(root, 'wt-a');
  git(main, 'worktree', 'add', '-q', '-b', 'multi', a, 'origin/main');
  write(path.join(a, 'one.txt'), '1\n'); git(a, 'add', '-A'); git(a, 'commit', '-qm', 'one');
  write(path.join(a, 'two.txt'), '2\n'); git(a, 'add', '-A'); git(a, 'commit', '-qm', 'two');
  assert.equal(await mergedInto(main, 'multi', 'origin/main'), false);
  git(main, 'merge', '-q', '--squash', 'multi'); git(main, 'commit', '-qm', 'squash multi'); git(main, 'push', '-q', 'origin', 'HEAD:main');
  assert.equal(await mergedInto(main, 'multi', 'origin/main'), true, 'squash of two commits');
  write(path.join(a, 'three.txt'), '3\n'); git(a, 'add', '-A'); git(a, 'commit', '-qm', 'three');
  assert.equal(await mergedInto(main, 'multi', 'origin/main'), false, 'new work after the merge');
});
