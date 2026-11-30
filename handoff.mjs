// One thread across agents: switching a chat from one agent to another (Claude to Codex...) writes the conversation
// so far to ~/.synapse/handoffs/<key>.{json,md}. The new agent's first prompt names the .md to read; the GUI shows
// the .json's messages in place of that prompt, under a divider, so the chat reads as one thread.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA } from './lib.mjs';

const DIR = path.join(DATA, 'handoffs');
const NAMES = { claude: 'Claude', codex: 'Codex', opencode: 'OpenCode', antigravity: 'Antigravity', gemini: 'Gemini' };
export const HANDOFF = /^Synapse handoff ([a-f0-9]{16}):/;
const MD_MAX = 200_000;

export function writeHandoff({ kind, name, model, title, messages }, to) {
  const key = crypto.randomBytes(8).toString('hex');
  fs.mkdirSync(DIR, { recursive: true });
  const kept = messages.map((m) => ({ ...m, text: String(m.text || '').slice(0, 16_000) }));
  fs.writeFileSync(path.join(DIR, `${key}.json`), JSON.stringify({ kind, name, model: model || '', title: title || '', at: Date.now(), messages: kept }));
  // what the next agent reads: who said what, newest last; the oldest go first when it is too long
  const who = NAMES[kind] || kind;
  let lines = kept.filter((m) => !m.tool && m.text.trim()).map((m) => `### ${m.role === 'user' ? 'User' : who}\n\n${m.text.trim()}\n`);
  let total = lines.reduce((n, l) => n + l.length, 0), dropped = 0;
  while (total > MD_MAX && lines.length > 2) { total -= lines.shift().length; dropped++; }
  const md = path.join(DIR, `${key}.md`);
  fs.writeFileSync(md, `# Conversation so far, with ${who}${model ? ` (${model})` : ''}\n\n${dropped ? `(${dropped} older messages left out.)\n\n` : ''}${lines.join('\n')}`);
  const prompt = `Synapse handoff ${key}: the user switched this conversation from ${who}${model ? ` (${model})` : ''} to you, ${NAMES[to] || to}. ` +
    `Everything said so far is in ${md}. Read it, then carry on: if the user's last request is not finished, continue it; otherwise reply in one short line that you have the context and are ready.`;
  return { key, md, prompt };
}

// the messages of a chat with any handoff prompt replaced by the conversation before it plus a divider
export function expandHandoffs(messages) {
  const out = [];
  for (const m of messages) {
    const hit = m.role === 'user' && !m.tool && HANDOFF.exec(String(m.text || ''));
    if (!hit) { out.push(m); continue; }
    let h = null;
    try { h = JSON.parse(fs.readFileSync(path.join(DIR, `${hit[1]}.json`), 'utf8')); } catch {}
    if (h?.messages) out.push(...h.messages);
    out.push({ ...m, handoff: { from: NAMES[h?.kind] || h?.kind || 'another agent', model: h?.model || '' }, text: '' });
  }
  return out;
}

// a handed-over thread keeps its name: the title the chat had before, for a first prompt that is a handoff
export function handoffTitle(text) {
  const hit = HANDOFF.exec(String(text || '').trim());
  if (!hit) return null;
  try { return JSON.parse(fs.readFileSync(path.join(DIR, `${hit[1]}.json`), 'utf8')).title || ''; } catch { return ''; }
}
