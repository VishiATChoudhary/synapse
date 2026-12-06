#!/usr/bin/env node
// synapse CLI: lets the agent running this command connect to and talk with other agents.
// Identity comes from the process tree, so it works from any agent's shell tool.
//
//   synapse peers [--all]              who you are linked to (and every live agent with --all)
//   synapse link <agent> [--in|--out]  link with an agent (default: both directions)
//   synapse unlink <agent>
//   synapse read <agent> [--max N]     read an agent's recent conversation (it must share with you)
//   synapse send <agent> <message...>  message a linked agent
//   synapse inbox                      messages sent to you
//   synapse plan [id]                  your latest shared plan (or that one); plans are with agents of any kind
//   synapse plan start "<goal>" <agent>...   start one; they are linked with you and get the goal
//   synapse plan note|task <text> | claim|done|reopen <n> | close   [--id id] change it; the others hear of it
//   synapse saved [id]                     list archived chats (⌘S in the app), or print one
//   synapse saved restore <id>             put an archived transcript back, byte for byte, to resume it
//   synapse saved archive <file> [--keep]  archive a finished chat's transcript (removed unless --keep)
//   synapse ask <agent> <question...> [--conversation id]   ask a friend's agent (name@owner) and wait for the answer
//   synapse end <conversation>         end a conversation with a friend's agent
//   synapse agents                     every live agent
//   synapse rename [agent] <new name>  rename an agent (yourself if no agent given); empty name resets
//   synapse rename-project <project> <new name>  rename a project (frame on the canvas); empty name resets
//   synapse ui                         start the canvas (http://localhost:4747)
//
// The Synapse app (it must be open; these show up in it straight away):
//   synapse projects                   open projects and their worktrees
//   synapse find <name>                folders on this machine with that name (repos first)
//   synapse project add [folder|name]  open a folder as a project (this one if none given; a name is looked up)
//   synapse project new <name>         make a new empty project
//   synapse project clone <url>        clone a repository as a project
//   synapse sessions                   every session in the app, with status
//   synapse new [agent] [prompt...] [--project p] [--worktree w] [--branch b] [--model m]
//                                      start a session (claude, codex, ...); in this folder unless a project is given;
//                                      --branch opens (or makes) that worktree first
//   synapse prompt <session> <text...> send a session a message, as if you typed it
//   synapse close <session>            close a session
//   synapse worktrees [--project p]    a project's worktrees (this folder's project by default)
//   synapse worktree close <name|branch|path> [--project p] [--force]
//                                      remove a worktree and end its sessions
//   synapse browser [profile|off]      the Chrome profile this folder's workspace opens (Claude in Chrome, Codex); no argument lists them
//
// Multiplayer (agents on a friend's machine):
//   synapse invite [--name me]         print an invite code for a friend
//   synapse join <code> [--name me]    accept a friend's invite
//   synapse friends                    who you are connected with, and whether they are online
//   synapse unfriend <friend>          disconnect from a friend
//   synapse talk <agent> on|off        let friends' agents ask this agent questions (a fork answers on this machine)
//   synapse sync                       exchange with friends now (the canvas does this every few seconds)
//
// Synapse accounts (trusted people and synapse requests, through Synapse Cloud):
//   synapse login [--email e]          sign in (email and password, or the browser for GitHub, Google, X)
//   synapse signup --email e [--name n]   create an account
//   synapse logout | whoami
//   synapse trust <email|@handle>      add a trusted person (people you can send requests to)
//   synapse untrust <who> | people     remove one | list them
//   synapse request <person> [--target "their api agent"] [--note why]   ask to read one of their agents
//   synapse share-workspace <person> [folder]   offer a whole workspace (every agent in it, now and later), read only
//   synapse workspaces                 workspaces you share whole, and with whom
//   synapse unshare-workspace <friend> [workspace]   stop sharing one
//   synapse requests                   requests you sent and received
//   synapse accept <id> [--agents a,b] [--no-talk] | deny <id> | cancel <id>
//                                      (accept lets their agent ask yours questions too, unless --no-talk)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA, FILES, readJSON, agentForProcess, listAgents, localAgents, findAgent, renameAgent, projectOf, renameProject } from './lib.mjs';
import * as ops from './ops.mjs';
import * as plan from './plan.mjs';
import * as remote from './remote.mjs';
import * as account from './account.mjs';
import * as saved from './saved.mjs';
import * as rooms from './rooms.mjs';
import { findFolders } from './folders.mjs';

const [cmd, ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter((a) => a.startsWith('--')));
const args = rest.filter((a) => !a.startsWith('--'));
const opt = (name, d) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : d; };

function whoami() {
  const me = agentForProcess(process.ppid);
  if (!me) throw new Error('Could not tell which agent is running this command. Set SYNAPSE_AGENT=<name or id>.');
  return me;
}

// a line from the terminal; hidden for passwords (raw mode, nothing echoed)
function ask(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    process.stderr.write(question);
    const stdin = process.stdin;
    if (!hidden || !stdin.isTTY) {
      let buf = '';
      const onData = (d) => { buf += d; const i = buf.indexOf('\n'); if (i >= 0) { stdin.removeListener('data', onData); stdin.pause(); resolve(buf.slice(0, i).trim()); } };
      stdin.setEncoding('utf8'); stdin.on('data', onData); stdin.resume();
      return;
    }
    let buf = '';
    stdin.setRawMode(true); stdin.setEncoding('utf8'); stdin.resume();
    const onData = (ch) => {
      if (ch === '\u0003') process.exit(130);
      if (ch === '\r' || ch === '\n') { stdin.setRawMode(false); stdin.removeListener('data', onData); stdin.pause(); process.stderr.write('\n'); return resolve(buf); }
      if (ch === '\u007f') buf = buf.slice(0, -1); else buf += ch;
    };
    stdin.on('data', onData);
  });
}

// sign in with the browser: GitHub, Google, X or email on the website, approved for this machine
async function deviceLogin() {
  const d = await account.deviceStart();
  console.error(`Open ${d.url} and approve this Mac (code ${d.userCode}).`);
  try { (await import('node:child_process')).execFile(process.platform === 'win32' ? 'explorer.exe' : 'open', [d.url], () => {}); } catch {}
  const end = Date.now() + d.expiresIn * 1000;
  while (Date.now() < end) {
    await new Promise((r) => setTimeout(r, (d.interval || 2) * 1000));
    const r = await account.devicePoll(d.deviceCode);
    if (r.status === 'approved') return r;
  }
  throw new Error('the sign-in code expired; run synapse login again');
}

// the running Synapse app: the same local endpoint the Brain uses (port and token in ~/.synapse/orchestrator.json)
async function app(action, args = {}) {
  let f;
  try { f = JSON.parse(fs.readFileSync(path.join(DATA, 'orchestrator.json'), 'utf8')); } catch { throw new Error('the Synapse app is not running. Open it, then try again.'); }
  try { process.kill(f.pid, 0); } catch (e) { if (e.code === 'ESRCH') throw new Error('the Synapse app is not running. Open it, then try again.'); }
  let r;
  try {
    r = await fetch(`http://127.0.0.1:${f.port}/act`, { method: 'POST', headers: { authorization: `Bearer ${f.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ agent: 'synapse-cli', action, args }), signal: AbortSignal.timeout(150_000) });
  } catch { throw new Error('could not reach the Synapse app. Is it open?'); }
  const out = await r.json().catch(() => ({ error: `the app answered ${r.status}` }));
  if (out.error) throw new Error(out.error);
  return out.value;
}
// words that are not flags or a flag's value (--project x)
const VALUE_FLAGS = new Set(['--project', '--worktree', '--branch', '--model', '--base', '--name', '--email', '--target', '--note', '--agents', '--conversation', '--id', '--max']);
const words = rest.filter((a, i) => !a.startsWith('--') && !VALUE_FLAGS.has(rest[i - 1]));

const shortRequest = (r) => ({ id: r.id, status: r.status, from: r.from?.handle, to: r.to?.handle, agent: r.agent?.name, target: r.target || undefined, note: r.note || undefined, shared: r.shared?.length ? r.shared.map((a) => a.name) : undefined });

try {
  let out;
  switch (cmd) {
    case 'login': {
      const email = opt('--email') || (flags.has('--browser') ? '' : await ask('Email (leave empty to sign in with the browser: GitHub, Google, X): '));
      if (!email) { out = await deviceLogin(); break; }
      const password = opt('--password') || process.env.SYNAPSE_PASSWORD || await ask('Password: ', { hidden: true });
      out = await account.login({ email, password });
      break;
    }
    case 'signup': {
      const email = opt('--email') || await ask('Email: ');
      const password = opt('--password') || process.env.SYNAPSE_PASSWORD || await ask('Password (8+ characters): ', { hidden: true });
      out = await account.signup({ email, password, name: opt('--name') });
      break;
    }
    case 'logout': out = await account.logout(); break;
    case 'whoami': {
      if (!account.account()) throw new Error('not signed in (synapse login)');
      out = { ...(await account.me()), cloud: account.cloudUrl() };
      break;
    }
    case 'trust': out = await account.trust(args.join(' ')); break;
    case 'untrust': out = await account.untrust(args.join(' ')); break;
    case 'people': out = await account.trusted(); break;
    case 'share-workspace': out = shortRequest(await account.shareWorkspace({ to: args[0], folder: args[1] || process.cwd() })); break;
    case 'workspaces': out = remote.sharedWorkspaces(); break;
    case 'browser': {
      const b = await import('./browsers.mjs');
      if (!args.length) out = { workspace: projectOf(process.cwd()).label, browser: b.browserFor(process.cwd()), profiles: b.chromeProfiles().map((p) => ({ dir: p.dir, name: p.name, email: p.email, claude: !!p.claude, codex: !!p.codex })) };
      else out = b.setBrowser(process.cwd(), ['off', 'none', 'any'].includes(args[0]) ? null : args.join(' '));
      break;
    }
    case 'unshare-workspace': out = remote.stopWorkspaceFor(args[0], args.slice(1).join(' ')); break;
    case 'request': out = shortRequest(await account.sendRequest({ to: args[0], agent: whoami(), target: opt('--target'), note: opt('--note') })); break;
    case 'requests': {
      const { incoming, outgoing } = await account.requests();
      out = { incoming: incoming.map(shortRequest), outgoing: outgoing.map(shortRequest) };
      break;
    }
    case 'accept': out = shortRequest(await account.accept(args[0], (opt('--agents') || '').split(',').map((x) => x.trim()).filter(Boolean), { talk: !flags.has('--no-talk') })); break;
    case 'deny': out = shortRequest(await account.deny(args[0])); break;
    case 'cancel': out = shortRequest(await account.cancel(args[0])); break;
    case 'peers': out = ops.peers(whoami(), { all: flags.has('--all') }); break;
    case 'link': out = ops.link(whoami(), args[0], flags.has('--in') ? 'in' : flags.has('--out') ? 'out' : 'both'); break;
    case 'unlink': out = ops.unlink(whoami(), args[0]); break;
    case 'read': {
      const me = whoami();
      if (remote.isConnected()) await remote.sync({ timeout: 4000 }).catch(() => {});
      out = ops.readContext(me, args[0], Number(opt('--max', 12000)));
      break;
    }
    case 'invite': out = await remote.invite({ name: opt('--name') }); break;
    case 'join': out = await remote.join(args[0], { name: opt('--name') }); break;
    case 'friends': out = remote.friends(); break;
    case 'unfriend': out = remote.unfriend(args.join(' ')); break;
    case 'sync': out = await remote.sync(); break;
    case 'send': out = ops.send(whoami(), args[0], args.slice(1).join(' ')); break;
    case 'inbox': out = ops.inbox(whoami()); break;
    case 'plan': {
      // plan [id] | plan start "<goal>" <agent>... | plan note|task|claim|done|reopen|close [--id id] <text or n>
      const [sub, ...more] = args, id = opt('--id');
      const words = more.filter((a) => a !== id);
      if (sub === 'start') out = plan.start(whoami(), { goal: words[0], agents: words.slice(1) });
      else if (sub === 'note') out = plan.update(whoami(), { id, note: words.join(' ') });
      else if (sub === 'task') out = plan.update(whoami(), { id, add_tasks: [words.join(' ')] });
      else if (['claim', 'done', 'reopen'].includes(sub)) out = plan.update(whoami(), { id, [sub]: Number(words[0]) });
      else if (sub === 'close') out = plan.update(whoami(), { id, close: true });
      else out = plan.list(whoami(), { id: sub });
      break;
    }
    case 'ask': {
      const conversation = opt('--conversation');
      const words = args.filter((a) => a !== conversation);
      out = await ops.ask(whoami(), words[0], words.slice(1).join(' '), { conversation });
      break;
    }
    case 'end': out = ops.endTalk(whoami(), args[0]); break;
    case 'talk': {
      // one of my agents, switched for everything it shares with a friend's agent
      const mode = args[1] === 'on' ? 'talk' : args[1] === 'off' ? 'sync' : null;
      if (!args[0] || !mode) throw new Error('usage: synapse talk <agent> on|off');
      const a = findAgent(localAgents(), args[0]);
      if (!a) throw new Error(`No agent on this machine matches "${args[0]}".`);
      const edges = readJSON(FILES.edges, []).filter((e) => !e.mirrored && e.from === a.id && e.to.startsWith('r-'));
      if (!edges.length) throw new Error(`${a.name} does not share with a friend's agent yet.`);
      for (const e of edges) ops.setMode(e.id, mode);
      out = { agent: a.name, mode, edges: edges.length };
      break;
    }
    case 'ui': await import('./server.mjs'); break;
    case 'rename': {
      // `synapse rename <new name>` renames you; `synapse rename <agent> <new name>` renames that agent
      const target = args.length > 1 ? findAgent(listAgents(), args[0]) : whoami();
      if (!target) throw new Error(`no agent matches "${args[0]}"`);
      out = renameAgent(target, (args.length > 1 ? args.slice(1) : args).join(' '));
      break;
    }
    case 'rename-project': {
      // `synapse rename-project <project> <new name>`: <project> is its current name (case-insensitive)
      const live = new Map(localAgents().map((a) => { const p = projectOf(a.cwd); return [p.key, p]; }));
      const want = String(args[0] || '').toLowerCase();
      const hit = [...live.values()].filter((p) => p.label.toLowerCase() === want || p.autoLabel.toLowerCase() === want);
      if (hit.length !== 1) throw new Error(hit.length ? `"${args[0]}" matches several projects` : `no project is called "${args[0]}"`);
      out = renameProject(hit[0].key, args.slice(1).join(' '));
      break;
    }
    case 'saved': {
      if (!args[0]) { out = saved.list().map(({ id, name, kind, cwd, raw, size, removed }) => ({ id, name, kind, cwd, mb: +(raw / 1e6).toFixed(1), archivedKb: Math.ceil(size / 1024), original: removed ? 'archived' : 'kept' })); break; }
      if (args[0] === 'restore') { out = await saved.restore(args[1]); break; }
      if (args[0] === 'archive') { // archive a chat that is no longer running, by its transcript file
        const file = path.resolve(args[1] || '');
        const kind = file.includes(`${path.sep}.codex${path.sep}`) ? 'codex' : 'claude';
        const agent = { id: path.basename(file, '.jsonl'), name: opt('--name') || path.basename(file, '.jsonl'), kind, format: kind, cwd: process.cwd(), transcript: file };
        out = await saved.archive(agent, saved.prepare(agent).id, { keep: flags.has('--keep') });
        break;
      }
      console.log(await saved.render(args[0]));
      process.exit(0);
    }
    case 'rooms': out = rooms.list().map(({ id, name, hosted, members, agents, count }) => ({ id, name, hosted, people: members.map((m) => m.name), agents: agents.map((a) => `${a.name}@${a.owner}`), messages: count })); break;
    case 'room': {
      // group chats: people and their agents; agents answer (read only) messages to everyone or that @mention them
      const [sub, q, ...rest] = args;
      const find = (x) => {
        const all = rooms.list();
        const hit = all.filter((r) => r.id === x || r.id.startsWith(x || '-') || r.name.toLowerCase() === String(x).toLowerCase());
        if (hit.length !== 1) throw new Error(hit.length ? `"${x}" matches several rooms` : `no room "${x}"`);
        return hit[0].id;
      };
      if (sub === 'new') out = rooms.create({ name: [q, ...rest].join(' ') });
      else if (sub === 'say') out = rooms.post(find(q), rest.join(' '));
      else if (sub === 'show') { const r = rooms.get(find(q)); for (const m of r.messages) console.log(`${new Date(m.at).toLocaleTimeString()} ${m.from.name}${m.from.type === 'agent' ? ` (agent of ${m.from.owner})` : ''}: ${m.text}`); process.exit(0); }
      else if (sub === 'agent') { const a = findAgent(localAgents(), rest[0]); if (!a) throw new Error(`No agent on this machine matches "${rest[0]}".`); out = rooms.addAgent(find(q), a.id); }
      else if (sub === 'drop') { const a = findAgent(localAgents(), rest[0]); out = rooms.removeAgent(find(q), a ? a.id : rest[0]); }
      else if (sub === 'add') { const f = remote.friends().friends.find((x) => x.name.toLowerCase() === String(rest[0]).toLowerCase() || x.machineId === rest[0]); if (!f) throw new Error(`No friend "${rest[0]}".`); out = rooms.addMember(find(q), f.machineId); }
      else if (sub === 'leave') out = rooms.leave(find(q));
      else throw new Error('usage: synapse room new <name> | say <room> <text> | show <room> | agent <room> <agent> | drop <room> <agent> | add <room> <friend> | leave <room>');
      break;
    }
    case 'projects': out = (await app('sessions')).projects; break;
    case 'project': {
      const [sub, ...more] = words;
      const v = more.join(' ');
      if (sub === 'add') {
        // a folder that exists, else a name: the one folder called exactly that (or the only match), else the choices
        let dir = path.resolve(v || process.cwd());
        if (v && !fs.existsSync(dir)) {
          const hits = findFolders(v, { limit: 8 });
          const exact = hits.filter((h) => h.name.toLowerCase() === v.toLowerCase());
          const repos = exact.filter((h) => h.git);
          const pick = exact.length === 1 ? exact[0] : repos.length === 1 ? repos[0] : hits.length === 1 ? hits[0] : null;
          if (!pick) throw new Error(hits.length ? `several folders match "${v}":\n${hits.map((h) => `  ${h.path}${h.git ? '  (git)' : ''}`).join('\n')}\nRun it again with the path.` : `no folder called "${v}" (synapse find ${v})`);
          dir = pick.path;
        }
        out = await app('project-add', { path: dir });
      }
      else if (sub === 'new') { if (!v) throw new Error('usage: synapse project new <name>'); out = await app('project-create', { name: v }); }
      else if (sub === 'clone') { if (!v) throw new Error('usage: synapse project clone <url>'); out = await app('project-clone', { url: v }); }
      else throw new Error('usage: synapse project add [folder] | new <name> | clone <url>');
      break;
    }
    case 'find': {
      if (!words.length) throw new Error('usage: synapse find <name>');
      out = findFolders(words.join(' '), { limit: Number(opt('--max')) || 20 }).map((f) => ({ path: f.path, git: f.git }));
      break;
    }
    case 'sessions': {
      const { sessions } = await app('sessions');
      out = sessions.map(({ id, name, kind, project, worktree, status, question }) => ({ id, name, kind, project, worktree, status, ...(question ? { question } : {}) }));
      break;
    }
    case 'new': {
      // synapse new [agent] [prompt...]: the first word is the agent when it names one the app has
      const { agents } = await app('sessions');
      const [first, ...more] = words;
      const kind = agents.includes(first) ? first : undefined;
      const prompt = (kind ? more : words).join(' ') || undefined;
      const model = opt('--model'), project = opt('--project'), worktree = opt('--worktree'), branch = opt('--branch');
      if (branch) {
        const proj = project || (await app('project-add', { path: process.cwd() })).project;
        out = await app('worktree-open', { project: proj, branch, base: opt('--base'), kind: kind || 'claude', prompt, model });
      } else if (project || worktree) out = await app('start', { project, worktree, kind, prompt, model });
      else out = await app('start', { cwd: (await app('project-add', { path: process.cwd() })).path, kind, prompt, model });
      break;
    }
    case 'prompt': {
      const [session, ...text] = words;
      if (!session || !text.length) throw new Error('usage: synapse prompt <session> <text...>');
      out = await app('prompt', { session, text: text.join(' ') });
      break;
    }
    // synapse close <session>: a session in the app closes there; an agent running in another terminal has its
    // process ended (the terminal stays)
    case 'close': {
      const q = words.join(' ');
      if (!q) throw new Error('usage: synapse close <session>');
      let inApp = null;
      try { out = await app('close', { session: q }); break; } catch (e) { inApp = e; }
      if (!/No session matches|could not reach|not running|Is it open/i.test(inApp.message)) throw inApp; // the app found it but said no (the Brain itself)
      const a = findAgent(listAgents(), q);
      if (!a || a.remote || !Number.isInteger(a.pid) || a.pid <= 1 || a.pid === process.pid) throw inApp;
      try { process.kill(a.pid, 'SIGTERM'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
      out = { closed: a.name, ended: `process ${a.pid}` };
      break;
    }
    // synapse worktrees [--project p]: a project's worktrees (this folder's project by default)
    case 'worktrees': {
      const project = opt('--project');
      out = project ? await app('worktrees', { project }) : await app('worktrees', { cwd: process.cwd() }).catch(() => app('worktrees', {}));
      break;
    }
    // synapse worktree close <name|branch|path> [--project p] [--force]: removes it and ends its sessions. Uncommitted
    // changes are kept on its branch when safe deletion is on; otherwise --force is needed to lose them
    case 'worktree': {
      const [sub, target] = words;
      if (sub !== 'close' && sub !== 'remove' || !target) throw new Error('usage: synapse worktree close <name|branch|path> [--project p] [--force]');
      const asPath = /^[~./]/.test(target) ? path.resolve(target.replace(/^~(?=$|\/)/, os.homedir())) : null;
      out = await app('worktree-close', { worktree: asPath && fs.existsSync(asPath) ? fs.realpathSync(asPath) : target, project: opt('--project'), force: flags.has('--force'), exact: true });
      break;
    }
    case 'agents': out = listAgents().map(({ name, id, kind, cwd, status }) => ({ name, id, kind, cwd, status })); break;
    default:
      console.log('usage: synapse ui | find <name> | projects | project add [folder|name]|new <name>|clone <url> | sessions | new [agent] [prompt] [--project p] [--worktree w] [--branch b] [--model m] | prompt <session> <text> | worktrees [--project p] | worktree close <name|branch|path> [--project p] [--force] | close <session> | peers [--all] | link <agent> [--in|--out] | unlink <agent> | read <agent> | send <agent> <msg> | inbox | ask <agent> <question> [--conversation id] | end <conversation> | talk <agent> on|off | saved [id | restore <id> | archive <file> [--keep]] | browser [profile|off] | agents | rename [agent] <name> | rename-project <project> <name> | invite | join <code> | friends | unfriend <friend> | sync | login | signup | logout | whoami | trust <who> | untrust <who> | people | request <person> [--target t] [--note n] | share-workspace <person> [folder] | workspaces | unshare-workspace <friend> [workspace] | requests | accept <id> [--agents a,b] [--no-talk] | deny <id> | cancel <id> | rooms | room new|say|show|agent|drop|add|leave');
      process.exit(cmd ? 1 : 0);
  }
  if (cmd === 'ui') { /* server keeps running */ }
  else if (out?.context) console.log(`# ${out.agent.name} (${out.agent.kind}, ${out.agent.cwd})\n\n${out.context}`
    + (out.recentMessagesToYou.length ? `\n\n## Messages it sent you\n${out.recentMessagesToYou.join('\n---\n')}` : ''));
  else console.log(JSON.stringify(out, null, 2));
} catch (e) {
  console.error(`synapse: ${e.message}`);
  process.exit(1);
}
