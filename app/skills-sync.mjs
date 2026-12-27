// One set of skills for every agent. Each CLI reads its own folder (Claude ~/.claude/skills, Codex and OpenCode
// ~/.agents/skills or ~/.codex/skills, Antigravity ~/.gemini/config/skills), so a skill installed for one was missing
// in the others. This links every skill found in any of them into the folders of the others. It only ever adds
// links: a name a folder already has (a real skill or someone else's link) is left alone, and only the links made
// here are removed again, once the skill they point to is gone. What it made is kept in ~/.synapse/skills-links.json.
import fs from 'node:fs';
import path from 'node:path';

const isSkill = (dir) => { try { return fs.statSync(path.join(dir, 'SKILL.md')).isFile(); } catch { return false; } };
const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };

export function skillHomes(home) {
  return [
    { kind: 'claude', dir: path.join(home, '.claude', 'skills') },
    // Codex reads both; links go to ~/.agents/skills (OpenCode reads it too)
    { kind: 'codex', dir: path.join(home, '.agents', 'skills'), also: [path.join(home, '.codex', 'skills')] },
    { kind: 'antigravity', dir: path.join(home, '.gemini', 'config', 'skills') },
  ];
}

// every skill folder in the homes (and extra source folders): name -> real path, the first one found wins
function pool(homes, extra) {
  const found = new Map();
  for (const dir of [...homes.flatMap((h) => [h.dir, ...(h.also || [])]), ...extra]) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (name.startsWith('.') || found.has(name)) continue;
      const p = path.join(dir, name);
      if (!isSkill(p)) continue;
      const r = real(p); if (r) found.set(name, r);
    }
  }
  return found;
}

export function syncSkills({ home, dataDir, installed = () => true, extra = [] }) {
  const homes = skillHomes(home).filter((h) => installed(h.kind));
  const ledgerFile = path.join(dataDir, 'skills-links.json');
  let ledger = [];
  try { ledger = JSON.parse(fs.readFileSync(ledgerFile, 'utf8')); } catch {}
  const kept = [], made = [], removed = [];
  // links made earlier: drop the ones whose skill is gone (or that someone replaced)
  for (const link of ledger) {
    let st = null;
    try { st = fs.lstatSync(link); } catch { continue; }
    if (!st.isSymbolicLink()) continue;
    if (isSkill(link)) { kept.push(link); continue; }
    try { fs.unlinkSync(link); removed.push(link); } catch { kept.push(link); }
  }
  const skills = pool(homes, extra);
  for (const h of homes) {
    const has = new Set();
    for (const d of [h.dir, ...(h.also || [])]) { try { for (const n of fs.readdirSync(d)) has.add(n); } catch {} }
    for (const [name, target] of skills) {
      if (has.has(name)) continue;
      // a skill that lives inside this home already (under another name) is not linked twice
      if ([h.dir, ...(h.also || [])].some((d) => target.startsWith(`${real(d) || d}${path.sep}`))) continue;
      const link = path.join(h.dir, name);
      try { fs.mkdirSync(h.dir, { recursive: true }); fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir'); made.push(link); kept.push(link); } catch {}
    }
  }
  if (made.length || removed.length || kept.length !== ledger.length) {
    try { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(ledgerFile, JSON.stringify(kept, null, 2)); } catch {}
  }
  return { made, removed, skills: skills.size };
}
