import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { notes, saveLocal, sessionNote } from '../notes.mjs';

test('local agent notes live in the main checkout, out of git, and reach agents in worktrees', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'syn-notes-')));
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  execSync('git init -q && git commit -q --allow-empty -m i && git worktree add -q ../wt-' + path.basename(dir), { cwd: dir, env });
  const wt = path.join(path.dirname(dir), 'wt-' + path.basename(dir));
  assert.equal(sessionNote(wt), '');
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# shared');
  saveLocal(wt, 'Use pnpm.');
  const n = notes(wt);
  assert.equal(n.root, dir);
  assert.equal(n.local.text, 'Use pnpm.\n');
  assert.equal(n.shared.name, 'AGENTS.md');
  assert.match(sessionNote(wt), /Use pnpm\./);
  assert.equal(execSync('git status --porcelain', { cwd: dir }).toString().trim(), '?? AGENTS.md');
  saveLocal(dir, '  ');
  assert.equal(notes(dir).local.exists, false);
  fs.rmSync(wt, { recursive: true, force: true }); fs.rmSync(dir, { recursive: true, force: true });
});
