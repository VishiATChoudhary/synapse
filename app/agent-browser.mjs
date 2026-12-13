// The agent browser: a browser inside Synapse that agents drive (MCP synapse_browser) and you watch, next to the
// agent's chat or popped out into its own window. Each agent has its own tabs; all of them share one signed-in
// profile (persist:synapse-browser), so you sign in once and agents use the session without ever seeing a password.
// Agents reach it over a local HTTP endpoint (127.0.0.1, random port, a token in ~/.synapse/agent-browser.json,
// readable by you only). Before an agent first opens a site, you allow it (once, always, or deny) in the panel.
// You can take over at any time: the agent's actions wait until you hand it back.
import { BrowserWindow, WebContentsView, session as electronSession, shell, systemPreferences } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export const PARTITION = 'persist:synapse-browser';
const TOOLBAR = 78; // the popped window's own bar (44) and its tab strip (34) above the page
const ASK_FOR = 120_000; // how long an agent waits for you to allow a site

export function createAgentBrowser({ dataDir, getWin, agentName, root, vault = null, packaged = true, onAgentOpened = () => {}, askSites = () => true, popOut = null, takeBack = () => {}, onChange = () => {}, showOut = () => false }) {
  const FILE = path.join(dataDir, 'agent-browser.json');
  const SITES = path.join(dataDir, 'agent-browser-sites.json');
  const LOGINS = path.join(dataDir, 'agent-browser-logins.json');
  const MIC = path.join(dataDir, 'agent-browser-mic.json'); // sites always allowed your microphone (and camera)
  const TABS = path.join(dataDir, 'agent-browser-tabs.json'); // agent id -> its open pages, for the prompt hook // site -> vault logins agents may always use there
  const token = crypto.randomBytes(24).toString('hex');
  // what the agent's browser downloads goes here; what it uploads may never be a key or a credential
  const DOWNLOADS = path.join(os.homedir(), 'Downloads', 'Synapse');
  const PRIVATE = ['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.config/gcloud', '.config/gh', 'Library/Keychains', '.synapse', '.netrc', '.npmrc', '.pypirc'].map((p) => path.join(os.homedir(), p)).concat(dataDir);
  function checkUpload(f) {
    if (!path.isAbsolute(f)) throw new Error(`Give a full path: ${f}`);
    let real; try { real = fs.realpathSync(f); } catch { throw new Error(`No file at ${f}`); }
    const st = fs.statSync(real);
    if (!st.isFile()) throw new Error(`Not a file: ${f}`);
    if (st.size > 500e6) throw new Error(`${path.basename(f)} is over 500 MB.`);
    const base = path.basename(real);
    if (PRIVATE.some((p) => real === p || real.startsWith(p + path.sep)) || /^\.env(\.|$)/.test(base) || /\.(pem|key|p12|pfx|keychain-db)$/i.test(base) || /^id_(rsa|ed25519|ecdsa|dsa)/.test(base))
      throw new Error(`${f} looks like a key or credentials: the browser never uploads those.`);
  }
  const dl = (d) => ({ file: d.file, state: d.state === 'completed' ? 'done' : d.state, bytes: d.bytes, url: d.url });
  const agents = new Map(); // agent id -> { tabs: [{ id, view }], active, popped, paused, bounds, allowed:Set }
  const asks = new Map(); // ask id -> { agent, origin, resolve }
  let shown = null; // the agent whose tab is in the main window's panel
  let server = null;

  const readSites = () => { try { return new Set(JSON.parse(fs.readFileSync(SITES, 'utf8'))); } catch { return new Set(); } };
  const saveSites = (s) => fs.writeFileSync(SITES, JSON.stringify([...s], null, 2), { mode: 0o600 });
  const readMic = () => { try { return new Set(JSON.parse(fs.readFileSync(MIC, 'utf8'))); } catch { return new Set(); } };
  const readLogins = () => { try { return JSON.parse(fs.readFileSync(LOGINS, 'utf8')); } catch { return {}; } };
  const loginsHere = (url) => { try { return vault ? vault.loginsFor(url) : []; } catch { return []; } };
  const originOf = (url) => { try { const u = new URL(url); return /^https?:$/.test(u.protocol) ? u.origin : null; } catch { return null; } };
  const local = (origin) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|[^/]+\.localhost|[^/]+\.test)(:\d+)?$/.test(origin || '');

  const ses = () => electronSession.fromPartition(PARTITION);
  // the site a host belongs to (app.notion.so -> notion.so, foo.co.uk -> foo.co.uk): its sign-in cookies are often
  // set on the parent domain, so clearing only the page's own origin would leave you signed in (or stuck)
  const siteOf = (host) => {
    const parts = String(host || '').replace(/^\[|\]$/g, '').split('.');
    if (parts.length <= 2 || /^\d+$/.test(parts.at(-1))) return parts.join('.');
    const two = parts.slice(-2).join('.');
    return /^(co|com|net|org|gov|edu|ac|ltd|plc)\.[a-z]{2}$/.test(two) ? parts.slice(-3).join('.') : two;
  };
  // a site's cookies (its own and its subdomains'), storage and cache: for a sign-in that got stuck
  async function clearSite(url) {
    let u; try { u = new URL(url); } catch { throw new Error('Open the site first.'); }
    if (!/^https?:$/.test(u.protocol)) throw new Error('Open the site first.');
    const site = siteOf(u.hostname), s = ses();
    const cookies = (await s.cookies.get({})).filter((c) => { const d = c.domain.replace(/^\./, ''); return d === site || d.endsWith(`.${site}`); });
    await Promise.all(cookies.map((c) => s.cookies.remove(`http${c.secure ? 's' : ''}://${c.domain.replace(/^\./, '')}${c.path}`, c.name).catch(() => {})));
    const origins = new Set([u.origin, `https://${site}`, `https://www.${site}`]);
    for (const a of agents.values()) for (const t of a.tabs.filter(alive)) { const o = originOf(t.view.webContents.getURL()); if (o && siteOf(new URL(o).hostname) === site) origins.add(o); }
    await Promise.all([...origins].map((origin) => s.clearStorageData({ origin, storages: ['localstorage', 'indexdb', 'serviceworkers', 'cachestorage', 'websql', 'filesystem', 'shadercache'] }).catch(() => {})));
    await s.clearCache();
    return { site, cookies: cookies.length };
  }
  // everything: every site's cookies (you are signed out everywhere), storage, cache and saved HTTP auth
  async function clearAll() {
    const s = ses();
    await s.clearStorageData();
    await Promise.all([s.clearCache(), s.clearAuthCache(), s.clearHostResolverCache()]);
  }
  const reloadAll = (match = () => true) => { for (const a of agents.values()) for (const t of a.tabs) { const wc = t.view.webContents; if (!wc.isDestroyed() && match(wc.getURL())) wc.reload(); } };
  const entry = (id) => {
    if (!agents.has(id)) agents.set(id, { tabs: [], active: null, popped: null, paused: false, bounds: null, allowed: new Set(), logins: new Set(), mic: new Set() });
    return agents.get(id);
  };
  // a tab whose page is gone (it closed itself, like a sign-in popup calling window.close()) is never used again
  const alive = (t) => { const wc = t?.view?.webContents; return !!wc && !wc.isDestroyed(); };
  // popped out: the agent's pages show in Synapse Browser (its tab group there) and stay its own: it keeps driving them
  // and you watch its cursor there. Pages it opens meanwhile join that group
  const awayOf = (a) => (a?.out ? a.tabs.filter(alive) : []);
  const tabOf = (a) => { const live = a.tabs.filter(alive); return live.find((t) => t.id === a.active) || live.at(-1) || null; };

  // ------------------------------------------------------------ what the GUI sees
  function snapshot() {
    const out = {};
    for (const [id, a] of agents) {
      out[id] = {
        tabs: a.tabs.filter(alive).map((t) => ({ id: t.id, title: t.view.webContents.getTitle() || t.view.webContents.getURL() || 'New tab', url: t.view.webContents.getURL(), loading: t.view.webContents.isLoading() })),
        active: tabOf(a)?.id || null, out: !!a.out, popped: !!a.popped || awayOf(a).length > 0, away: awayOf(a).length ? `${awayOf(a)[0].view.webContents.getTitle() || awayOf(a)[0].view.webContents.getURL()}${awayOf(a).length > 1 ? ` and ${awayOf(a).length - 1} more` : ''}` : null, paused: a.paused, driving: !!a.driving && Date.now() - a.driving < 4000,
        logins: tabOf(a) ? loginsHere(tabOf(a).view.webContents.getURL()).map((l) => l.user) : [],
        canBack: !!tabOf(a)?.view.webContents.navigationHistory.canGoBack(), canForward: !!tabOf(a)?.view.webContents.navigationHistory.canGoForward(),
      };
    }
    return { agents: out, asks: [...asks.entries()].map(([id, q]) => ({ id, agent: q.agent, name: agentName(q.agent), origin: q.origin, kind: q.kind, user: q.user || null })) };
  }
  let pushTimer = null, lastTabs = '';
  const push = () => {
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => { try { pushNow(); } catch (e) { console.error('Agent browser state:', e.message); } }, 60);
  };
  const pushNow = () => {
    {
      const s = snapshot();
      getWin()?.webContents.send('agent-browser:state', s);
      try { onChange(); } catch {}
      // which pages each agent has open, so its next prompt can say so (hook.mjs)
      const open = Object.fromEntries(Object.entries(s.agents).map(([id, b]) => [id, b.tabs.filter((t) => originOf(t.url)).map((t) => ({ title: t.title, url: t.url, active: t.id === b.active }))]).filter(([, tabs]) => tabs.length));
      const text = JSON.stringify(open);
      if (text !== lastTabs) { lastTabs = text; try { fs.writeFileSync(TABS, text, { mode: 0o600 }); } catch {} }
      for (const [id, a] of agents) if (a.popped && !a.popped.isDestroyed()) a.popped.webContents.send('agent-browser:state', { ...s.agents[id], name: agentName(id) });
    }
  };

  // ------------------------------------------------------------ tabs and placement
  function newTab(id, url = 'about:blank') {
    const a = entry(id);
    const view = new WebContentsView({ webPreferences: { partition: PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true } });
    view.setBackgroundColor('#ffffff');
    const tab = { id: crypto.randomBytes(4).toString('hex'), view, notes: [] };
    const wc = view.webContents;
    // the page's pop-up boxes the agent's actions answered (see DIALOGS); and "Leave this page?" lets it leave
    wc.on('console-message', (e, level, message) => {
      const m = typeof e?.message === 'string' ? e.message : String(message || '');
      if (m.startsWith('__synapse_dialog__')) { try { tab.notes.push(JSON.parse(m.slice(18))); tab.notes.splice(0, tab.notes.length - 20); } catch {} }
    });
    wc.on('will-prevent-unload', (e) => { if ((tab.armedUntil || 0) > Date.now()) { e.preventDefault(); tab.notes.push({ type: 'leave page', message: 'The page asked whether to leave it', answered: 'Leave' }); } });
    for (const ev of ['did-navigate', 'did-navigate-in-page', 'page-title-updated', 'did-start-loading', 'did-stop-loading']) wc.on(ev, push);
    // the agent's cursor carries its name, and comes back where it was when a new page loads (while it is working)
    wc.__synName = agentName(id);
    wc.on('did-finish-load', () => { if (wc.__synCur && Date.now() - (wc.__synAt || 0) < 60_000) glide(wc, wc.__synCur.x, wc.__synCur.y, 'move', 0); });
    // a link that opens a new window opens a new tab of the same agent
    ownLinks(id, wc);
    // the page closed itself: the tab goes; a crashed page loads again. A popped-out page closed in Synapse Browser: it is gone
    wc.once('destroyed', () => { if (a.tabs.includes(tab)) dropTab(a, tab); });
    wc.on('render-process-gone', () => { setTimeout(() => { if (!wc.isDestroyed()) wc.reload(); }, 500); });
    a.tabs.push(tab); a.active = tab.id;
    if (url !== 'about:blank') wc.loadURL(url).catch(() => {});
    if (a.out && popOut) sendOut(id, [tab], 0, false);
    place();
    return tab;
  }
  // hand pages to Synapse Browser; its own link handling is set back to the agent's, so a link the page opens is the
  // agent's next tab (and joins the group) rather than a page only you have
  function sendOut(id, list, shown, focus) {
    Promise.resolve(popOut(list.map((p) => p.view), { id, name: agentName(id) }, shown, { focus }))
      .then(() => { for (const p of list) if (alive(p)) ownLinks(id, p.view.webContents); }).catch(() => {});
  }
  const ownLinks = (id, wc) => wc.setWindowOpenHandler(({ url: u }) => { if (originOf(u)) newTab(id, u); return { action: 'deny' }; });
  function closeTab(id, tabId) {
    const a = agents.get(id); if (!a) return;
    const t = a.tabs.find((x) => x.id === tabId); if (!t) return;
    dropTab(a, t);
    try { if (alive(t)) t.view.webContents.close(); } catch {}
  }
  function dropTab(a, t) {
    try { detach(t.view); } catch {}
    a.tabs = a.tabs.filter((x) => x !== t);
    if (!a.tabs.length) a.allowAll = false; // a new browser asks again
    if (a.active === t.id) a.active = a.tabs.at(-1)?.id || null;
    if (!a.tabs.length && a.popped) { const w = a.popped; a.popped = null; if (!w.isDestroyed()) w.close(); }
    place(); push();
  }
  const parentOf = (view) => [getWin(), ...[...agents.values()].map((a) => a.popped)].find((w) => w && !w.isDestroyed() && w.contentView.children.includes(view));
  const detach = (view) => { const p = parentOf(view); if (p) p.contentView.removeChildView(view); };

  // put every view where it belongs: the shown agent's active tab over the panel, a popped agent's in its window,
  // the rest nowhere (they keep running)
  function place() {
    const win = getWin();
    for (const [id, a] of agents) {
      if (a.out) continue; // in Synapse Browser
      const active = tabOf(a);
      for (const t of a.tabs) {
        let host = null, bounds = null;
        if (t === active && a.popped && !a.popped.isDestroyed()) {
          host = a.popped; const [w, h] = a.popped.getContentSize(); bounds = { x: 0, y: TOOLBAR, width: w, height: Math.max(0, h - TOOLBAR) };
        } else if (t === active && id === shown && a.bounds && win) { host = win; bounds = a.bounds; }
        const p = parentOf(t.view);
        if (p && p !== host) p.contentView.removeChildView(t.view);
        if (host && alive(t)) { if (!host.contentView.children.includes(t.view)) host.contentView.addChildView(t.view); t.view.setBounds(bounds); }
      }
    }
    push();
  }

  // the panel tells where its browser area is (window coordinates), or null when it is hidden
  function setBounds(id, bounds) {
    const ok = bounds && [bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) && bounds.width > 20 && bounds.height > 20;
    if (shown && shown !== id && agents.get(shown)) agents.get(shown).bounds = null;
    shown = ok ? id : (shown === id ? null : shown);
    // the panel measures in its own CSS pixels; with the window zoomed (View > Zoom In) those are not the window's
    // points, so scale them or the page lands up and to the left of its area, and too small
    const win = getWin(), z = (win && !win.isDestroyed() && win.webContents.getZoomFactor()) || 1;
    if (id) { const a = entry(id); a.bounds = ok ? { x: Math.round(bounds.x * z), y: Math.round(bounds.y * z), width: Math.round(bounds.width * z), height: Math.round(bounds.height * z) } : null; }
    place();
  }

  function pop(id) {
    const a = entry(id);
    if (!a.tabs.length) newTab(id);
    if (a.popped && !a.popped.isDestroyed()) { a.popped.show(); a.popped.focus(); return; }
    const main = getWin(), mb = main?.getBounds();
    const w = new BrowserWindow({
      width: 1180, height: 820, minWidth: 480, minHeight: 360, title: `${agentName(id)} · browser`,
      ...(mb ? { x: mb.x + 60, y: mb.y + 60 } : {}),
      titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default', trafficLightPosition: { x: 14, y: 15 },
      backgroundColor: '#ffffff',
      webPreferences: { preload: path.join(root, 'browser-preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    a.popped = w;
    w.loadFile(path.join(root, 'renderer', 'browser.html'), { query: { agent: id } });
    w.on('resize', place);
    w.webContents.on('did-finish-load', () => { place(); push(); });
    // closing the window docks the browser back into the agent's panel
    w.on('close', () => { if (a.popped === w) { for (const t of a.tabs) if (w.contentView.children.includes(t.view)) w.contentView.removeChildView(t.view); a.popped = null; } });
    w.on('closed', () => { place(); getWin()?.webContents.send('agent-browser:docked', { agent: id }); });
    place();
  }
  function dock(id, { quiet = false, closed = false } = {}) {
    const a = agents.get(id);
    if (a?.popped && !a.popped.isDestroyed()) a.popped.close();
    // back from Synapse Browser: the agent's pages come back into its panel, as they are
    if (a?.out) {
      a.out = false;
      if (!closed) for (const t of a.tabs.filter(alive)) { takeBack(t.view); ownLinks(id, t.view.webContents); }
      place();
      getWin()?.webContents.send('agent-browser:show', { agent: id });
    }
    if (!quiet) { getWin()?.show(); getWin()?.focus(); }
    push();
  }

  // ------------------------------------------------------------ what you do
  async function user(id, action, args = {}) {
    const a = entry(id), t = tabOf(a), wc = t?.view.webContents;
    switch (action) {
      case 'go': {
        let url = String(args.url || '').trim();
        if (!url) return;
        if (!/^[a-z]+:\/\//i.test(url)) url = /^[\w-]+(\.[\w-]+)+(:\d+)?(\/|$)|^localhost(:\d+)?/.test(url) ? `https://${url}` : `https://duckduckgo.com/?q=${encodeURIComponent(url)}`;
        if (/^localhost|^127\./.test(url.replace(/^https:\/\//, ''))) url = url.replace(/^https:/, 'http:');
        // what you open yourself counts as allowed for this agent
        const o = originOf(url); if (o) a.allowed.add(o);
        if (!wc) newTab(id, url); else await wc.loadURL(url).catch(() => {});
        break;
      }
      case 'back': wc?.navigationHistory.goBack(); break;
      case 'forward': wc?.navigationHistory.goForward(); break;
      case 'reload': wc?.reload(); break;
      case 'new-tab': newTab(id); break;
      case 'close-tab': closeTab(id, args.tab); break;
      case 'select-tab': if (a.tabs.some((x) => x.id === args.tab)) { a.active = args.tab; place(); } break;
      case 'pause': a.paused = true; break;
      case 'resume': a.paused = false; break;
      // Pop out: the agent's pages open in Synapse Browser, your own full browser
      case 'pop': {
        // with Synapse Browser around, every open page moves there at once, as one tab group, and stays the agent's
        if (popOut && a.out && showOut(id)) break; // already out: just bring the browser forward
        for (const x of a.tabs.filter((x) => alive(x) && !originOf(x.view.webContents.getURL()))) closeTab(id, x.id); // blank ones
        const pages = a.tabs.filter((x) => alive(x));
        if (popOut && pages.length) {
          const shown = pages.includes(t) ? t : pages.at(-1);
          for (const p of pages) detach(p.view);
          a.out = true;
          sendOut(id, pages, pages.indexOf(shown), true);
          getWin()?.webContents.send('agent-browser:show', { agent: id });
        }
        // no page to move: open Synapse Browser itself, never the old per-agent window
        else if (popOut) popOut(null);
        else pop(id);
        push();
        break;
      }
      case 'dock': dock(id); break;
      case 'external': if (wc && originOf(wc.getURL())) shell.openExternal(wc.getURL()); break;
      // a sign-in that went wrong: this site's data, or everything; the open pages load again afterwards
      case 'clear-site': {
        const r = await clearSite(wc?.getURL() || '');
        reloadAll((url) => { try { const h = new URL(url).hostname; return h === r.site || h.endsWith(`.${r.site}`); } catch { return false; } });
        push(); return r;
      }
      case 'clear-all': await clearAll(); reloadAll(); push(); return { all: true };
      // you sign in with a vault login yourself (the key button): no question, you asked
      case 'login': {
        if (!wc) throw new Error('Open a page first.');
        const login = pickLogin(wc.getURL(), args.user);
        if (!login) throw new Error('No saved login for this site. Add one in Settings > Logins.');
        await fillLogin(wc, login, true);
        break;
      }
      default: throw new Error(`Unknown browser action ${action}.`);
    }
    push();
  }
  function answer(askId, choice) {
    const q = asks.get(askId); if (!q) return;
    asks.delete(askId);
    if (q.kind === 'login') {
      if (choice === 'always') { const l = readLogins(); l[q.origin] = [...new Set([...(l[q.origin] || []), q.base])]; fs.writeFileSync(LOGINS, JSON.stringify(l, null, 2), { mode: 0o600 }); }
      if (choice === 'always' || choice === 'once') entry(q.agent).logins.add(`${q.origin} ${q.base}`);
    } else if (q.kind === 'mic') {
      if (choice === 'always') { const m = readMic(); m.add(q.origin); fs.writeFileSync(MIC, JSON.stringify([...m], null, 2), { mode: 0o600 }); }
      if (choice === 'always' || choice === 'once') entry(q.agent).mic.add(q.origin);
    } else {
      if (choice === 'always') { const s = readSites(); s.add(q.origin); saveSites(s); }
      if (choice === 'always' || choice === 'once') entry(q.agent).allowed.add(q.origin);
      // Allow covers the whole browser: any site, without asking again, until its tabs are closed
      if (choice === 'once') entry(q.agent).allowAll = true;
    }
    q.resolve(choice === 'always' || choice === 'once');
    push();
  }

  // ------------------------------------------------------------ what agents do
  // askSites off (Settings > Agents > Browser): agents open any site without asking; sign-ins still ask
  const allowedFor = (id, origin) => !origin || local(origin) || !askSites() || entry(id).allowAll || entry(id).allowed.has(origin) || readSites().has(origin);
  const micFor = (id, origin) => entry(id).mic.has(origin) || readMic().has(origin);
  function ask(id, origin, login = null, kind = login ? 'login' : 'site') {
    if (kind === 'site' && allowedFor(id, origin)) return Promise.resolve(true);
    if (kind === 'mic' && micFor(id, origin)) return Promise.resolve(true);
    if (login && (entry(id).logins.has(`${origin} ${login.base}`) || (readLogins()[origin] || []).includes(login.base))) return Promise.resolve(true);
    const existing = [...asks.values()].find((q) => q.agent === id && q.origin === origin && q.kind === kind);
    if (existing) return existing.promise;
    const askId = crypto.randomBytes(4).toString('hex');
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    asks.set(askId, { agent: id, origin, resolve, promise, kind, ...(login ? { base: login.base, user: login.user } : {}) });
    getWin()?.webContents.send('agent-browser:ask', { id: askId, agent: id, name: agentName(id), origin, kind });
    setTimeout(() => { if (asks.has(askId)) { asks.delete(askId); resolve(null); push(); } }, ASK_FOR);
    push();
    return promise;
  }
  const settle = (wc, ms = 400) => new Promise((r) => {
    const done = () => { clearTimeout(t); wc.off('did-stop-loading', done); setTimeout(r, 150); };
    const t = setTimeout(() => { wc.off('did-stop-loading', done); r(); }, wc.isLoading() ? 15000 : ms);
    if (wc.isLoading()) wc.once('did-stop-loading', done);
  });
  // a dot where the agent clicks, so you can follow it
  // ---- the agent's cursor: an arrow with the agent's name that stays on the page and glides, on a soft curve, from
  // where it last was to what it acts on next, then presses with a ripple when it clicks. It lives in a closed shadow
  // root (the page's styles can't touch it) and never takes a click. Its spot is kept on the tab, so after a page
  // loads it comes back where it was. Actions wait until it arrives (GLIDE_MIN..GLIDE_MAX ms, longer for farther).
  const GLIDE_MIN = 180, GLIDE_MAX = 650, GLIDE_PER_PX = 0.45;
  const CURSOR_JS = (from, to, ms, mode, name) => `(() => new Promise((done) => {
    const K = '__synapseCursor';
    let c = window[K];
    if (!c || !c.host.isConnected) {
      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;contain:layout';
      const root = host.attachShadow({ mode: 'closed' });
      root.innerHTML = '<style>' +
        ':host{all:initial}' +
        '.c{position:fixed;left:0;top:0;will-change:transform;pointer-events:none}' +
        '.a{display:block;width:22px;height:22px;transform-origin:3px 2px;filter:drop-shadow(0 2px 3px rgba(0,0,0,.35));transition:transform .14s cubic-bezier(.3,1.5,.5,1)}' +
        '.c.down .a{transform:scale(.82)}' +
        '.n{position:absolute;left:18px;top:19px;padding:3px 8px 3px 7px;border-radius:7px 9px 9px 9px;background:#ea6c2f;color:#fff;font:600 11px/1.25 -apple-system,BlinkMacSystemFont,sans-serif;letter-spacing:-.01em;white-space:nowrap;box-shadow:0 2px 8px rgba(0,0,0,.25);opacity:.96}' +
        '.r{position:absolute;left:-14px;top:-14px;width:28px;height:28px;border-radius:50%;border:2px solid #ea6c2f;opacity:0}' +
        '.r.go{animation:r .5s cubic-bezier(.2,.8,.3,1)}' +
        '@keyframes r{0%{opacity:.9;transform:scale(.3)}100%{opacity:0;transform:scale(1.6)}}' +
        '@media (prefers-reduced-motion:reduce){.r.go{animation:none}}' +
        '</style><div class="c"><div class="r"></div><svg class="a" viewBox="0 0 22 22"><path d="M3 2.2 18.4 10 11.2 11.6 7.6 18.4Z" fill="#ea6c2f" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg><span class="n"></span></div>';
      (document.body || document.documentElement).appendChild(host);
      c = window[K] = { host, el: root.querySelector('.c'), ring: root.querySelector('.r'), name: root.querySelector('.n'), x: ${from.x}, y: ${from.y} };
      c.el.style.transform = 'translate(' + c.x + 'px,' + c.y + 'px)';
    }
    c.name.textContent = ${JSON.stringify(name)};
    const fx = c.x, fy = c.y, tx = ${to.x}, ty = ${to.y}, ms = ${ms};
    c.x = tx; c.y = ty;
    const finish = () => {
      c.el.style.transform = 'translate(' + tx + 'px,' + ty + 'px)';
      if (${JSON.stringify(mode)} === 'click') {
        c.el.classList.add('down'); c.ring.classList.remove('go'); void c.ring.offsetWidth; c.ring.classList.add('go');
        setTimeout(() => c.el.classList.remove('down'), 140);
      }
      done();
    };
    if (!ms || (fx === tx && fy === ty)) return finish();
    // a soft arc: the control point sits off the straight line, to one side, like a hand moving a mouse
    const dx = tx - fx, dy = ty - fy, d = Math.hypot(dx, dy) || 1, bend = Math.min(80, d * 0.18);
    const cx = (fx + tx) / 2 - (dy / d) * bend, cy = (fy + ty) / 2 + (dx / d) * bend;
    const frames = [];
    for (let i = 0; i <= 24; i++) { const t = i / 24, u = 1 - t; frames.push({ transform: 'translate(' + (u * u * fx + 2 * u * t * cx + t * t * tx) + 'px,' + (u * u * fy + 2 * u * t * cy + t * t * ty) + 'px)' }); }
    const anim = c.el.animate(frames, { duration: ms, easing: 'cubic-bezier(.45,.05,.2,1)', fill: 'forwards' });
    let ended = false;
    const end = () => { if (ended) return; ended = true; anim.cancel(); finish(); };
    anim.onfinish = end;
    setTimeout(end, ms + 60); // a hidden tab does not run animations: never wait on one
  }))()`;
  async function glide(wc, x, y, mode = 'move', ms = null) {
    if (wc.isDestroyed() || !Number.isFinite(x) || !Number.isFinite(y)) return;
    // the first time, it comes in from a little way off, so you see where it starts
    const from = wc.__synCur || { x: Math.max(0, x - 140), y: y + 90 };
    const dist = Math.hypot(x - from.x, y - from.y);
    const dur = ms ?? Math.round(Math.min(GLIDE_MAX, GLIDE_MIN + dist * GLIDE_PER_PX));
    wc.__synCur = { x, y }; wc.__synAt = Date.now();
    await Promise.race([wc.executeJavaScript(CURSOR_JS(from, { x, y }, dur, mode, wc.__synName || 'Agent'), true).catch(() => {}), sleep(dur + 400)]);
  }

  // ---- the page as an agent reads it, in every frame (embedded ones too, like a card form) and inside components'
  // shadow roots: numbered things it can click or type in, then the text. Each frame numbers its own elements from
  // where the frame before stopped; the tab remembers which frame each number is in.
  const MAX_REFS = 400, TEXT_MAX = 6000;
  const READ = (start, room) => `(() => {
    const main = window === window.top;
    if (!main && (innerWidth < 24 || innerHeight < 24)) return { next: ${start}, elements: '', text: '' };
    let n = ${start}; const lines = [], refs = (window.__sRefs = {});
    const vis = (e) => { const r = e.getBoundingClientRect(); if (r.width <= 1 || r.height <= 1) return false; const s = getComputedStyle(e); return s.visibility !== 'hidden' && s.display !== 'none'; };
    const SEL = 'a[href], button, input:not([type=hidden]), textarea, select, summary, [role=button], [role=link], [role=tab], [role=checkbox], [role=menuitem], [role=menuitemradio], [role=menuitemcheckbox], [role=option], [role=combobox], [role=listbox], [role=radio], [role=switch], [role=treeitem], [role=slider], [aria-haspopup]:not([aria-haspopup=false]), [contenteditable=""], [contenteditable=true], [onclick], [tabindex]:not([tabindex="-1"])';
    // every element, through open shadow roots
    const all = [], shadows = [];
    const walk = (root) => { for (const e of root.querySelectorAll('*')) { all.push(e); if (e.shadowRoot) { shadows.push(e.shadowRoot); walk(e.shadowRoot); } } };
    walk(document);
    // something a page made clickable without saying so (a div with a click handler shows a pointer): the outermost one
    let checked = 0;
    const pointer = (e) => { if (checked++ > 3000 || e.childElementCount > 6) return false; const c = getComputedStyle(e).cursor; if (c !== 'pointer') return false; const p = e.parentElement || e.getRootNode().host; return !p || getComputedStyle(p).cursor !== 'pointer'; };
    for (const e of all) {
      if (n - ${start} >= ${room}) break;
      const tag = e.tagName.toLowerCase();
      if (tag === 'html' || tag === 'body' || tag === 'iframe' || tag === 'frame') continue;
      if (!(e.matches(SEL) || pointer(e)) || !vis(e)) continue;
      const ref = ++n; refs[ref] = e;
      const role = e.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'input' ? (e.type || 'text') : ['button', 'select', 'textarea', 'summary'].includes(tag) ? tag : 'clickable');
      const secret = e.type === 'password' || e.__sSecret;
      const name = (e.getAttribute('aria-label') || (tag === 'select' ? (e.labels?.[0]?.innerText || e.name || '') : e.innerText) || (secret ? '' : e.value) || e.placeholder || e.title || e.name || e.getAttribute('href') || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
      const extra = tag === 'input' && secret ? (e.value ? ' (filled)' : '')
        : tag === 'input' && e.type === 'file' ? ' (upload: use action upload)'
        : tag === 'input' || tag === 'textarea' ? (e.value ? ' value="' + String(e.value).slice(0, 40) + '"' : '') + (e.placeholder ? ' placeholder="' + e.placeholder.slice(0, 40) + '"' : '')
        : tag === 'select' ? ' value="' + (e.selectedOptions[0]?.text || '') + '" options: ' + [...e.options].slice(0, 40).map((o) => '"' + o.text.replace(/\\s+/g, ' ').trim().slice(0, 40) + '"').join(' | ') + (e.options.length > 40 ? ' | … (' + (e.options.length - 40) + ' more)' : '')
        : (e.getAttribute('aria-expanded') ? ' ' + (e.getAttribute('aria-expanded') === 'true' ? 'expanded' : 'collapsed') : '') + (e.getAttribute('aria-selected') === 'true' ? ' selected' : '') + (e.getAttribute('aria-valuenow') ? ' value="' + e.getAttribute('aria-valuenow') + '"' : '');
      lines.push('[' + ref + '] ' + role + ' "' + name + '"' + extra + (e.checked ? ' checked' : '') + (e.disabled ? ' disabled' : ''));
    }
    // text: the page's own, then what its components draw in their shadow roots
    let text = (document.body?.innerText || '');
    for (const s of shadows) { const t = [...s.children].map((c) => c.innerText || '').join('\\n').trim(); if (t) text += '\\n' + t; }
    return { main, title: document.title, url: location.href, host: location.host, next: n, elements: lines.join('\\n'), text: text.replace(/\\n{3,}/g, '\\n\\n').trim() };
  })()`;
  const EL = (ref) => `(window.__sRefs && window.__sRefs[${Number(ref)}])`;
  const where = (ref) => `(() => { const e = ${EL(ref)}; if (!e || !e.isConnected) return null; e.scrollIntoView({ block: 'center', inline: 'center' }); const r = e.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), tag: e.tagName.toLowerCase(), type: e.type || '' }; })()`;
  const framesOf = (wc) => { try { return wc.mainFrame.framesInSubtree.filter((f) => { try { return !f.detached; } catch { return true; } }); } catch { return [wc.mainFrame]; } };
  // the frame an element number from the last read is in
  const frameOf = (t, ref) => {
    if (ref == null || !Number.isFinite(Number(ref))) throw new Error('Give ref: an element number from the last read.');
    const f = t.refs?.get(Number(ref));
    if (!f) throw new Error(`No element [${ref}]. Read the page (again): its numbers change.`);
    return f;
  };
  // where a frame sits in the page's viewport, to aim the mouse at what is inside it (null: it cannot be told)
  async function frameOffset(f) {
    let x = 0, y = 0;
    for (let c = f; c.parent; c = c.parent) {
      const i = c.parent.frames.indexOf(c);
      const r = await c.parent.executeJavaScript(`(() => { const w = window.frames[${i}]; const e = [...document.querySelectorAll('iframe, frame')].find((e) => e.contentWindow === w); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + e.clientLeft + (parseFloat(getComputedStyle(e).paddingLeft) || 0), y: r.top + e.clientTop + (parseFloat(getComputedStyle(e).paddingTop) || 0) }; })()`, true).catch(() => null);
      if (!r) return null;
      x += r.x; y += r.y;
    }
    return { x, y };
  }
  // an element's middle in the page's viewport: scrolled into view first; null when it is gone
  async function aim(t, ref) {
    const f = frameOf(t, ref);
    const p = await f.executeJavaScript(where(ref), true).catch(() => null);
    if (!p) throw new Error(`No element [${ref}] on the page any more. Read the page again: its numbers change.`);
    const wc = t.view.webContents;
    const o = f === wc.mainFrame ? { x: 0, y: 0 } : await frameOffset(f);
    return { ...p, f, x: o ? p.x + o.x : null, y: o ? p.y + o.y : null, local: p };
  }

  // the agent's mouse and keys go in through the DevTools protocol: real input events, without taking keyboard
  // focus from whatever you are typing in
  const cdp = async (wc, method, params) => {
    if (!wc.debugger.isAttached()) {
      try {
        wc.debugger.attach('1.3');
        await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
        await wc.debugger.sendCommand('Page.enable');
        wc.debugger.on('message', (e, m, p) => { for (const fn of [...(wc.__sListen || [])]) fn(m, p); });
      } catch {}
    }
    return wc.debugger.sendCommand(method, params);
  };
  // wait for one DevTools event (null when it does not come in time)
  const event = (wc, name, ms) => new Promise((r) => {
    const list = (wc.__sListen ||= []);
    const fn = (m, p) => { if (m === name) { done(); r(p); } };
    const done = () => { clearTimeout(timer); wc.__sListen = (wc.__sListen || []).filter((x) => x !== fn); };
    const timer = setTimeout(() => { done(); r(null); }, ms);
    list.push(fn);
  });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const mouse = (wc, type, x, y, o = {}) => cdp(wc, 'Input.dispatchMouseEvent', { type, x: Math.round(x), y: Math.round(y), button: o.button || (type === 'mouseMoved' && !o.buttons ? 'none' : 'left'), buttons: o.buttons ?? 0, clickCount: o.clickCount ?? 1 }).catch(() => {});
  async function clickAt(wc, x, y, { button = 'left', double = false } = {}) {
    await glide(wc, x, y, 'click');
    await mouse(wc, 'mouseMoved', x, y);
    for (let c = 1; c <= (double ? 2 : 1); c++) {
      await mouse(wc, 'mousePressed', x, y, { button, buttons: button === 'right' ? 2 : 1, clickCount: c });
      await mouse(wc, 'mouseReleased', x, y, { button, clickCount: c });
    }
  }

  // keys, alone or held with others: Enter, Tab, a, Shift+Tab, Meta+A (Cmd), Control+Enter
  const KEYS = { Enter: [13, '\r'], Tab: [9, ''], Escape: [27, ''], Backspace: [8, ''], Delete: [46, ''], ArrowUp: [38, ''], ArrowDown: [40, ''], ArrowLeft: [37, ''], ArrowRight: [39, ''], Home: [36, ''], End: [35, ''], PageUp: [33, ''], PageDown: [34, ''], Space: [32, ' '],
    F1: [112, ''], F2: [113, ''], F3: [114, ''], F4: [115, ''], F5: [116, ''], F6: [117, ''], F7: [118, ''], F8: [119, ''], F9: [120, ''], F10: [121, ''], F11: [122, ''], F12: [123, ''] };
  const MODS = { alt: 1, option: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, shift: 8 };
  // what Cmd+key does on a Mac, which a key event alone does not do in Chromium
  const MAC_COMMANDS = { a: 'selectAll', c: 'copy', x: 'cut', v: 'paste', z: 'undo' };
  async function key(wc, combo) {
    const parts = String(combo).split('+');
    let name = parts.pop(); if (name === '' && parts.length) { parts.pop(); name = '+'; }
    let mods = 0;
    for (const m of parts) { const b = MODS[m.trim().toLowerCase()]; if (!b) throw new Error(`Unknown modifier "${m}". Use Shift, Control, Alt or Meta (Cmd), like Meta+A or Shift+Tab.`); mods |= b; }
    const known = Object.keys(KEYS).find((k) => k.toLowerCase() === name.toLowerCase());
    if (!known && name.length !== 1) throw new Error(`Unknown key "${name}". Use one character or ${Object.keys(KEYS).slice(0, 14).join(', ')}.`);
    const [code, plain] = known ? KEYS[known] : [name.toUpperCase().charCodeAt(0), name];
    const k = known === 'Space' ? ' ' : known || ((mods & 8) ? name.toUpperCase() : name);
    const typing = !(mods & 7) && plain; // Shift alone still types
    const text = typing ? ((mods & 8) && name.length === 1 ? name.toUpperCase() : plain) : undefined;
    const commands = process.platform === 'darwin' && (mods & 4) ? [(mods & 8) && name.toLowerCase() === 'z' ? 'redo' : MAC_COMMANDS[name.toLowerCase()]].filter(Boolean) : [];
    const codeName = known ? (known === 'Space' ? 'Space' : known) : /[a-z]/i.test(name) ? `Key${name.toUpperCase()}` : /\d/.test(name) ? `Digit${name}` : '';
    await cdp(wc, 'Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key: k, code: codeName, windowsVirtualKeyCode: code, modifiers: mods, text, commands });
    await cdp(wc, 'Input.dispatchKeyEvent', { type: 'keyUp', key: k, code: codeName, windowsVirtualKeyCode: code, modifiers: mods });
  }
  // a real click where the element is (sites trust it); if it did not reach the element (the view was just placed,
  // something covers it, the frame's place cannot be told), the element is clicked in the page instead
  async function press(wc, p, ref, opts = {}) {
    const el = EL(ref);
    await p.f.executeJavaScript(`(() => { const e = ${el}; if (e) { e.__sHit = false; e.addEventListener('click', () => { e.__sHit = true; }, { once: true, capture: true }); } })()`, true).catch(() => {});
    if (p.x != null) await clickAt(wc, p.x, p.y, opts);
    await sleep(80);
    if (opts.button === 'right') return;
    await p.f.executeJavaScript(`(() => { const e = ${el}; if (e && !e.__sHit) { e.focus?.(); e.click(); } })()`, true).catch(() => {});
  }

  // ---- the page's own pop-up boxes (alert, confirm, prompt) while an agent drives: answered for it (OK, unless it
  // asked to cancel), and what they said goes back with the result. Otherwise they would wait for a click no one
  // sees. When you browse yourself, they show as usual.
  const DIALOGS = (until, accept, answer) => `(() => {
    window.__sAutoUntil = ${until}; window.__sAccept = ${accept ? 'true' : 'false'}; window.__sAnswer = ${JSON.stringify(answer ?? null)};
    if (window.__sDlg) return; window.__sDlg = 1;
    const o = { alert: window.alert, confirm: window.confirm, prompt: window.prompt };
    const auto = () => (window.__sAutoUntil || 0) > Date.now();
    const say = (d) => { try { console.debug('__synapse_dialog__' + JSON.stringify(d)); } catch {} };
    window.alert = function (m) { if (!auto()) return o.alert.apply(this, arguments); say({ type: 'alert', message: String(m ?? '') }); };
    window.confirm = function (m) { if (!auto()) return o.confirm.apply(this, arguments); say({ type: 'confirm', message: String(m ?? ''), answered: window.__sAccept ? 'OK' : 'Cancel' }); return window.__sAccept; };
    window.prompt = function (m, d) { if (!auto()) return o.prompt.apply(this, arguments); const v = window.__sAccept ? String(window.__sAnswer ?? d ?? '') : null; say({ type: 'prompt', message: String(m ?? ''), answered: v === null ? 'Cancel' : v }); return v; };
  })()`;
  async function arm(t, args = {}) {
    const wc = t.view.webContents, until = Date.now() + 30_000, accept = args.dialog !== 'dismiss';
    const src = DIALOGS(until, accept, args.answer);
    t.armedUntil = until;
    try {
      if (t.dlgScript) await cdp(wc, 'Page.removeScriptToEvaluateOnNewDocument', { identifier: t.dlgScript }).catch(() => {});
      t.dlgScript = (await cdp(wc, 'Page.addScriptToEvaluateOnNewDocument', { source: src, runImmediately: true })).identifier;
    } catch {}
    await Promise.all(framesOf(wc).map((f) => f.executeJavaScript(src, true).catch(() => {})));
  }
  // a vault login into the page: the username and password fields of its sign-in form (or the one there is, on a
  // two-step sign-in), typed in like keys, then Enter. The values go from the Keychain to the page, nowhere else.
  const FIELDS = `(() => {
    const vis = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none' && !e.disabled && !e.readOnly; };
    document.querySelectorAll('[data-sfill]').forEach((e) => e.removeAttribute('data-sfill'));
    const pw = [...document.querySelectorAll('input[type=password]')].find((e) => vis(e) && e.autocomplete !== 'new-password') || null;
    const scope = pw?.form || document;
    const user = [...scope.querySelectorAll('input[autocomplete~=username], input[type=email], input[name*=user i], input[name*=email i], input[name*=login i], input[id*=user i], input[id*=email i], input[type=text], input:not([type])')].find((e) => vis(e) && e !== pw) || null;
    if (pw) pw.setAttribute('data-sfill', 'p');
    if (user) user.setAttribute('data-sfill', 'u');
    return { user: !!user, userValue: user ? user.value : '', pw: !!pw };
  })()`;
  async function fillLogin(wc, login, submit = true) {
    const f = await wc.executeJavaScript(FIELDS, true);
    if (!f.user && !f.pw) throw new Error('No sign-in form on this page. Open the sign-in page first.');
    const cred = await vault.secret(login.base, { packaged });
    const username = cred.username || login.user;
    const put = async (mark, value) => {
      await wc.executeJavaScript(`(() => { const e = document.querySelector('[data-sfill="${mark}"]'); if (!e) return; e.focus(); e.select?.(); })()`, true);
      await cdp(wc, 'Input.insertText', { text: value });
      // a field that did not take the keys: set it the way frameworks notice (the value stays inside the page)
      await wc.executeJavaScript(`((v) => { const e = document.querySelector('[data-sfill="${mark}"]'); if (!e || e.value === v) return; const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value')?.set; set ? set.call(e, v) : (e.value = v); e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); })(${JSON.stringify(value)})`, true);
    };
    if (f.user && f.userValue !== username) await put('u', username);
    if (f.pw) {
      await put('p', cred.password);
      // the field stays secret even if a "show password" switch makes it plain text
      await wc.executeJavaScript(`(() => { const e = document.querySelector('[data-sfill="p"]'); if (e) e.__sSecret = true; })()`, true).catch(() => {});
    }
    if (submit) {
      // Enter on the last field; a form with no submit button does not send on Enter, so send it
      await wc.executeJavaScript(`(() => { const e = document.querySelector('[data-sfill="${f.pw ? 'p' : 'u'}"]'); e?.focus(); return !!e; })()`, true).catch(() => {});
      await key(wc, 'Enter');
      await new Promise((r) => setTimeout(r, 150));
      await wc.executeJavaScript(`(() => { const e = document.querySelector('[data-sfill]'); const form = e?.form; if (form && form.isConnected && !form.querySelector('button:not([type=button]):not([type=reset]), input[type=submit], input[type=image]')) form.requestSubmit(); })()`, true).catch(() => {});
    }
    await wc.executeJavaScript(`document.querySelectorAll('[data-sfill]').forEach((e) => e.removeAttribute('data-sfill'))`, true).catch(() => {});
    return { filled: f.pw ? (f.user ? 'username and password' : 'password') : 'username (the password comes on the next step: call login again there)' };
  }
  const pickLogin = (url, user) => {
    const all = loginsHere(url);
    if (!all.length) return null;
    return (user ? all.find((l) => l.user.toLowerCase() === String(user).toLowerCase()) : null) || (all.length === 1 || !user ? all[0] : null);
  };

  async function agentAct(id, action, args = {}) {
    const a = entry(id);
    if (a.paused) throw new Error('The user has taken over the browser. Wait for them to hand it back, then try again (action "status" shows when).');
    a.driving = Date.now(); push();
    setTimeout(push, 4100);
    let t = tabOf(a);
    if (action === 'status') return { paused: a.paused, tabs: a.tabs.filter(alive).map((x) => ({ tab: x.id, url: x.view.webContents.getURL(), title: x.view.webContents.getTitle(), active: x === t })) };
    if (action === 'tabs') return agentAct(id, 'status');
    if (action === 'open' || action === 'new_tab') {
      const url = String(args.url || '').trim();
      const origin = originOf(url);
      if (!origin) throw new Error('Give a full http(s) URL.');
      const ok = await ask(id, origin);
      if (ok === null) throw new Error(`The user has not answered whether you may use ${origin} yet. Ask them in chat to allow it in Synapse's browser panel, then try again.`);
      if (!ok) throw new Error(`The user did not allow ${origin}.`);
      if (!t || action === 'new_tab') t = newTab(id, url);
      else { await arm(t, args); await t.view.webContents.loadURL(url).catch(() => {}); }
      onAgentOpened(id);
      await settle(t.view.webContents, 800);
      return read(t);
    }
    if (!t) throw new Error('No page is open. Use action "open" with a url first.');
    const wc = t.view.webContents;
    // after any action, a page on a site you have not allowed is not read back
    const guard = async () => { const o = originOf(wc.getURL()); if (o && !allowedFor(id, o)) { const ok = await ask(id, o); if (!ok) { wc.navigationHistory.goBack(); throw new Error(`The page moved to ${o}, which the user has not allowed.`); } } };
    await arm(t, args);
    const started = Date.now();
    let result = await (async () => { switch (action) {
      case 'read': await guard(); return read(t, args);
      case 'screenshot': {
        await guard();
        // a filled password shown as text is blacked out for the picture
        const hid = await wc.executeJavaScript(`(() => { let n = 0; for (const e of document.querySelectorAll('input')) if (e.__sSecret && e.type !== 'password') { e.__sStyle = e.style.webkitTextSecurity; e.style.webkitTextSecurity = 'disc'; n++; } return n; })()`, true).catch(() => 0);
        const img = await wc.capturePage();
        if (hid) await wc.executeJavaScript(`document.querySelectorAll('input').forEach((e) => { if ('__sStyle' in e) { e.style.webkitTextSecurity = e.__sStyle; delete e.__sStyle; } })`, true).catch(() => {});
        const size = img.getSize();
        return { image: img.toJPEG(70).toString('base64'), mime: 'image/jpeg', url: wc.getURL(), width: size.width, height: size.height, note: 'x and y for click, hover and drag are pixels of this picture, from its top left.' };
      }
      case 'click': {
        const opts = { button: args.button === 'right' ? 'right' : 'left', double: !!args.double };
        if (args.ref == null) {
          // a place rather than an element: a map, a canvas, a spot the read has no number for
          if (!Number.isFinite(args.x) || !Number.isFinite(args.y)) throw new Error('Give ref (from the last read), or x and y (pixels of a screenshot).');
          await clickAt(wc, args.x, args.y, opts);
        } else {
          const p = await aim(t, args.ref);
          // a native dropdown opens a system menu outside the page that cannot be seen or picked from here
          if (p.tag === 'select') return { ...(await read(t)), note: `[${args.ref}] is a dropdown: use action "select" with ref ${args.ref} and option (the option's text, from its "options" in the read).` };
          if (p.tag === 'input' && p.type === 'file') return { ...(await read(t)), note: `[${args.ref}] picks files: use action "upload" with ref ${args.ref} and files (full paths).` };
          await press(wc, p, args.ref, opts);
        }
        await settle(wc); await guard(); return read(t);
      }
      case 'hover': {
        let x = args.x, y = args.y;
        if (args.ref != null) {
          const p = await aim(t, args.ref);
          if (p.x == null) await p.f.executeJavaScript(`(() => { const e = ${EL(args.ref)}; if (!e) return; for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove']) e.dispatchEvent(new (type.startsWith('pointer') ? PointerEvent : MouseEvent)(type, { bubbles: !type.endsWith('enter'), composed: true })); })()`, true).catch(() => {});
          else ({ x, y } = p);
        } else if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('Give ref (from the last read), or x and y.');
        if (x != null) { await glide(wc, x, y); await mouse(wc, 'mouseMoved', x, y); }
        await settle(wc, 350); return read(t);
      }
      case 'drag': {
        const from = args.ref != null ? await aim(t, args.ref) : { x: args.x, y: args.y };
        const to = args.to_ref != null ? await aim(t, args.to_ref) : { x: args.to_x, y: args.to_y };
        if (![from.x, from.y, to.x, to.y].every(Number.isFinite)) throw new Error('Give where from (ref, or x and y) and where to (to_ref, or to_x and to_y).');
        // a page's own drag and drop (draggable="true") is caught and dropped where it should go; a slider, a map or
        // a pointer-driven list just follows the mouse
        await cdp(wc, 'Input.setInterceptDrags', { enabled: true }).catch(() => {});
        const caught = event(wc, 'Input.dragIntercepted', 1500);
        await glide(wc, from.x, from.y, 'click');
        await mouse(wc, 'mouseMoved', from.x, from.y);
        await mouse(wc, 'mousePressed', from.x, from.y, { buttons: 1 });
        const steps = 12;
        const carry = glide(wc, to.x, to.y, 'move', steps * 18); // the cursor carries what it drags
        for (let i = 1; i <= steps; i++) { await mouse(wc, 'mouseMoved', from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps, { buttons: 1 }); await sleep(16); }
        const drag = await Promise.race([caught, sleep(400).then(() => null)]);
        if (drag?.data) {
          for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp(wc, 'Input.dispatchDragEvent', { type, x: to.x, y: to.y, data: drag.data }).catch(() => {});
        }
        await mouse(wc, 'mouseReleased', to.x, to.y);
        await cdp(wc, 'Input.setInterceptDrags', { enabled: false }).catch(() => {});
        await carry;
        await settle(wc); await guard(); return { ...(await read(t)), dragged: drag?.data ? 'dragged and dropped' : 'moved with the button held' };
      }
      case 'type': {
        let p = null;
        if (args.ref != null) {
          p = await aim(t, args.ref);
          await press(wc, p, args.ref);
          if (args.replace !== false) await p.f.executeJavaScript(`(() => { const e = ${EL(args.ref)}; if (e && 'value' in e) { e.select?.(); } else if (e?.isContentEditable) { const r = document.createRange(); r.selectNodeContents(e); const s = getSelection(); s.removeAllRanges(); s.addRange(r); } })()`, true).catch(() => {});
        }
        const text = String(args.text ?? '');
        await cdp(wc, 'Input.insertText', { text });
        // a field that did not take it (an odd editor): set its value the way frameworks notice
        if (p) await p.f.executeJavaScript(`(() => { const e = ${EL(args.ref)}; const t = ${JSON.stringify(text)}; if (!e || !('value' in e) || String(e.value).includes(t)) return; const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value')?.set; set ? set.call(e, t) : (e.value = t); e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); })()`, true).catch(() => {});
        if (args.submit) await key(wc, 'Enter');
        await settle(wc); await guard(); return read(t);
      }
      case 'select': {
        const want = String(args.option ?? args.text ?? '').trim();
        if (args.ref == null || !want) throw new Error('Give ref (the dropdown) and option (the text of the choice).');
        const p = await aim(t, args.ref);
        if (p.tag === 'select') {
          // a native dropdown: pick the option by its text (or value) and tell the page, as a person picking it would
          const r = await p.f.executeJavaScript(`(() => { const e = ${EL(args.ref)}, w = ${JSON.stringify(want.toLowerCase())};
            const opts = [...e.options], norm = (o) => o.text.replace(/\\s+/g, ' ').trim().toLowerCase();
            const o = opts.find((o) => norm(o) === w) || opts.find((o) => o.value.toLowerCase() === w) || opts.find((o) => norm(o).includes(w));
            if (!o) return { error: 'No option "' + ${JSON.stringify(want)} + '". It has: ' + opts.slice(0, 40).map((o) => '"' + o.text.trim() + '"').join(', ') };
            if (o.disabled) return { error: 'Option "' + o.text.trim() + '" is disabled.' };
            e.focus(); const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set; set.call(e, o.value); o.selected = true;
            e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); return { picked: o.text.trim() }; })()`, true);
          if (r.error) throw new Error(r.error);
        } else {
          // a dropdown drawn by the page: open it, then click the choice whose text matches (it may be drawn in any
          // frame's top layer, often at the end of the page)
          await press(wc, p, args.ref);
          await settle(wc, 400);
          const q = await p.f.executeJavaScript(`(() => { const w = ${JSON.stringify(want.toLowerCase())}, own = ${EL(args.ref)};
            const vis = (e) => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none'; };
            const text = (e) => (e.getAttribute('aria-label') || e.innerText || '').replace(/\\s+/g, ' ').trim().toLowerCase();
            const all = []; const walk = (root) => { for (const e of root.querySelectorAll('[role=option], [role=menuitem], [role=menuitemradio], [role=menuitemcheckbox], [role=treeitem], li, a, button, [data-value], div, span')) all.push(e); for (const h of root.querySelectorAll('*')) if (h.shadowRoot) walk(h.shadowRoot); }; walk(document);
            const live = all.filter((e) => vis(e) && !(own && own.contains(e)) && text(e));
            const leaf = (list) => list.filter((e) => !list.some((x) => x !== e && e.contains(x)));
            const hit = leaf(live.filter((e) => text(e) === w))[0] || leaf(live.filter((e) => text(e).includes(w)))[0];
            if (!hit) return null; hit.scrollIntoView({ block: 'center' }); window.__sPick = hit;
            const r = hit.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`, true);
          if (!q) throw new Error(`Opened [${args.ref}] but no choice "${want}" showed up. Read the page to see what it shows.`);
          const o = p.f === wc.mainFrame ? { x: 0, y: 0 } : await frameOffset(p.f);
          if (o) await clickAt(wc, q.x + o.x, q.y + o.y);
          else await p.f.executeJavaScript(`window.__sPick?.click()`, true).catch(() => {});
        }
        await settle(wc); await guard(); return read(t);
      }
      case 'upload': {
        const files = (Array.isArray(args.files) ? args.files : [args.files ?? args.file]).filter(Boolean).map(String);
        if (args.ref == null || !files.length) throw new Error('Give ref (the upload field or its button) and files (full paths).');
        for (const f of files) checkUpload(f);
        const p = await aim(t, args.ref);
        // the page's file picker is caught (it would open a Finder window no one answers) and given the files
        await cdp(wc, 'Page.setInterceptFileChooserDialog', { enabled: true });
        try {
          let done = false;
          if (p.tag === 'input' && p.type === 'file' && p.f === wc.mainFrame) {
            const { result } = await cdp(wc, 'Runtime.evaluate', { expression: EL(args.ref) });
            if (result?.objectId) { await cdp(wc, 'DOM.setFileInputFiles', { files, objectId: result.objectId }); done = true; }
          }
          if (!done) {
            const chooser = event(wc, 'Page.fileChooserOpened', 4000);
            await press(wc, p, args.ref);
            const c = await chooser;
            if (!c) throw new Error(`[${args.ref}] did not open a file picker. Read the page: the upload field may be another element.`);
            if (c.mode === 'selectSingle' && files.length > 1) throw new Error('That picker takes one file.');
            await cdp(wc, 'DOM.setFileInputFiles', { files, backendNodeId: c.backendNodeId });
          }
        } finally { await cdp(wc, 'Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {}); }
        await settle(wc); await guard(); return { ...(await read(t)), uploaded: files.map((f) => path.basename(f)) };
      }
      case 'find': {
        const want = String(args.text ?? '').trim();
        if (!want) throw new Error('Give text to find.');
        const hits = [];
        for (const f of framesOf(wc)) {
          const r = await f.executeJavaScript(`(() => { const w = ${JSON.stringify(want.toLowerCase())}, out = [];
            const nodes = []; const walk = (root) => { const it = document.createTreeWalker(root, NodeFilter.SHOW_TEXT); let n; while ((n = it.nextNode())) nodes.push(n); for (const h of root.querySelectorAll('*')) if (h.shadowRoot) walk(h.shadowRoot); }; walk(document.body || document);
            let first = null;
            for (const n of nodes) {
              const s = n.textContent, i = s.toLowerCase().indexOf(w); if (i < 0) continue;
              const el = n.parentElement; if (!el || !el.getClientRects().length) continue;
              first ||= el;
              const around = (el.closest('p, li, td, h1, h2, h3, h4, label, button, a, div') || el).innerText || s;
              const j = around.toLowerCase().indexOf(w), at = j < 0 ? 0 : j;
              out.push(around.slice(Math.max(0, at - 90), at + w.length + 90).replace(/\\s+/g, ' ').trim());
              if (out.length >= 20) break;
            }
            first?.scrollIntoView({ block: 'center' });
            return { host: location.host, main: window === window.top, hits: [...new Set(out)] }; })()`, true).catch(() => null);
          if (r?.hits.length) hits.push(...r.hits.map((h) => (r.main ? h : `(in a frame from ${r.host}) ${h}`)));
          if (hits.length >= 20) break;
        }
        await settle(wc, 200);
        return { found: hits.length, matches: hits.slice(0, 20), note: hits.length ? 'Scrolled to the first. Read the page for its elements there.' : `"${want}" is not on the page (as text). Read with offset for more, or scroll.` };
      }
      case 'wait': {
        // for text to show up (or to go, with gone), or just a few seconds
        const secs = Math.min(Math.max(Number(args.seconds) || (args.text ? 10 : 2), 0.2), 30);
        const want = String(args.text ?? '').trim().toLowerCase();
        const end = Date.now() + secs * 1000;
        let met = !want;
        if (want) {
          while (Date.now() < end) {
            const texts = await Promise.all(framesOf(wc).map((f) => f.executeJavaScript(`(document.body?.innerText || '').toLowerCase()`, true).catch(() => '')));
            const here = texts.some((x) => x.includes(want));
            if (here !== !!args.gone) { met = true; break; }
            await sleep(250);
          }
        } else await sleep(secs * 1000);
        await settle(wc, 200);
        return { ...(await read(t)), waited: met ? 'done' : `timed out after ${secs}s: "${args.text}" ${args.gone ? 'is still there' : 'did not show up'}` };
      }
      case 'downloads': return { downloads: (a.downloads || []).map(dl), folder: DOWNLOADS };
      case 'press': {
        const name = String(args.key || '');
        if (!name) throw new Error('Name a key, like Enter, Tab, Escape, ArrowDown, or a combination like Shift+Tab or Meta+A.');
        await key(wc, name);
        await settle(wc); await guard(); return read(t);
      }
      case 'scroll': {
        const [w, h] = [t.view.getBounds().width || 800, t.view.getBounds().height || 600];
        const x = Number.isFinite(args.x) ? args.x : Math.round(w / 2), y = Number.isFinite(args.y) ? args.y : Math.round(h / 2);
        const dy = (args.direction === 'up' ? -1 : args.direction === 'down' || !args.direction ? 1 : 0) * Math.round(h * 0.8);
        const dx = (args.direction === 'left' ? -1 : args.direction === 'right' ? 1 : 0) * Math.round(w * 0.8);
        await cdp(wc, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: dx, deltaY: dy });
        await settle(wc, 300); return read(t);
      }
      case 'back': wc.navigationHistory.goBack(); await settle(wc); await guard(); return read(t);
      case 'forward': wc.navigationHistory.goForward(); await settle(wc); await guard(); return read(t);
      case 'logins': return { site: originOf(wc.getURL()), logins: loginsHere(wc.getURL()).map((l) => l.user), note: 'Use action "login" (with user, if there are several) to sign in; you never see the password.' };
      case 'login': {
        const origin = originOf(wc.getURL());
        if (!origin) throw new Error('Open the site\'s sign-in page first.');
        await guard();
        const login = pickLogin(wc.getURL(), args.user);
        if (!login) throw new Error(loginsHere(wc.getURL()).length ? `Several logins fit; pass user (one of: ${loginsHere(wc.getURL()).map((l) => l.user).join(', ')}).` : `The user has no saved login for ${new URL(origin).hostname}. Ask them to add one in Synapse (Settings > Logins) or to sign in themselves in the browser panel.`);
        const ok = await ask(id, origin, login);
        if (ok === null) throw new Error('The user has not answered whether you may sign in yet. Ask them in chat to allow it in Synapse\'s browser panel.');
        if (!ok) throw new Error('The user did not allow signing in.');
        const done = await fillLogin(wc, login, args.submit !== false);
        await settle(wc, 600);
        return { signedInAs: login.user, ...done, page: await read(t) };
      }
      case 'select_tab': { if (!a.tabs.some((x) => x.id === args.tab)) throw new Error('No such tab. Action "tabs" lists them.'); a.active = args.tab; place(); return read(tabOf(a)); }
      case 'close_tab': closeTab(id, args.tab || t.id); return agentAct(id, 'status');
      default: throw new Error(`Unknown action "${action}". Use ${ACTIONS.join(', ')}.`);
    } })();
    // the page opened a new tab (a link to another window): the agent is on it now
    const now = tabOf(a);
    if (now && now !== t && !['select_tab', 'close_tab'].includes(action) && result && !result.image) {
      await settle(now.view.webContents, 800);
      result = { ...(await read(now)), note: 'That opened a new tab, and you are on it now (action "tabs" lists them, select_tab goes back).' };
    }
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      // what the page's pop-up boxes said, and the files it downloaded
      const notes = [...(t.notes || []).splice(0), ...(now && now !== t ? (now.notes || []).splice(0) : [])];
      if (notes.length) result.dialogs = notes.map((d) => `${d.type}: "${String(d.message).slice(0, 300)}"${d.answered != null ? ` (answered ${d.answered})` : ''}`);
      const fresh = (a.downloads || []).filter((d) => d.at >= started);
      if (fresh.length) {
        const end = Date.now() + 8000;
        while (fresh.some((d) => d.state === 'downloading') && Date.now() < end) await sleep(200);
        result.downloads = fresh.map(dl);
      }
    }
    return result;
  }
  async function read(t, args = {}) {
    const wc = t.view.webContents;
    t.refs = new Map();
    let n = 0, top = null;
    const parts = [], texts = [];
    for (const f of framesOf(wc)) {
      const r = await f.executeJavaScript(READ(n, Math.max(0, MAX_REFS - n)), true).catch(() => null);
      if (!r) continue;
      for (let i = n + 1; i <= r.next; i++) t.refs.set(i, f);
      n = r.next;
      if (f === wc.mainFrame) { top = r; if (r.elements) parts.push(r.elements); texts.push(r.text || ''); }
      else { if (r.elements) parts.push(`(inside a frame from ${r.host || 'this page'})\n${r.elements}`); if (r.text) texts.push(`(frame from ${r.host || 'this page'})\n${r.text.slice(0, 3000)}`); }
    }
    if (!top) return { tab: t.id, url: wc.getURL(), error: 'The page could not be read (it may still be loading). Try read again.' };
    // the page's own text a window at a time (offset goes further down); each embedded frame's after it, always
    const [own, ...framed] = texts, all = own || '', from = Math.max(0, Math.floor(Number(args.offset) || 0)), rest = all.length - from - TEXT_MAX;
    return { tab: t.id, title: top.title, url: top.url, elements: parts.join('\n'),
      text: (from ? `(from character ${from})\n` : '') + all.slice(from, from + TEXT_MAX) + (rest > 0 ? `\n… (${rest} more characters: read with offset ${from + TEXT_MAX}, or find)` : '') + (framed.length ? `\n\n${framed.join('\n\n')}` : '') };
  }
  const ACTIONS = ['open', 'read', 'click', 'type', 'select', 'hover', 'drag', 'upload', 'press', 'scroll', 'find', 'wait', 'back', 'forward', 'screenshot', 'downloads', 'login', 'logins', 'new_tab', 'tabs', 'select_tab', 'close_tab', 'status'];

  // ------------------------------------------------------------ the local endpoint
  function start() {
    server = http.createServer(async (req, res) => {
      const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.method !== 'POST' || req.url !== '/act' || req.headers.authorization !== `Bearer ${token}`) return send(403, { error: 'Not allowed.' });
      let raw = ''; for await (const c of req) { raw += c; if (raw.length > 1e6) return send(413, { error: 'Too big.' }); }
      try {
        const { agent, action, args } = JSON.parse(raw || '{}');
        if (!agent || typeof agent !== 'string') return send(400, { error: 'Synapse could not tell which agent you are.' });
        send(200, { value: await agentAct(agent, String(action || ''), args || {}) });
      } catch (e) { send(200, { error: e.message }); }
    });
    server.listen(0, '127.0.0.1', () => {
      fs.writeFileSync(FILE, JSON.stringify({ port: server.address().port, token, pid: process.pid }), { mode: 0o600 });
      fs.chmodSync(FILE, 0o600);
    });
    // a page gets the microphone (or camera) only after you allow its site, for the agent whose tab asks; then macOS
    // asks once for Synapse itself. Everything else but the clipboard and fullscreen is refused.
    const ownerOf = (wc) => { for (const [id, a] of agents) if (a.tabs.some((t) => alive(t) && t.view.webContents === wc)) return id; return null; };
    const osAllows = async (types) => {
      if (process.platform !== 'darwin') return true;
      for (const t of types) if (systemPreferences.getMediaAccessStatus(t) !== 'granted' && !(await systemPreferences.askForMediaAccess(t).catch(() => false))) return false;
      return true;
    };
    // a download from an agent's tab: saved in ~/Downloads/Synapse (never a Save dialog) and told to the agent
    ses().on('will-download', (e, item, wc) => {
      try { fs.mkdirSync(DOWNLOADS, { recursive: true }); } catch {}
      const name = (item.getFilename() || 'download').replace(/[\/\\:]/g, '_'), ext = path.extname(name), base = name.slice(0, name.length - ext.length);
      let file = path.join(DOWNLOADS, name);
      for (let i = 2; fs.existsSync(file); i++) file = path.join(DOWNLOADS, `${base} (${i})${ext}`);
      item.setSavePath(file);
      const d = { file, url: item.getURL(), state: 'downloading', bytes: 0, at: Date.now() };
      item.on('updated', () => { d.bytes = item.getReceivedBytes(); });
      item.once('done', (ev, state) => { d.state = state; d.bytes = item.getReceivedBytes(); });
      const id = wc && ownerOf(wc);
      if (id) { const a = entry(id); a.downloads = [...(a.downloads || []), d].slice(-50); }
    });
    ses().setPermissionRequestHandler((wc, permission, cb, details) => {
      if (permission !== 'media') return cb(['clipboard-sanitized-write', 'fullscreen'].includes(permission));
      const id = ownerOf(wc), origin = originOf(details?.requestingUrl || wc.getURL());
      if (!id || !origin) return cb(false);
      const types = (details?.mediaTypes?.length ? details.mediaTypes : ['audio']).map((t) => (t === 'audio' ? 'microphone' : 'camera'));
      ask(id, origin, null, 'mic').then((ok) => (ok ? osAllows(types) : false)).then((ok) => cb(!!ok), () => cb(false));
    });
    ses().setPermissionCheckHandler((wc, permission, origin) => (permission === 'media' ? !!(wc && ownerOf(wc) && origin && micFor(ownerOf(wc), originOf(origin))) : true));
  }
  function stop() { try { server?.close(); } catch {} try { fs.unlinkSync(TABS); } catch {} try { const f = JSON.parse(fs.readFileSync(FILE, 'utf8')); if (f.pid === process.pid) fs.unlinkSync(FILE); } catch {} }

  // working its browser right now (an action in the last few seconds)
  const busy = (id) => { const a = agents.get(id); return !!a?.driving && Date.now() - a.driving < 4000 && !a.paused; };
  return { start, stop, setBounds, user, answer, snapshot, pop, dock, agentAct, busy };
}
