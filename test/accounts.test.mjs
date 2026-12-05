import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createAccounts, limitIn, resetFrom } from '../app/accounts.mjs';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), `synapse-acct-${p}-`));

// a stand-in for `claude auth login/status` and `codex login`: who is signed in where is kept in `logins`
function fakeCli(logins, { email = 'second@example.com' } = {}) {
  return (cmd, args, opts) => {
    const p = new EventEmitter();
    p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.stdin = { write: () => {} }; p.kill = () => p.emit('close', 1);
    const dir = opts.env.CLAUDE_CONFIG_DIR || opts.env.CODEX_HOME || 'default';
    setImmediate(() => {
      if (args.join(' ') === 'auth status --json') {
        const e = logins[dir];
        p.stdout.emit('data', JSON.stringify(e ? { loggedIn: true, email: e, subscriptionType: 'max' } : { loggedIn: false }));
      } else if (args[0] === 'login' || args.join(' ') === 'auth login') {
        p.stdout.emit('data', 'Opening browser to sign in…\nIf the browser didn\'t open, visit:\nhttps://claude.ai/oauth/authorize?x=1\n');
        logins[dir] = email;
        if (opts.env.CODEX_HOME) {
          const tok = ['h', Buffer.from(JSON.stringify({ email })).toString('base64url'), 's'].join('.');
          fs.writeFileSync(path.join(opts.env.CODEX_HOME, 'auth.json'), JSON.stringify({ tokens: { id_token: tok } }));
        }
      }
      p.emit('close', 0);
    });
    return p;
  };
}

function setup() {
  const data = tmp('data'), claude = tmp('claude'), codex = tmp('codex');
  fs.mkdirSync(path.join(claude, 'projects')); fs.mkdirSync(path.join(claude, 'sessions'));
  fs.writeFileSync(path.join(claude, 'settings.json'), '{"hooks":{}}');
  fs.writeFileSync(path.join(claude, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, oauthAccount: { emailAddress: 'me@example.com' }, mcpServers: { a: { command: 'x' } } }));
  fs.writeFileSync(path.join(claude, '.credentials.json'), 'secret');
  fs.mkdirSync(path.join(codex, 'sessions')); fs.writeFileSync(path.join(codex, 'auth.json'), '{}'); fs.writeFileSync(path.join(codex, 'config.toml'), 'model="x"');
  const logins = { default: 'me@example.com' };
  let t = Date.parse('2026-12-05T12:00:00Z');
  const acc = createAccounts({ dataDir: data, homes: { claude, codex }, run: fakeCli(logins), now: () => t });
  return { acc, data, claude, codex, logins, tick: (ms) => { t += ms; }, now: () => t };
}

test('an added Claude account shares everything but its login, and joins the end of the stack', async () => {
  const { acc, claude } = setup();
  const urls = [];
  const { done } = acc.add('claude', { onUrl: (u) => urls.push(u) });
  const a = await done;
  assert.equal(a.email, 'second@example.com');
  assert.deepEqual(urls, ['https://claude.ai/oauth/authorize?x=1']);
  const dir = acc.dirOf('claude', a.id);
  assert.equal(fs.readlinkSync(path.join(dir, 'projects')), path.join(claude, 'projects'));
  assert.equal(fs.readlinkSync(path.join(dir, 'sessions')), path.join(claude, 'sessions'));
  assert.equal(fs.readlinkSync(path.join(dir, 'settings.json')), path.join(claude, 'settings.json'));
  assert.ok(!fs.existsSync(path.join(dir, '.credentials.json')), 'the usual login is never shared');
  const own = JSON.parse(fs.readFileSync(path.join(dir, '.claude.json'), 'utf8'));
  assert.equal(own.oauthAccount, undefined);
  assert.equal(own.hasCompletedOnboarding, true);
  assert.deepEqual(own.mcpServers, { a: { command: 'x' } });
  const list = await acc.list();
  assert.deepEqual(list.claude.accounts.map((x) => x.email), ['me@example.com', 'second@example.com']);
  assert.deepEqual(acc.envFor('claude', a.id), { CLAUDE_CONFIG_DIR: dir });
  assert.deepEqual(acc.envFor('claude', 'default'), {});
});

test('new sessions take the first account with room; a limit moves them down the stack until it resets', async () => {
  const { acc, tick } = setup();
  const { id } = await acc.add('claude').done;
  assert.equal(acc.pick('claude'), 'default');
  const r = acc.limited('claude', 'default', 0);
  assert.equal(r.next, id); assert.equal(r.auto, true);
  assert.equal(acc.pick('claude'), id);
  // both resting: nothing to move to, a new session takes the one free soonest
  assert.equal(acc.limited('claude', id, Date.parse('2026-12-05T13:00:00Z')).next, null);
  assert.equal(acc.pick('claude'), id);
  tick(5 * 3_600_000 + 1);
  assert.equal(acc.pick('claude'), 'default');
  acc.move('claude', id, -1);
  assert.equal(acc.pick('claude'), id);
  acc.setAuto(false);
  assert.equal(acc.limited('claude', id, 0).auto, false);
});

test('Codex accounts read their email from the login, and the same login cannot be added twice', async () => {
  const { acc, codex } = setup();
  const a = await acc.add('codex').done;
  assert.equal(a.email, 'second@example.com');
  const dir = acc.dirOf('codex', a.id);
  assert.equal(fs.readlinkSync(path.join(dir, 'sessions')), path.join(codex, 'sessions'));
  assert.notEqual(fs.readFileSync(path.join(dir, 'auth.json'), 'utf8'), '{}');
  await assert.rejects(acc.add('codex').done, /already in the stack/);
  acc.remove('codex', a.id);
  assert.ok(!fs.existsSync(dir));
  assert.ok(fs.existsSync(path.join(codex, 'sessions')), 'removing an account never follows its links');
  assert.throws(() => acc.remove('codex', 'default'), /usual login stays/);
});

test('a sign-in that does not finish leaves nothing behind', async () => {
  const data = tmp('data');
  const acc = createAccounts({ dataDir: data, homes: { claude: tmp('claude') }, run: (cmd, args) => {
    const p = new EventEmitter(); p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.stdin = { write() {} }; p.kill = () => {};
    setImmediate(() => { if (args.includes('status')) p.stdout.emit('data', '{"loggedIn":false}'); p.emit('close', 1); });
    return p;
  } });
  await assert.rejects(acc.add('claude').done, /did not finish/);
  assert.deepEqual(fs.readdirSync(path.join(data, 'accounts')), []);
});

const line = (o) => JSON.stringify(o);
test('limitIn finds a Claude usage limit only when the conversation ends on it', () => {
  const f = path.join(tmp('t'), 'a.jsonl');
  const err = { type: 'assistant', isApiErrorMessage: true, error: 'rate_limit', timestamp: '2026-12-05T12:00:00Z', message: { content: [{ type: 'text', text: "You've hit your 5-hour limit · resets 2:10pm (America/Los_Angeles)" }] } };
  fs.writeFileSync(f, [line({ type: 'user', message: { content: 'hi' } }), line(err)].join('\n') + '\n');
  const hit = limitIn(f, 'claude');
  assert.equal(hit.at, Date.parse('2026-12-05T12:00:00Z'));
  assert.equal(new Date(hit.resetAt).toISOString(), '2026-12-05T22:10:00.000Z');
  fs.appendFileSync(f, line({ type: 'user', message: { content: 'continue' } }) + '\n');
  assert.equal(limitIn(f, 'claude'), null);
  // an agent quoting the message is not a limit
  fs.writeFileSync(f, line({ type: 'assistant', message: { content: [{ type: 'text', text: "You've hit your limit · resets 3pm" }] } }) + '\n');
  assert.equal(limitIn(f, 'claude'), null);
});

test('limitIn finds a Codex usage limit and its reset from the rate limit windows', () => {
  const f = path.join(tmp('t'), 'rollout.jsonl');
  fs.writeFileSync(f, [
    line({ type: 'event_msg', timestamp: '2026-12-05T11:00:00Z', payload: { type: 'task_started' } }),
    line({ type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 100, resets_at: 1796500000 }, secondary: { used_percent: 40, resets_at: 1797000000 } } } }),
    line({ type: 'event_msg', timestamp: '2026-12-05T11:05:00Z', payload: { type: 'task_complete', error: { message: 'Quota exceeded.', codex_error_info: 'usage_limit_exceeded' } } }),
  ].join('\n') + '\n');
  assert.deepEqual(limitIn(f, 'codex'), { at: Date.parse('2026-12-05T11:05:00Z'), resetAt: 1796500000 * 1000 });
  fs.appendFileSync(f, line({ type: 'event_msg', payload: { type: 'task_started' } }) + '\n');
  assert.equal(limitIn(f, 'codex'), null);
});

test('resetFrom reads the reset time in the zone it names', () => {
  const from = Date.parse('2026-12-05T12:00:00Z');
  assert.equal(new Date(resetFrom('resets 9am (Europe/Berlin)', from)).toISOString(), '2026-12-06T08:00:00.000Z');
  assert.equal(new Date(resetFrom('resets 2:30pm (Europe/Berlin)', from)).toISOString(), '2026-12-05T13:30:00.000Z');
  assert.equal(new Date(resetFrom('resets Dec 8, 9am (America/New_York)', from)).toISOString(), '2026-12-08T14:00:00.000Z');
  assert.equal(resetFrom('no time here', from), 0);
});
