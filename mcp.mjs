#!/usr/bin/env node
// Synapse MCP server (stdio, JSON-RPC 2.0, no dependencies). Works with any MCP-capable agent:
// Claude Code, Codex, Amp, OpenCode, Copilot CLI, Gemini CLI.
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { agentForProcess, DATA, listAgents, readAgentMessages, formatMessages } from './lib.mjs';
import * as ops from './ops.mjs';
import * as plan from './plan.mjs';
import * as remote from './remote.mjs';
import * as account from './account.mjs';

const INSTRUCTIONS = `Synapse connects you to other coding agents running on this machine (Claude, Codex, Antigravity, OpenCode, ...),
and to agents on friends' machines that they share with you (multiplayer; those show an "owner" and can only be read).
The user links agents on the Synapse canvas, or you can link yourself with synapse_link.
- Call synapse_inbox at the start of each task and after finishing a step: other agents may have messaged you.
- Use synapse_peers to see who you are linked to, synapse_read to read a linked agent's recent work,
  and synapse_send to ask or tell a linked agent something.
- To get context from an agent on someone else's machine: synapse_people lists the user's trusted people,
  synapse_request asks one of them to share an agent with you (they accept or deny in their Synapse app),
  synapse_requests shows the answer. Once accepted, read it with synapse_read name@owner.
- To work something out with other agents (any kind: Claude, Codex, ...), start a shared plan with synapse_plan_start
  (a goal and the agents to plan with). Members add notes and tasks, claim and finish tasks with synapse_plan_update;
  every change reaches the others. synapse_plan shows the plan. When a plan message arrives, read the plan and answer
  on it before going on.
- If their agent is shared for talk, synapse_ask name@owner puts a question to it and waits for the answer;
  later answers arrive in synapse_inbox. synapse_end closes the conversation. If it is shared for reading only
  (through a request), synapse_ask asks its owner to allow questions (status "requested", not an error: do not retry); a note arrives in synapse_inbox once they allow it.
- synapse_browser drives a browser inside Synapse that the user watches and is signed in to. When the user means
  "the browser" or a page they opened in Synapse, use it rather than Claude in Chrome or another browser. Use it for web tasks
  (checking a page, a signed-in dashboard, testing a web app); the user allows each new site once. To sign in, use
  action login: the user's vault fills it after they approve; never ask the user for a password.
- synapse_image and synapse_video make pictures and short videos with the user's OpenAI or Gemini key. Put the "show"
  line they return in your reply: the Synapse chat shows the image or plays the video in place.`;

const agentArg = { type: 'string', description: 'Agent name or id (prefix is fine)' };
const TOOLS = [
  { name: 'synapse_peers', description: 'Show which agents you are linked to. Set all=true to list every live agent.',
    inputSchema: { type: 'object', properties: { all: { type: 'boolean' } } }, run: (me, a) => ops.peers(me, a) },
  { name: 'synapse_link', description: 'Link yourself with another agent. direction: "in" (it shares with you), "out" (you share with it) or "both" (default).',
    inputSchema: { type: 'object', properties: { agent: agentArg, direction: { type: 'string', enum: ['in', 'out', 'both'] } }, required: ['agent'] },
    run: (me, a) => ops.link(me, a.agent, a.direction) },
  { name: 'synapse_unlink', description: 'Remove links between you and an agent.',
    inputSchema: { type: 'object', properties: { agent: agentArg }, required: ['agent'] }, run: (me, a) => ops.unlink(me, a.agent) },
  { name: 'synapse_read', description: 'Read the recent conversation of an agent that shares context with you.',
    inputSchema: { type: 'object', properties: { agent: agentArg, max_chars: { type: 'number' } }, required: ['agent'] },
    run: (me, a) => ops.readContext(me, a.agent, a.max_chars) },
  { name: 'synapse_send', description: 'Send a message to an agent you are linked with.',
    inputSchema: { type: 'object', properties: { agent: agentArg, message: { type: 'string' } }, required: ['agent', 'message'] },
    run: (me, a) => ops.send(me, a.agent, a.message) },
  { name: 'synapse_inbox', description: 'Fetch messages other agents sent you (each is returned once).',
    inputSchema: { type: 'object', properties: {} }, run: (me) => ops.inbox(me) },
  { name: 'synapse_plan_start', description: 'Start a shared plan with other agents on this machine, of any kind (Claude, Codex, Antigravity, OpenCode, ...). Links you with them and sends them the goal; they answer with synapse_plan_update.',
    inputSchema: { type: 'object', properties: {
      goal: { type: 'string', description: 'What the plan is for' },
      agents: { type: 'array', items: { type: 'string' }, description: 'Agents to plan with: names or ids (synapse_peers all=true lists them)' },
      tasks: { type: 'array', items: { type: 'string' }, description: 'First tasks, if you already have some' } }, required: ['goal', 'agents'] },
    run: (me, a) => plan.start(me, a) },
  { name: 'synapse_plan', description: 'Show a shared plan you are on: goal, members, tasks with owners, and the notes so far. Without id, your latest plan and a list of the others.',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'Plan id or its first characters' } } },
    run: (me, a) => plan.list(me, a) },
  { name: 'synapse_plan_update', description: 'Change a shared plan; the other members get the change. Give any of: note (an idea, concern, question or answer), add_tasks, claim (a task number you will do), done (a task number you finished), reopen, close. Without id, your latest plan.',
    inputSchema: { type: 'object', properties: {
      id: { type: 'string' }, note: { type: 'string' },
      add_tasks: { type: 'array', items: { type: 'string' } },
      claim: { type: 'number' }, done: { type: 'number' }, reopen: { type: 'number' }, close: { type: 'boolean' } } },
    run: (me, a) => plan.update(me, a) },
  { name: 'synapse_ask', description: 'Ask an agent on a friend\'s machine a question. It is answered by a copy of that agent with no tools, from what it already knows. Waits up to 90 s; later answers arrive in synapse_inbox. If the agent is shared with you for reading only through a request, this asks its owner to allow questions and returns status "requested".',
    inputSchema: { type: 'object', properties: {
      agent: { type: 'string', description: 'Their agent, as name@owner or name@handle' },
      question: { type: 'string' },
      conversation: { type: 'string', description: 'Continue this conversation (default: the open one with that agent)' } }, required: ['agent', 'question'] },
    run: (me, a) => ops.ask(me, a.agent, a.question, { conversation: a.conversation }) },
  { name: 'synapse_end', description: "End a conversation with a friend's agent.",
    inputSchema: { type: 'object', properties: { conversation: { type: 'string' } }, required: ['conversation'] },
    run: (me, a) => ops.endTalk(me, a.conversation) },
  { name: 'synapse_people', description: "List the user's trusted people (Synapse accounts you can send a synapse request to once trustsYou is true), and addedYou: people who trust the user but the user has not trusted back.",
    inputSchema: { type: 'object', properties: {} }, run: () => people() },
  { name: 'synapse_request', description: "Ask a trusted person to share one of their agents' context with you. They accept or deny in their Synapse app.",
    inputSchema: { type: 'object', properties: {
      to: { type: 'string', description: 'Trusted person: handle, @handle, email or name' },
      target: { type: 'string', description: 'Which of their agents, in words (e.g. "the api agent", "auth refactor")' },
      note: { type: 'string', description: 'Why you need it, shown to them' } }, required: ['to'] },
    run: async (me, a) => {
      const r = await account.sendRequest({ to: a.to, agent: me, target: a.target, note: a.note });
      return { request: r.id, to: r.to?.name || r.to?.handle || a.to, status: r.status,
        next: `Sent. Wait for ${r.to?.name || a.to} to accept in their Synapse app (check with synapse_requests). Once accepted, their agent shows up in synapse_peers with an owner and you read it with synapse_read <name>@<owner>.` };
    } },
  { name: 'synapse_requests', description: 'Status of synapse requests you sent and received.',
    inputSchema: { type: 'object', properties: {} }, run: () => account.requests().then(({ incoming, outgoing }) => ({
      outgoing: outgoing.map((r) => ({ id: r.id, to: r.to?.name || r.to?.handle, agent: r.agent?.name, status: r.status, shared: (r.shared || []).map((x) => x.name) })),
      incoming: incoming.map((r) => ({ id: r.id, from: r.from?.name || r.from?.handle, agent: r.agent?.name, target: r.target, status: r.status, note: 'The user accepts or denies this in the Synapse app.' })),
    })) },
  { name: 'synapse_browser', description: `Use the browser inside the Synapse app. The user watches it next to your chat and is signed in to their sites there, so you can use their sessions (never ask for passwords). Each agent has its own tabs.
Actions: open (url) opens a page; read gives the page's title, text and its numbered elements, embedded frames (like a card form) and components included (offset reads further down a long page's text); click (ref, or x and y from a screenshot; double, button right) and type (ref, text, submit; replace false adds to what is there) act on an element by its number from the last read; select (ref, option) picks a choice in a dropdown; hover (ref or x, y) for menus that open on hover; drag (ref or x, y to to_ref or to_x, to_y) for drag and drop and sliders; upload (ref, files: full paths) gives files to an upload field or the button that opens one; press (key: Enter, Tab, Escape, ArrowDown, or a combination like Shift+Tab, Meta+A); scroll (direction up/down/left/right); find (text) looks for text in the page and scrolls to it; wait (text, gone, seconds) waits for text to show up or go, or a few seconds; back; forward; screenshot; downloads lists what the browser downloaded (into ~/Downloads/Synapse; results also say when an action downloads a file); login (user, optional) signs in with the user's saved login for the site, from their vault: Synapse fills it in after the user approves, and you never see the password (logins lists which users are saved for the site); new_tab (url); tabs; select_tab (tab); close_tab (tab); status.
The page's pop-up boxes (alert, confirm, prompt, "leave this page?") are answered OK for you and reported in "dialogs"; pass dialog "dismiss" to cancel instead, and answer for a prompt's text.
The first time you open a site, the user is asked to allow it: the call waits for their answer. If the user takes over the browser, actions fail until they hand it back. Only works while the Synapse app is open.`,
    inputSchema: { type: 'object', properties: {
      action: { type: 'string', enum: ['open', 'read', 'click', 'type', 'select', 'hover', 'drag', 'upload', 'find', 'wait', 'downloads', 'press', 'scroll', 'back', 'forward', 'screenshot', 'login', 'logins', 'new_tab', 'tabs', 'select_tab', 'close_tab', 'status'] },
      url: { type: 'string' }, user: { type: 'string', description: 'For login: which saved user, when the vault has several for the site' }, ref: { type: 'number', description: 'Element number from the last read' }, text: { type: 'string' }, option: { type: 'string', description: 'For select: the text of the choice' },
      x: { type: 'number' }, y: { type: 'number' }, to_ref: { type: 'number' }, to_x: { type: 'number' }, to_y: { type: 'number' },
      double: { type: 'boolean' }, button: { type: 'string', enum: ['left', 'right'] }, replace: { type: 'boolean' },
      files: { type: 'array', items: { type: 'string' }, description: 'For upload: full paths' },
      gone: { type: 'boolean', description: 'For wait: until the text is gone' }, seconds: { type: 'number', description: 'For wait: at most this long (30 max)' },
      offset: { type: 'number', description: 'For read: start the text this many characters in' },
      dialog: { type: 'string', enum: ['accept', 'dismiss'], description: 'How to answer a pop-up box this action brings up (default accept)' }, answer: { type: 'string', description: 'Text for a prompt box' },
      submit: { type: 'boolean', description: 'Press Enter after typing' }, key: { type: 'string' }, direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] }, tab: { type: 'string' },
    }, required: ['action'] },
    run: (me, a) => browser(me, a) },
  { name: 'synapse_image', description: 'Generate an image from a text prompt (OpenAI gpt-image or Google Gemini, with the user\'s API key in Synapse). Returns the saved file and a "show" line: put it in your reply and the Synapse chat shows the image. If it returns status "working", call again with the job id.',
    inputSchema: { type: 'object', properties: mediaArgs('image') }, run: (me, a) => media(me, 'image', a) },
  { name: 'synapse_video', description: 'Generate a short video (4 to 12 seconds) from a text prompt (Google Veo or OpenAI Sora, with the user\'s API key in Synapse). Takes one to five minutes: it returns status "working" and a job id; call again with job to wait. When done, put the "show" line in your reply and the Synapse chat plays it.',
    inputSchema: { type: 'object', properties: { ...mediaArgs('video'), seconds: { type: 'number', description: 'Length in seconds, 4 to 12 (default 8)' } } }, run: (me, a) => media(me, 'video', a) },
];
function mediaArgs(kind) {
  return {
    prompt: { type: 'string', description: `What the ${kind} should show, in detail` },
    aspect: { type: 'string', enum: ['square', 'landscape', 'portrait'], description: kind === 'video' ? 'Default landscape' : 'Default square' },
    provider: { type: 'string', enum: kind === 'video' ? ['google', 'openai'] : ['openai', 'google'], description: 'Optional; default: whichever key the user has' },
    path: { type: 'string', description: 'Optional: where to save it, relative to your project folder (like assets/hero.png). Default: Synapse\'s media folder' },
    job: { type: 'string', description: 'A job id from an earlier call that returned status "working": waits for that one instead of starting a new one' },
  };
}
// images and video are made by the Synapse app (app/media.mjs), with the keys it keeps; it says where in ~/.synapse/media.json
async function media(me, action, args) {
  let at;
  try { at = JSON.parse(fs.readFileSync(path.join(DATA, 'media.json'), 'utf8')); } catch { throw new Error('The Synapse app is not running. Ask the user to open Synapse.'); }
  let res;
  try {
    res = await fetch(`http://127.0.0.1:${at.port}/act`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${at.token}` }, body: JSON.stringify({ agent: me.id, action, args }), signal: AbortSignal.timeout(90_000) });
  } catch { throw new Error('Could not reach the Synapse app. Is it open?'); }
  const body = await res.json().catch(() => ({}));
  if (body.error) throw new Error(body.error);
  return body.value;
}

// The orchestrator's tools (app/orchestrator.mjs): only the agent the user pinned as orchestrator gets them, and the
// app checks every call is from it. The app answers through a local endpoint named in ~/.synapse/orchestrator.json.
const ORCH_DIR = path.join(DATA, 'orchestrator');
const sessionArg = { type: 'string', description: 'Session id (desktop-...) or name, from synapse_orch_sessions' };
const placeArgs = { project: { type: 'string', description: 'Project name, from synapse_orch_sessions' }, worktree: { type: 'string', description: 'Worktree name or branch; omit for the main checkout' } };
const startArgs = { kind: { type: 'string', description: 'Agent: claude, codex, antigravity, opencode, ... (synapse_orch_sessions lists the installed ones). Default: the orchestrator\'s own kind' }, prompt: { type: 'string', description: 'First prompt for the new session' }, model: { type: 'string', description: 'Model id, optional' } };
const ORCH_TOOLS = [
  { name: 'synapse_orch_sessions', description: 'Every open project with its worktrees, and every session in Synapse: id, name, agent kind, project, worktree, branch, status (working, waiting, idle, exited) and last activity.',
    inputSchema: { type: 'object', properties: {} }, run: (me) => orch(me, 'sessions') },
  { name: 'synapse_orch_read', description: 'Read the recent conversation of one session, to tell what it is doing, what it decided, whether it is stuck or done.',
    inputSchema: { type: 'object', properties: { session: sessionArg, max_chars: { type: 'number' } }, required: ['session'] },
    run: async (me, a) => {
      const found = await orch(me, 'find', { session: a.session });
      const agent = found.synapseId && listAgents().find((x) => x.id === found.synapseId);
      if (!agent) return { session: found.id, name: found.name, kind: found.kind, context: '(Synapse has not found this agent\'s conversation yet. Try again in a moment, or ask it with synapse_orch_prompt.)' };
      const { messages } = readAgentMessages(agent);
      return { agent: { name: found.name, kind: found.kind, cwd: agent.cwd }, context: messages.length ? formatMessages(messages, Math.min(Number(a.max_chars) || 12000, 40000)) : '(No readable transcript for this agent type yet.)' };
    } },
  { name: 'synapse_orch_start', description: 'Start a new session in an open project or worktree. It opens in the background; the user sees it in the sidebar.',
    inputSchema: { type: 'object', properties: { ...placeArgs, ...startArgs } }, run: (me, a) => orch(me, 'start', a) },
  { name: 'synapse_orch_prompt', description: 'Send a message to a running session, as if the user typed it.',
    inputSchema: { type: 'object', properties: { session: sessionArg, text: { type: 'string' } }, required: ['session', 'text'] }, run: (me, a) => orch(me, 'prompt', a) },
  { name: 'synapse_orch_close', description: 'Close a session (and its forks). Ask the user first if it is working.',
    inputSchema: { type: 'object', properties: { session: sessionArg }, required: ['session'] }, run: (me, a) => orch(me, 'close', a) },
  { name: 'synapse_orch_worktree_open', description: 'Open a worktree in a project: an existing branch, or a new branch made from base (default: the remote\'s default branch). Give kind and/or prompt to start a session in it right away. A new one is set up first (files git leaves out, node_modules, its own port and database in .env.local, install, the project\'s setup script); setup: false skips that.',
    inputSchema: { type: 'object', properties: { project: placeArgs.project, branch: { type: 'string', description: 'Branch name (existing or new)' }, base: { type: 'string', description: 'For a new branch: the branch to start from' }, setup: { type: 'boolean', description: 'Default true: set a new worktree up before starting' }, ...startArgs }, required: ['project', 'branch'] },
    run: (me, a) => orch(me, 'worktree-open', a) },
  { name: 'synapse_orch_worktrees', description: 'The worktree board of a project: every worktree with changed files, commits ahead of and behind the base, commits not pushed, merged or not (squash merges too), its port, size and the agents in it; files two worktrees both change (they will conflict); and which merged, idle ones can be cleaned up.',
    inputSchema: { type: 'object', properties: { project: placeArgs.project }, required: ['project'] }, run: (me, a) => orch(me, 'worktrees', a) },
  { name: 'synapse_orch_worktree_check', description: 'What removing a worktree would lose (commits not pushed, uncommitted files, ignored files not in the main checkout), and whether it is blocked by a working agent. Run before synapse_orch_worktree_close.',
    inputSchema: { type: 'object', properties: { ...placeArgs }, required: ['project', 'worktree'] }, run: (me, a) => orch(me, 'worktree-check', a) },
  { name: 'synapse_orch_worktree_catchup', description: 'Rebase a worktree onto its project\'s base branch (fetched first; uncommitted changes come along). On a conflict nothing changes and the files are named: then ask the agent working there to rebase and resolve it.',
    inputSchema: { type: 'object', properties: { ...placeArgs }, required: ['project', 'worktree'] }, run: (me, a) => orch(me, 'worktree-catchup', a) },
  { name: 'synapse_orch_worktree_tidy', description: 'Remove every merged, idle worktree of a project (no agent, nothing uncommitted, no commit for a day; synapse_orch_worktrees lists them as canCleanUp). Branches are kept. Ask the user first.',
    inputSchema: { type: 'object', properties: { project: placeArgs.project }, required: ['project'] }, run: (me, a) => orch(me, 'worktree-tidy', a) },
  { name: 'synapse_orch_worktree_settings', description: 'How new worktrees of a project are set up (.synapse/worktrees.json in the repo): include (files git leaves out to copy, globs), install (command), setup (script path in the repo), portFrom, database (name pattern with {project} and {branch}), cloneModules, compose, tidyMerged. Without patch it reads them; with patch it saves (tell the user, it is a file in their repo).',
    inputSchema: { type: 'object', properties: { project: placeArgs.project, patch: { type: 'object', description: 'Settings to change' } }, required: ['project'] }, run: (me, a) => orch(me, 'worktree-settings', a) },
  { name: 'synapse_orch_worktree_close', description: 'Delete a worktree: its sessions close and the folder is removed. With safe deletion on (the default), uncommitted work is committed to its branch first and ignored files that cannot be made again (.env.local...) are kept in ~/.synapse/removed. It refuses while an agent works there. Run synapse_orch_worktree_check first and tell the user what would be lost; get their yes.',
    inputSchema: { type: 'object', properties: { ...placeArgs, force: { type: 'boolean', description: 'Only when safe deletion is off and the user agreed to lose uncommitted changes' } }, required: ['worktree'] },
    run: (me, a) => orch(me, 'worktree-close', a) },
  { name: 'synapse_orch_integrations', description: 'What the user\'s agents are connected to: connectors (MCP servers every agent gets: name, status, which agents), the presets that can be added in one step, Claude plugins (installed ones, plus matches for search), and which API keys are saved (never the keys).',
    inputSchema: { type: 'object', properties: { search: { type: 'string', description: 'Find plugins whose name or description has this' } } }, run: (me, a) => orch(me, 'integrations', a) },
  { name: 'synapse_orch_connector_add', description: 'Add an MCP server for all the user\'s agents (Claude Code, Codex, OpenCode). Give what you have: a preset name (linear, notion, github, stripe, ...), a server URL, a command (npx -y some-mcp, claude mcp add ..., codex mcp add ...), or a JSON config with mcpServers. If it needs a sign-in, call synapse_orch_connector_login next. Never put a secret the user did not give you in it.',
    inputSchema: { type: 'object', properties: { add: { type: 'string', description: 'Preset, URL, command or JSON' } }, required: ['add'] }, run: (me, a) => orch(me, 'connector-add', a) },
  { name: 'synapse_orch_connector_login', description: 'Open the sign-in window for a connector that needs it (status needs-login or reconnect). The user signs in there; this waits until they do.',
    inputSchema: { type: 'object', properties: { connector: { type: 'string', description: 'Connector name' } }, required: ['connector'] }, run: (me, a) => orch(me, 'connector-login', a) },
  { name: 'synapse_orch_connector_remove', description: 'Remove a connector from every agent. Ask the user first.',
    inputSchema: { type: 'object', properties: { connector: { type: 'string' } }, required: ['connector'] }, run: (me, a) => orch(me, 'connector-remove', a) },
  { name: 'synapse_orch_plugin', description: 'Claude Code plugins: install, uninstall, enable or disable one (name@marketplace, from synapse_orch_integrations search), or add-marketplace with a GitHub repo (owner/repo) or git URL so its plugins can be installed.',
    inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['install', 'uninstall', 'enable', 'disable', 'add-marketplace'] }, plugin: { type: 'string', description: 'name@marketplace, or for add-marketplace the repo' } }, required: ['action', 'plugin'] },
    run: (me, a) => orch(me, 'plugin', a) },
  { name: 'synapse_orch_settings', description: 'Open Synapse Settings on a page for the user: keys (API keys: the user pastes keys there, never into the chat), connectors, agents, browser, logins, appearance, general.',
    inputSchema: { type: 'object', properties: { page: { type: 'string', enum: ['keys', 'connectors', 'agents', 'browser', 'logins', 'appearance', 'general'] } }, required: ['page'] }, run: (me, a) => orch(me, 'settings', a) },
];
async function orch(me, action, args = {}) {
  let at;
  try { at = JSON.parse(fs.readFileSync(path.join(DATA, 'orchestrator.json'), 'utf8')); } catch { throw new Error('The Synapse app is not running. Ask the user to open Synapse.'); }
  let res;
  try {
    res = await fetch(`http://127.0.0.1:${at.port}/act`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${at.token}` }, body: JSON.stringify({ agent: me.id, action, args }), signal: AbortSignal.timeout(150_000) });
  } catch { throw new Error('Could not reach the Synapse app. Is it open?'); }
  const body = await res.json().catch(() => ({}));
  if (body.error) throw new Error(body.error);
  return body.value;
}
// listed for the orchestrator only: it runs in its own folder, or it is the agent the app named
function isOrchestrator() {
  const real = (d) => { try { return fs.realpathSync(d); } catch { return path.resolve(d); } }; // /tmp and /private/tmp are one folder
  const dir = real(ORCH_DIR);
  const inside = (d) => { try { const r = real(d); return r === dir || r.startsWith(dir + path.sep); } catch { return false; } };
  if (inside(process.cwd()) || (process.env.PWD && inside(process.env.PWD))) return true;
  try { const at = JSON.parse(fs.readFileSync(path.join(DATA, 'orchestrator.json'), 'utf8')); const id = agentForProcess(process.ppid)?.id; return !!at.agent && at.agent === id; } catch { return false; }
}
const toolsFor = () => (isOrchestrator() ? [...TOOLS, ...ORCH_TOOLS] : TOOLS);

// the agent browser lives in the Synapse app (app/agent-browser.mjs); it says where in ~/.synapse/agent-browser.json
async function browser(me, { action, ...args }) {
  let at;
  try { at = JSON.parse(fs.readFileSync(path.join(DATA, 'agent-browser.json'), 'utf8')); } catch { throw new Error('The Synapse app is not running, so its browser is not available. Ask the user to open Synapse.'); }
  let res;
  try {
    res = await fetch(`http://127.0.0.1:${at.port}/act`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${at.token}` }, body: JSON.stringify({ agent: me.id, action, args }), signal: AbortSignal.timeout(180_000) });
  } catch { throw new Error('Could not reach the Synapse app\'s browser. Is Synapse open?'); }
  const body = await res.json().catch(() => ({}));
  if (body.error) throw new Error(body.error);
  const v = body.value || {};
  if (v.image) return { __content: [{ type: 'image', data: v.image, mimeType: v.mime || 'image/jpeg' }, { type: 'text', text: `Screenshot of ${v.url} (${v.width}x${v.height}). ${v.note || ''}`.trim() }] };
  if (v.elements !== undefined || v.text !== undefined) {
    // what happened besides the page: a note, the pop-up boxes it answered, files it downloaded or uploaded, a wait
    const also = [v.note && `Note: ${v.note}`, v.waited && `Wait: ${v.waited}`, v.uploaded && `Uploaded: ${v.uploaded.join(', ')}`,
      v.dialogs?.length && `Pop-up boxes:\n${v.dialogs.map((d) => `- ${d}`).join('\n')}`,
      v.downloads?.length && `Downloads:\n${v.downloads.map((d) => `- ${d.file} (${d.state}, ${d.bytes} bytes)`).join('\n')}`].filter(Boolean);
    return { __text: `# ${v.title || '(no title)'}\n${v.url}  (tab ${v.tab})\n${also.length ? `\n${also.join('\n')}\n` : ''}\n## Elements\n${v.elements || '(none)'}\n\n## Text\n${v.text || '(empty)'}` };
  }
  return v;
}

async function people() {
  const online = new Map(remote.friends().friends.map((f) => [f.name.toLowerCase(), f]));
  const [list, incoming] = await Promise.all([account.trusted(), account.incomingTrust().catch(() => [])]);
  const trusted = list.map((p) => {
    const f = online.get(String(p.name || '').toLowerCase()) || online.get(String(p.handle || '').toLowerCase());
    return { handle: p.handle, name: p.name, ...(p.pending ? { pending: 'invited, no account yet' } : {}), trustsYou: !!p.trustsYou, connected: !!f, online: !!f?.online, agentsSharedWithYou: f?.sharingWithYou || 0 };
  });
  const addedYou = incoming.map((p) => ({ handle: p.handle, name: p.name }));
  return { trusted, addedYou, ...(addedYou.length ? { note: 'People in addedYou trust the user. The user can trust them back in the Synapse app (or: synapse trust <handle>); ask before doing it for them.' } : {}) };
}

let me = null;
const self = () => {
  if (!me) me = agentForProcess(process.ppid);
  if (!me) throw new Error('Synapse could not identify this agent. Use the synapse CLI from your own shell; run "synapse agents" to list sessions without an identity.');
  return me;
};

const write = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  let req;
  try { req = JSON.parse(line); } catch { return; }
  const { id, method, params } = req;
  if (id === undefined) return; // notification
  try {
    if (method === 'initialize') {
      return write({ id, result: {
        protocolVersion: params?.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'synapse', version: '0.2.0' },
        instructions: INSTRUCTIONS,
      } });
    }
    if (method === 'ping') return write({ id, result: {} });
    if (method === 'tools/list') return write({ id, result: { tools: toolsFor().map(({ run, ...t }) => t) } });
    if (method === 'tools/call') {
      const tool = [...TOOLS, ...ORCH_TOOLS].find((t) => t.name === params?.name);
      if (!tool) return write({ id, error: { code: -32602, message: `Unknown tool ${params?.name}` } });
      try {
        const me = self();
        // a friend's agent: fetch what their machine sent since the last sync before reading it
        if (tool.name === 'synapse_read' && remote.isConnected()) await remote.sync({ timeout: 4000 }).catch(() => {});
        const out = await tool.run(me, params.arguments || {});
        if (out?.__content) return write({ id, result: { content: out.__content } });
        if (typeof out?.__text === 'string') return write({ id, result: { content: [{ type: 'text', text: out.__text }] } });
        const text = typeof out?.context === 'string'
          ? `# ${out.agent.name} (${out.agent.kind}, ${out.agent.cwd})\n\n${out.context}`
          : JSON.stringify(out, null, 2);
        return write({ id, result: { content: [{ type: 'text', text }] } });
      } catch (e) {
        return write({ id, result: { content: [{ type: 'text', text: e.message }], isError: true } });
      }
    }
    write({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (e) {
    write({ id, error: { code: -32603, message: e.message } });
  }
});
