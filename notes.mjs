// A project's local agent notes: AGENTS.local.md in the project's main checkout, kept out of git through
// .git/info/exclude (never the shared .gitignore). Every agent Synapse knows gets it at session start (hook.mjs),
// whatever worktree it runs in. The project's own AGENTS.md (or CLAUDE.md) is shown next to it, read-only.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const LOCAL = 'AGENTS.local.md';
const MAX = 64_000;

// the folder the notes belong to: the main checkout of the repository dir is in (a worktree shares its project's
// notes), else dir itself
export function projectRoot(dir) {
  if (!dir || !fs.existsSync(dir)) return null;
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim();
    if (path.basename(common) === '.git') return path.dirname(common);
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim() || dir;
  } catch { return dir; }
}

const read = (file) => { try { const st = fs.statSync(file); return st.isFile() ? fs.readFileSync(file, 'utf8').slice(0, MAX) : null; } catch { return null; } };

export function notes(dir) {
  const root = projectRoot(dir);
  if (!root) return null;
  const local = path.join(root, LOCAL);
  const shared = ['AGENTS.md', 'CLAUDE.md'].map((n) => path.join(root, n)).find((f) => read(f) !== null) || null;
  return { root, local: { path: local, text: read(local) ?? '', exists: read(local) !== null }, shared: shared && { path: shared, name: path.basename(shared), text: read(shared) } };
}

// keep the file out of git for this clone only
function exclude(root) {
  const gitDir = path.join(root, '.git');
  try { if (!fs.statSync(gitDir).isDirectory()) return; } catch { return; }
  const file = path.join(gitDir, 'info', 'exclude');
  const now = read(file) ?? '';
  if (now.split('\n').some((l) => l.trim() === `/${LOCAL}` || l.trim() === LOCAL)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${now}${now && !now.endsWith('\n') ? '\n' : ''}/${LOCAL}\n`);
}

export function saveLocal(dir, text) {
  const root = projectRoot(dir);
  if (!root) throw new Error('That folder is gone');
  if (typeof text !== 'string' || text.length > MAX) throw new Error('Too long');
  const file = path.join(root, LOCAL);
  if (!text.trim()) { try { fs.unlinkSync(file); } catch {} return { path: file, exists: false }; }
  exclude(root);
  fs.writeFileSync(file, text.endsWith('\n') ? text : `${text}\n`);
  return { path: file, exists: true };
}

// what an agent starting in cwd is told, or '' when the project has no local notes
export function sessionNote(cwd) {
  const n = notes(cwd);
  const text = n?.local.text.trim();
  if (!text) return '';
  return `The user's local notes for this project (${n.local.path}, kept on this machine and out of git). Follow them like the project's AGENTS.md:\n\n${text}`;
}

// a worktree Synapse set up has its own port (and database) in .env.local, between Synapse's markers
// (app/worktree-setup.mjs): the agent starting there is told, so parallel dev servers and databases never collide
export function worktreeNote(cwd) {
  let top = cwd;
  try { top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim() || cwd; } catch {}
  const text = read(path.join(top, '.env.local')) || '';
  const m = /# >>> synapse worktree[^\n]*\n([\s\S]*?)# <<< synapse worktree/.exec(text);
  if (!m) return '';
  const values = m[1].trim().split('\n').filter(Boolean).join(', ');
  return `This is a git worktree with its own place to run, in .env.local: ${values}. Run dev servers on that PORT and use that database, never another worktree's, so parallel work does not collide.`;
}
