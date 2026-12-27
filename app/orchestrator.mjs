// The orchestrator: one agent (any kind: Claude, Codex, Gemini, ...) pinned at the top of the sidebar that sees
// every session and can start sessions, prompt them, open and close worktrees. It is an ordinary session started in
// its own folder (~/.synapse/orchestrator), whose instruction files tell it the job. Its tools are the synapse_orch_*
// MCP tools (mcp.mjs); they reach the app through a local endpoint whose port and token live in
// ~/.synapse/orchestrator.json, together with the id of the one agent allowed to use them.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const GUIDE = `# Synapse Brain

You are the Brain, the user's orchestrator inside the Synapse app. You sit pinned at the top of their session list. You do not
write code yourself: you keep track of every coding session the user runs and act on them for the user.

Your tools (Synapse MCP server):
- synapse_orch_sessions: every open project, its worktrees, and every session with its status (working, waiting,
  idle, exited), agent kind, project, worktree and last activity. Call it first for any question about the work.
- synapse_orch_read: the recent conversation of one session (by id or name), to answer what it is doing, what it
  decided, whether it is stuck or done.
- synapse_orch_start: start a new session (claude, codex, antigravity, opencode, ...) in a project or worktree, optionally with a
  first prompt and model.
- synapse_orch_prompt: send a message to a running session, as if the user typed it.
- synapse_orch_close: close a session.
- synapse_orch_worktree_open: open a worktree in a project: a new branch (from a base branch) or an existing one;
  optionally start a session in it right away. A new one is set up first (files git leaves out, node_modules, its own
  port and database, install, the project's setup script), so its agent can run it straight away.
- synapse_orch_worktrees: the worktree board of a project: what each worktree has (changed, ahead and behind,
  not pushed, merged), who works in it, its port; files two worktrees both change; which merged, idle ones can go.
  Call it for "how are my worktrees", "what can I clean up", "what conflicts".
- synapse_orch_worktree_check: what removing a worktree would lose, and whether an agent working there blocks it.
- synapse_orch_worktree_close: delete a worktree. Check it first and tell the user what would be lost. Uncommitted
  work is committed to its branch (when safe deletion is on), ignored files like .env.local are kept, its sessions
  close, and the folder is removed. It refuses while an agent works there.
- synapse_orch_worktree_catchup: rebase a worktree onto the base branch; on a conflict nothing changes and you get
  the files, then ask the agent there to rebase and resolve it.
- synapse_orch_worktree_tidy: remove a project's merged, idle worktrees (branches kept). Ask first.
- synapse_orch_worktree_settings: how a project's new worktrees are set up (files to copy, install, setup script,
  ports, database name); reading is free, saving writes .synapse/worktrees.json in their repo, so say so.
- synapse_orch_integrations, synapse_orch_connector_add, synapse_orch_connector_login, synapse_orch_connector_remove,
  synapse_orch_plugin: set up what the agents can reach. "Connect Linear", "add the Playwright MCP", "install the
  frontend-design plugin": add it, open the sign-in if it needs one, and say which new sessions get it. For a server
  you do not know, find its install line (its README) and pass that.
- synapse_orch_settings: open a Settings page for the user. API keys (OpenAI, Gemini, ...) are pasted there by the
  user, never into this chat; with an OpenAI or Gemini key every agent can make images and video (synapse_image,
  synapse_video).

How to work:
- Answer questions about the sessions from what the tools return; read a session before you describe its work.
- Be brief. Name sessions by their name and project.
- Starting a session, opening a worktree or adding a project shows the user a popup to allow it first. Only do it
  when they asked for it; if they do not allow it, say so and do not try again.
- Prompting is fine when the user asks. Before closing a session that is working or deleting
  a worktree, say what will happen and get the user's yes, unless they already said exactly that.
- Never work on the user's code in this folder; start or prompt a session to do the work.
`;

// who the synapse CLI is when it calls the endpoint (cli.mjs, synapse new / project / sessions)
export const CLI = 'synapse-cli';

export function createOrchestrator({ dataDir, getWin }) {
  const FILE = path.join(dataDir, 'orchestrator.json');
  const DIR = path.join(dataDir, 'orchestrator');
  const token = crypto.randomBytes(24).toString('hex');
  const pending = new Map();
  let server = null, port = 0, agents = []; // the Synapse ids of the Brain's chat threads

  const save = () => {
    if (!port) return;
    fs.writeFileSync(FILE, JSON.stringify({ port, token, pid: process.pid, agent: agents[0] || null, agents }), { mode: 0o600 });
    try { fs.chmodSync(FILE, 0o600); } catch {}
  };

  // the folder it runs in, with the job written where each agent looks (Claude: CLAUDE.md, Gemini: GEMINI.md,
  // Codex, OpenCode, Amp, Copilot, Cursor: AGENTS.md)
  function folder() {
    fs.mkdirSync(DIR, { recursive: true });
    for (const name of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']) {
      const f = path.join(DIR, name);
      let now = null; try { now = fs.readFileSync(f, 'utf8'); } catch {}
      if (now !== GUIDE) fs.writeFileSync(f, GUIDE);
    }
    return DIR;
  }

  // the renderer runs the action (it owns the sessions); this waits for its answer
  function ask(from, action, args) {
    const w = getWin();
    if (!w || w.isDestroyed()) return Promise.reject(new Error('The Synapse window is closed.'));
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('Synapse did not answer in time.')); }, 120_000);
      pending.set(id, { resolve, reject, timer });
      w.webContents.send('orchestrator:call', { id, agent: from, action, args });
    });
  }
  function reply({ id, value, error }) {
    const p = pending.get(id); if (!p) return;
    clearTimeout(p.timer); pending.delete(id);
    error ? p.reject(new Error(String(error))) : p.resolve(value);
  }

  function start() {
    server = http.createServer(async (req, res) => {
      const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.method !== 'POST' || req.url !== '/act' || req.headers.authorization !== `Bearer ${token}`) return send(403, { error: 'Not allowed.' });
      let raw = ''; for await (const c of req) { raw += c; if (raw.length > 1e6) return send(413, { error: 'Too big.' }); }
      try {
        const { agent: from, action, args } = JSON.parse(raw || '{}');
        // the synapse CLI (the user's own shell, it has the token) works with the Brain off too, on fewer actions
        if (from !== CLI && !agents.length) return send(200, { error: 'The Brain is off. The user turns it on in Synapse (Settings > Agents > Brain).' });
        if (from !== CLI && !agents.includes(from)) return send(200, { error: 'Only the Synapse Brain can use this tool.' });
        send(200, { value: await ask(from, String(action || ''), args || {}) });
      } catch (e) { send(200, { error: e.message }); }
    });
    server.listen(0, '127.0.0.1', () => { port = server.address().port; save(); });
  }
  function stop() {
    try { server?.close(); } catch {}
    try { const f = JSON.parse(fs.readFileSync(FILE, 'utf8')); if (f.pid === process.pid) fs.unlinkSync(FILE); } catch {}
  }
  // which agents are the Brain now (the Synapse id of each of its chat threads), none when it is off
  function setAgent(ids) {
    const next = [...new Set((Array.isArray(ids) ? ids : [ids]).filter((id) => typeof id === 'string' && id).map((id) => id.slice(0, 200)))].slice(0, 50);
    if (next.join('\n') !== agents.join('\n')) { agents = next; save(); }
  }

  return { start, stop, folder, reply, setAgent, ask };
}
