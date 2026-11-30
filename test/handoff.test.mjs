import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SYNAPSE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'syn-handoff-'));
const { writeHandoff, expandHandoffs, handoffTitle } = await import('../handoff.mjs');

test('a handoff carries the thread over and the next chat shows it in place, under a divider', () => {
  const messages = [{ role: 'user', text: 'Fix the login', ts: '2026-11-29T10:00:00Z' }, { role: 'assistant', text: 'Done.', ts: '2026-11-29T10:01:00Z' }, { role: 'assistant', tool: true, text: '[Bash]', ts: '2026-11-29T10:00:30Z' }];
  const h = writeHandoff({ kind: 'claude', name: 'c', model: 'Opus 5.5', title: 'Fix the login', messages }, 'codex');
  assert.match(h.prompt, /^Synapse handoff [a-f0-9]{16}: the user switched this conversation from Claude \(Opus 5\.5\) to you, Codex\./);
  const md = fs.readFileSync(h.md, 'utf8');
  assert.match(md, /### User\n\nFix the login/); assert.match(md, /### Claude\n\nDone\./); assert.doesNotMatch(md, /\[Bash\]/);
  const out = expandHandoffs([{ role: 'user', text: h.prompt, ts: 'x' }, { role: 'assistant', text: 'Ready.', ts: 'y' }]);
  assert.deepEqual(out.map((m) => m.text), ['Fix the login', 'Done.', '[Bash]', '', 'Ready.']);
  assert.deepEqual(out[3].handoff, { from: 'Claude', model: 'Opus 5.5' });
  assert.equal(handoffTitle(h.prompt), 'Fix the login');
  assert.equal(handoffTitle('hello'), null);
});
