// Find folders on this machine by name: the Add workspace dialog and `synapse find` / `synapse project add <name>`.
// One walk of your home folder (a few levels down, skipping caches, dependencies and system folders; inside a repo
// only the repos nested in it, not its own src or app) is kept for a minute, so typing searches it at once.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SKIP = new Set(['node_modules', 'Library', 'Applications', 'Pictures', 'Music', 'Movies', 'Public', 'vendor', 'venv', '.venv',
  '__pycache__', 'removed', 'dist', 'build', 'target', 'Pods', 'DerivedData', 'tmp', 'temp', 'cache', 'Caches', 'site-packages', 'AppData']);
// hidden folders are skipped, except these that people keep work in
const HIDDEN_OK = new Set(['.synapse', '.config']);
const DEPTH = 5, MAX_DIRS = 40_000, MAX_MS = 2500;

let index = null; // { root, at, dirs: [{ path, name, git }] }

function walk(root) {
  const dirs = [], start = Date.now();
  let queue = [{ dir: root, depth: 0, inRepo: false }], seen = 0;
  while (queue.length && seen < MAX_DIRS && Date.now() - start < MAX_MS) {
    const next = [];
    for (const { dir, depth, inRepo } of queue) {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      const git = dir !== root && entries.some((e) => e.name === '.git');
      // inside a repo its own folders (src, app, ...) are noise: only repos nested in it count
      if (dir !== root && (git || !inRepo)) dirs.push({ path: dir, name: path.basename(dir), git });
      seen++;
      if (depth >= DEPTH) continue;
      for (const e of entries) {
        if (!e.isDirectory() || e.isSymbolicLink()) continue;
        if (SKIP.has(e.name) || (e.name.startsWith('.') && !HIDDEN_OK.has(e.name))) continue;
        next.push({ dir: path.join(dir, e.name), depth: depth + 1, inRepo: inRepo || git });
      }
    }
    queue = next;
  }
  return dirs;
}

function folders(root) {
  if (!index || index.root !== root || Date.now() - index.at > 60_000) index = { root, at: Date.now(), dirs: walk(root) };
  return index.dirs;
}

// folders whose name matches: the whole name, then its start, then anywhere, then its letters in order; repos first
export function findFolders(query, { root = os.homedir(), limit = 30 } = {}) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  // a path ("~/code/x", "/Users/...") is looked up as it is
  if (/^[~/.]/.test(q)) {
    const p = path.resolve(String(query).trim().replace(/^~(?=$|\/)/, os.homedir()));
    try { if (fs.statSync(p).isDirectory()) return [{ path: p, name: path.basename(p), git: fs.existsSync(path.join(p, '.git')) }]; } catch {}
    return [];
  }
  const fuzzy = (name) => { let i = 0; for (const c of name) if (c === q[i]) i++; return i === q.length; };
  const scored = [];
  for (const d of folders(root)) {
    const n = d.name.toLowerCase();
    const rank = n === q ? 0 : n.startsWith(q) ? 1 : n.includes(q) ? 2 : d.path.toLowerCase().includes(q) ? 4 : fuzzy(n) ? 5 : -1;
    if (rank < 0) continue;
    scored.push({ ...d, rank: rank + (d.git ? 0 : 0.5) });
  }
  scored.sort((a, b) => a.rank - b.rank || a.path.split(path.sep).length - b.path.split(path.sep).length || a.path.localeCompare(b.path));
  return scored.slice(0, limit).map(({ path: p, name, git }) => ({ path: p, name, git }));
}
