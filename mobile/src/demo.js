// Demo source: believable agents so the app runs without a paired laptop.
// Shapes match what the laptop sends: lib.mjs agents and readAgentMessages messages.
const now = Date.now();
const ago = (min) => new Date(now - min * 60_000).toISOString();
const say = (...rows) => rows.map(([role, text, tool, media], i) => ({ role, text, tool: !!tool, ts: ago(rows.length - i), ...(media ? { media } : {}) }));

// what an agent's screenshot and screen recording look like in its chat (bundled, so nothing is fetched)
const SHOT = { id: 'demo-shot', kind: 'image', asset: require('../assets/demo-checkout-shot.jpg') };
const WALKTHROUGH = {
  id: 'demo-walkthrough', kind: 'video', state: 'ready', name: 'checkout-walkthrough.mp4', duration: 6.1,
  asset: require('../assets/demo-checkout.mp4'), posterAsset: require('../assets/demo-checkout-poster.jpg'),
};

const PROJECTS = [
  { key: '/dev/acme-api', label: 'acme-api', color: '#2F5BEA' },
  { key: '/dev/acme-web', label: 'acme-web', color: '#E3A600' },
  { key: '/dev/acme-ml', label: 'acme-ml', color: '#00A36C' },
];

const AGENTS = [
  ['api-auth', 'claude', 0, null, say(
    ['user', 'Move session auth to short-lived JWTs with refresh rotation.'],
    ['assistant', '[Read: src/auth/session.ts]', true],
    ['assistant', '## Plan\n\n1. Add `refresh_tokens` table with **rotation + reuse detection**\n2. Issue 15 min access tokens\n3. Keep the cookie API unchanged for the web app\n\nStarting with the migration.'],
    ['assistant', '[Edit: migrations/0042_refresh_tokens.sql]', true],
  ), { question: 'Allow Claude to run `npm run migrate`?', options: ['Yes', 'Yes, and don\'t ask again', 'No'] }],
  ['rate-limit', 'codex', 0, 'rate-limit', say(
    ['user', 'Add per-tenant rate limits to the public API.'],
    ['assistant', '## Rate limits\n\nToken bucket per tenant in Redis, refilled every\nsecond. Limits live in `config/limits.yaml`.\n\n| Plan | Requests/min | Burst |\n|---|--:|--:|\n| Free | 60 | 20 |\n| Team | 600 | 200 |\n| Enterprise | 6000 | 2000 |\n\n### What changed\n\n- New `RateLimiter` middleware\n  - reads the tenant from the API key\n  - answers **429** with `Retry-After`\n- [x] 42 tests passing\n- [ ] load test on staging\n\n> Limits are per tenant, not per key, so one noisy key can starve the others.\n\nDocs: [rate limiting](https://example.com/docs/limits).'],
  )],
  ['auth-review', 'claude', 0, 'review', say(
    ['user', 'Review the auth branch before it merges.'],
    ['assistant', 'Two findings so far:\n\n- **P1** refresh token not revoked on password change\n- *P2* `iat` skew not tolerated'],
  )],
  ['checkout', 'claude', 1, null, say(
    ['user', 'Rebuild the checkout page on the new design system.'],
    ['assistant', 'Checkout now uses `<Stepper>` and `<PriceRow>`. Here it is after paying:', false, [SHOT]],
    ['assistant', '[Bash: record the checkout flow → checkout-walkthrough.mp4]', true, [WALKTHROUGH]],
    ['assistant', 'Recorded a walkthrough of the whole flow. The preview runs at http://localhost:5173/checkout and the notes are in docs/checkout.md. Waiting on the API for the new auth cookie.'],
  )],
  ['e2e', 'gemini', 1, 'e2e', say(
    ['user', 'Write Playwright tests for checkout.'],
    ['assistant', '8 specs written. `guest checkout` is flaky on slow CI, adding a wait on the payment iframe.'],
  )],
  ['ranking-eval', 'claude', 2, null, say(
    ['user', 'Run the ranking eval on the new embeddings.'],
    ['assistant', '**nDCG@10 0.412 → 0.447** (+8.5%). Biggest gain on long queries.'],
  )],
];

// what each sample session is about, as the computer reports it (its summary or first prompt)
const ABOUT = {
  'api-auth': 'Move session auth to short-lived JWTs with refresh rotation',
  'rate-limit': 'Per-tenant rate limits for the public API',
  'auth-review': 'Review the auth branch before it merges',
  checkout: 'Rebuild the checkout page on the new design system',
  e2e: 'Playwright tests for checkout',
  'ranking-eval': 'Ranking eval on the new embeddings',
};

const REPLIES = [
  'On it. Reading the relevant files first.',
  'Done. Tests pass locally, nothing pushed yet.',
  'Good call. I changed it and left a note in the PR description.',
];

export function createDemo(emit) {
  let n = 0;
  const state = {
    // a workspace's folders: its own (home) and its worktrees, as the computer reports them
    projects: PROJECTS.map((p) => ({ ...p, worktrees: [{ path: p.key, name: p.label, home: true },
      ...[...new Set(AGENTS.filter((a) => PROJECTS[a[2]] === p && a[3]).map((a) => a[3]))].map((w) => ({ path: `${p.key}/.worktrees/${w}`, name: w, home: false }))] })),
    kinds: ['claude', 'codex', 'gemini', 'opencode', 'cursor-agent'],
    agents: AGENTS.map(([name, kind, pi, worktree, messages, needs], i) => ({
      id: `demo-${name}`, kind, name, auto: name, about: ABOUT[name] || null, worktree, project: PROJECTS[pi], status: i === 1 ? 'busy' : 'idle', inApp: true,
      needs: needs || null, messages, updatedAt: now - i * 300_000,
    })),
  };
  // a shell tab on the computer: its screen, and a few commands it answers
  const prompt = '~/dev/acme-api (main) $ ';
  const shell = { id: 'sh-demo', kind: 'shell', shell: true, name: 'shell', about: null, worktree: null, project: PROJECTS[0], status: 'idle', inApp: true,
    needs: null, messages: [], updatedAt: now - 120_000, preview: { role: 'assistant', text: prompt.trim() },
    screen: { lines: [`${prompt}git status --short`, ' M src/auth/session.ts', '?? migrations/0042_refresh_tokens.sql', prompt], cursor: { x: prompt.length, y: 3 } } };
  state.agents.splice(1, 0, shell);
  const OUT = { ls: 'README.md  migrations  package.json  src  test', pwd: '/Users/you/dev/acme-api', 'git branch': '* main\n  rate-limit\n  review', whoami: 'you' };
  const typeIn = (text, out) => patch('sh-demo', (a) => {
    const lines = [...a.screen.lines.slice(0, -1), `${prompt}${text}`, ...(out == null ? [] : out.split('\n')), prompt].slice(-200);
    return { screen: { lines, cursor: { x: prompt.length, y: lines.length - 1 } }, preview: { role: 'assistant', text: prompt.trim() } };
  });
  const patch = (id, fn) => {
    state.agents = state.agents.map((a) => (a.id === id ? { ...a, ...fn(a), updatedAt: Date.now() } : a));
    emit({ ...state });
  };
  const push = (role, text, tool) => (a) => ({ messages: [...a.messages, { role, text, tool: !!tool, ts: new Date().toISOString() }] });
  // a turn: busy, a tool line, then a reply
  const work = (id, reply) => {
    patch(id, () => ({ status: 'busy' }));
    setTimeout(() => patch(id, push('assistant', '[Read: src/index.ts]', true)), 900);
    setTimeout(() => patch(id, (a) => ({ ...push('assistant', reply)(a), status: 'idle' })), 2400);
  };
  emit({ ...state });
  return {
    name: 'demo',
    async slash() {
      return { items: [
        { name: 'code-review', description: 'Review the current diff for bugs', sigil: '/', source: 'built-in' },
        { name: 'compact', description: 'Summarize the conversation to free context', sigil: '/', source: 'built-in' },
        { name: 'init', description: 'Write a CLAUDE.md for this project', sigil: '/', source: 'built-in' },
        { name: 'ship', description: 'Commit, push and open a pull request', sigil: '/', source: 'personal' },
      ] };
    },
    type(id, text) { typeIn(text, OUT[text.trim()] ?? (text.trim() ? `zsh: this is a sample shell, try ls or git branch` : null)); },
    keys(id, keys) { if (id === 'sh-demo' && keys.includes('ctrl-c')) typeIn('^C', null); if (id === 'sh-demo' && keys.includes('ctrl-l')) patch(id, () => ({ screen: { lines: [prompt], cursor: { x: prompt.length, y: 0 } } })); },
    send(id, text) {
      if (id === 'sh-demo') return this.type(id, text);
      patch(id, push('user', text));
      work(id, REPLIES[n++ % REPLIES.length]);
    },
    answer(id, option) {
      patch(id, (a) => ({ ...push('user', option)(a), needs: null }));
      work(id, 'Migration applied. Moving on to the token issuer.');
    },
    // sample links open a page on the Synapse site, so the whole flow can be tried without a computer
    share(id, target) {
      const share = { id: `demo-share-${Date.now()}`, kind: /^https?:/.test(target) ? 'site' : 'file', label: /^https?:/.test(target) ? target.replace(/^https?:\/\//, '') : target.split('/').pop(), target, url: 'https://heysynapse.dev', state: 'live', expires: Date.now() + 15 * 60_000, started: Date.now() };
      state.shares = [share, ...(state.shares || []).filter((s) => s.target !== target)];
      emit({ ...state });
      return Promise.resolve({ share });
    },
    extend(sid) {
      state.shares = (state.shares || []).map((s) => (s.id === sid ? { ...s, expires: Math.max(s.expires, Date.now()) + 15 * 60_000 } : s));
      emit({ ...state });
      return Promise.resolve({ share: state.shares.find((s) => s.id === sid) });
    },
    unshare(sid) { state.shares = (state.shares || []).filter((s) => s.id !== sid); emit({ ...state }); },
    rename(id, name) {
      const a = state.agents.find((x) => x.id === id);
      name = String(name || '').trim().slice(0, 48);
      if (name && state.agents.some((x) => x.id !== id && x.name.toLowerCase() === name.toLowerCase())) return Promise.resolve({ error: `another agent is already called "${name}"` });
      patch(id, () => ({ name: name || a.auto }));
      return Promise.resolve({ ok: true, name: name || a.auto });
    },
    stop(id) {
      patch(id, (a) => ({ ...push('assistant', 'Interrupted by user')(a), status: 'idle' }));
    },
    spawn({ cwd, kind, prompt }) {
      const project = state.projects.find((p) => p.worktrees.some((w) => w.path === cwd));
      const wt = project.worktrees.find((w) => w.path === cwd);
      const worktree = wt.home ? null : wt.name;
      const id = `demo-new-${Date.now()}`;
      state.agents = [{ id, kind, name: `${kind}-${worktree || project.label}`, worktree, project, status: 'idle', inApp: true, needs: null, messages: [], updatedAt: Date.now() }, ...state.agents];
      emit({ ...state });
      if (prompt) this.send(id, prompt);
      return id;
    },
  };
}
