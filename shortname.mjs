// A session's name in the sidebar: at most two words. Claude Haiku names it from what the session is about (Claude
// Code's own title, else the first thing you asked), once per title, and the name is kept in short-names.json.
// Until it answers (or with no `claude` around) the title's first two telling words stand in. A name you give a
// session yourself is never touched: that lives elsewhere (lib.mjs names).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { DATA, readJSON, writeJSON } from './lib.mjs';

const FILE = path.join(DATA, 'short-names.json');
const STOP = new Set('a an the and or but of to in on at for from with by into onto about as is are was were be been it its this that these those i me my we our you your please can could would should will let lets let\'s just now also so then there here how what why when where which who do does did make get go want need help hey hi ok okay some any all like able well wanna gonna try trying really basically actually'.split(' '));
const keyOf = (title) => crypto.createHash('sha1').update(title).digest('hex').slice(0, 16);
const words = (s) => String(s).replace(/[`*_#>[\](){}"“”'’.,;:!?…/\\|<>=+~^$%&@-]+/g, ' ').split(/\s+/).filter(Boolean);
const cap = (w) => (/^[a-z]/.test(w) && w.length > 1 ? w[0].toUpperCase() + w.slice(1) : w);

// the stand-in: the first two words that say something ("fix the login redirect loop" -> "Fix Login")
export function twoWords(title) {
  const all = words(title), keep = all.filter((w) => !STOP.has(w.toLowerCase()) && w.length > 1);
  return (keep.length ? keep : all).slice(0, 2).map(cap).join(' ').slice(0, 28);
}
// what the model said, made to fit: no quotes or punctuation, two words, short
export function tidy(answer) {
  const line = String(answer || '').split('\n').map((l) => l.trim()).find(Boolean) || '';
  return words(line.replace(/^(name|title)\s*:\s*/i, '')).slice(0, 2).map(cap).join(' ').slice(0, 28);
}

let cache = null;
const load = () => (cache ||= readJSON(FILE, {}));
const pending = new Set(), failed = new Set();
let running = 0;

const PROMPT = 'Reply with a name for the chat session below, for a sidebar. HARD LIMIT: two words maximum, usually a noun pair like "Login Fix", "File Popout", "Release Notes", "Theme Colors". Title Case, no quotes, no punctuation, nothing else.';
// the person's Claude setup stays out: no settings, hooks, MCP servers or tools, nothing saved as a session
function ask(title) {
  return new Promise((resolve) => {
    const bin = process.env.SYNAPSE_NAMER_CLAUDE || 'claude';
    const extra = [path.join(os.homedir(), '.local/bin'), path.join(os.homedir(), '.claude/local'), '/opt/homebrew/bin', '/usr/local/bin'];
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ANTHROPIC_(BASE_URL|MODEL|SMALL_FAST_MODEL|DEFAULT_\w+_MODEL|CUSTOM_HEADERS)|CLAUDE_CODE_SUBAGENT_MODEL)$/.test(k)));
    env.PATH = [env.PATH, ...extra].filter(Boolean).join(path.delimiter);
    env.SYNAPSE_EXTERNAL = '1';
    let out = '', child;
    try {
      child = spawn(bin, ['-p', '--model', 'haiku', '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence', '--output-format', 'text', '--system-prompt', PROMPT],
        { env, cwd: os.tmpdir(), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    } catch { return resolve(''); }
    const timer = setTimeout(() => child.kill(), 60_000);
    child.on('error', () => { clearTimeout(timer); resolve(''); });
    child.stdout.on('data', (d) => { out += d; if (out.length > 2000) child.kill(); });
    child.on('close', (code) => { clearTimeout(timer); resolve(code === 0 ? tidy(out) : ''); });
    child.stdin.end(`Session:\n\n${title.slice(0, 600)}`);
  });
}

async function generate(key, title) {
  pending.add(key); running++;
  try {
    const name = await ask(title);
    if (!name) { failed.add(key); return; }
    cache = { ...readJSON(FILE, {}), [key]: name }; // another process may have written meanwhile
    const keys = Object.keys(cache);
    if (keys.length > 2000) for (const k of keys.slice(0, keys.length - 2000)) delete cache[k];
    writeJSON(FILE, cache);
  } finally { pending.delete(key); running--; }
}

// the name to show for a title; `generate` (the app only, so the server and the app never both ask) asks Haiku for it
export function shortName(title, { generate: make = false } = {}) {
  const t = String(title || '').trim();
  if (!t) return '';
  const key = keyOf(t), known = load()[key];
  if (known) return known;
  if (make && !pending.has(key) && !failed.has(key) && running < 2 && process.env.SYNAPSE_NAMER !== 'off') {
    if (fs.existsSync(FILE)) cache = readJSON(FILE, {}); // the server may only read: pick up what the app wrote
    if (cache[key]) return cache[key];
    generate(key, t).catch(() => failed.add(key));
  } else if (!make && !pending.has(key)) cache = null; // read again next time
  return twoWords(t);
}
