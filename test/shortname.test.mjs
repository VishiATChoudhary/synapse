import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-shortname-'));
process.env.SYNAPSE_HOME = home;
// a stand-in for `claude`: answers like a chatty model would, and logs what it was asked
const fake = path.join(home, 'claude'), log = path.join(home, 'asked.log');
fs.writeFileSync(fake, `#!/bin/sh\ncat >> ${JSON.stringify(log)}\necho '"Login Redirect Fix."'\n`, { mode: 0o755 });
process.env.SYNAPSE_NAMER_CLAUDE = fake;
const { shortName, twoWords, tidy } = await import('../shortname.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('the stand-in is the first two telling words', () => {
  assert.equal(twoWords('fix the login redirect loop'), 'Fix Login');
  assert.equal(twoWords('I would like to be able to pop the files as well'), 'Pop Files');
  assert.equal(twoWords('Refactor `auth.ts` please'), 'Refactor Auth');
  assert.equal(twoWords(''), '');
});

test('a model answer is cut to two words, no quotes or punctuation', () => {
  assert.equal(tidy('"Login Redirect Fix."'), 'Login Redirect');
  assert.equal(tidy('Name: file popout\nmore'), 'File Popout');
});

test('the app asks Haiku once per title and keeps the name; a reader only reads', async () => {
  const title = 'Fix the login redirect loop on Safari';
  assert.equal(shortName(title), 'Fix Login', 'a reader shows the stand-in and asks nothing');
  assert.equal(fs.existsSync(log), false);
  assert.equal(shortName(title, { generate: true }), 'Fix Login', 'the stand-in shows while Haiku answers');
  for (let i = 0; i < 50 && !fs.existsSync(path.join(home, 'short-names.json')); i++) await sleep(100);
  assert.equal(shortName(title, { generate: true }), 'Login Redirect');
  assert.equal(shortName(title), 'Login Redirect');
  assert.equal(fs.readFileSync(log, 'utf8').match(/Session:/g).length, 1, 'asked once');
});
