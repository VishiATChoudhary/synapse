// Settings > Accounts (app/accounts.mjs): subscription accounts are sign-in folders sharing everything else with the
// agent's usual folder; key accounts are encrypted keys; a default per agent, or taking turns.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-accounts-'));
process.env.HOME = home; delete process.env.CODEX_HOME;
const { createAccounts } = await import('../app/accounts.mjs');
const fake = { isEncryptionAvailable: () => true, encryptString: (t) => Buffer.from(`enc:${t}`), decryptString: (b) => b.toString().replace(/^enc:/, '') };
fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{"theme":"dark"}');
fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { synapse: { command: 'x' } }, oauthAccount: { emailAddress: 'me@main' }, hasCompletedOnboarding: true }));
const accounts = createAccounts({ file: path.join(home, 'state', 'accounts.json'), dir: path.join(home, 'state', 'accounts'), safeStorage: fake,
  run: async (kind, args, env) => JSON.stringify({ loggedIn: true, email: `work@${path.basename(env.CLAUDE_CONFIG_DIR)}`, planTier: 'max_5x' }) });

test('a subscription account is its own sign-in folder, everything else shared', async () => {
  const a = await accounts.add({ kind: 'claude', type: 'login', name: 'Work' });
  const dir = path.join(home, 'state', 'accounts', a.id);
  assert.equal(fs.readlinkSync(path.join(dir, 'projects')), path.join(home, '.claude', 'projects'), 'history is shared');
  assert.equal(fs.readlinkSync(path.join(dir, 'settings.json')), path.join(home, '.claude', 'settings.json'));
  const own = JSON.parse(fs.readFileSync(path.join(dir, '.claude.json'), 'utf8'));
  assert.deepEqual(own.mcpServers, { synapse: { command: 'x' } }, 'MCP servers shared');
  assert.equal(own.oauthAccount, undefined, 'not signed in as the main account');
  assert.equal(own.hasCompletedOnboarding, undefined);
  assert.deepEqual(accounts.envFor('claude', a.id).env, { CLAUDE_CONFIG_DIR: dir });
  assert.equal(accounts.signin(a.id).args, 'auth login');
  const listed = (await accounts.check()).accounts.find((x) => x.id === a.id);
  assert.deepEqual(listed.signedIn, { email: `work@${a.id}`, org: '', plan: 'max_5x' });
  await assert.rejects(accounts.add({ kind: 'claude', type: 'login', name: 'work' }), /already/);
});

test('a key account brings its own key; Gemini is told to use it', async () => {
  const k = await accounts.add({ kind: 'gemini', type: 'key', key: 'GEMINI_API_KEY="AIzaSecret1234"' });
  assert.equal(k.last4, '1234'); assert.match(k.name, /Google Gemini key/);
  assert.deepEqual(accounts.envFor('gemini', k.id).env, { GEMINI_API_KEY: 'AIzaSecret1234', GOOGLE_GENERATIVE_AI_API_KEY: 'AIzaSecret1234', GEMINI_DEFAULT_AUTH_TYPE: 'gemini-api-key' });
  assert.ok(!fs.readFileSync(path.join(home, 'state', 'accounts.json'), 'utf8').includes('AIzaSecret1234'), 'stored encrypted');
  await assert.rejects(accounts.add({ kind: 'gemini', type: 'login' }), /API key/);
  await assert.rejects(accounts.add({ kind: 'codex', type: 'key', provider: 'anthropic', key: 'sk-ant-xxxxxxxx' }), /does not use/);
});

test('the default account, or taking turns over all of them', async () => {
  const b = await accounts.add({ kind: 'claude', type: 'key', key: 'sk-ant-abcdefgh' });
  const [work] = accounts.list().accounts.filter((a) => a.kind === 'claude' && a.type === 'login');
  assert.equal(accounts.pick('claude'), '');
  accounts.setDefault('claude', b.id); assert.equal(accounts.pick('claude'), b.id);
  accounts.setDefault('claude', 'rotate');
  assert.deepEqual([accounts.pick('claude'), accounts.pick('claude'), accounts.pick('claude'), accounts.pick('claude')], [work.id, b.id, '', work.id]);
  accounts.remove(work.id);
  assert.ok(!fs.existsSync(path.join(home, 'state', 'accounts', work.id)), 'its sign-in folder goes');
  assert.ok(fs.existsSync(path.join(home, '.claude', 'projects')), 'the shared folder stays');
  assert.equal(accounts.envFor('claude', work.id), null);
});
