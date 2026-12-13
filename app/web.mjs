// Synapse Browser: your own browser, in its own window (⇧⌘B, a link from another app when Synapse is your default
// browser, or Pop out from an agent's browser panel). Same engine as Chrome, so what you import from Chrome
// (passwords, cards, cookies: chrome-import.mjs) works as it did there. Its own profile (persist:synapse-web): agents
// never browse with your imported sessions. Kept light: tabs you leave alone go to sleep (their page is unloaded,
// the tab stays), ads and trackers are blocked before they load, and no history is kept: only the open tabs, so
// they come back next time.
//
// The window is web.html (the sidebar, address field, tabs and the bars over the page) with each tab a
// WebContentsView placed where web.html says the page goes. Pages run sandboxed with web-tab-preload.cjs, which
// only reports which kind of field you are in (login, card) and fills one after you press Fill.
import { BrowserWindow, Menu, WebContentsView, app, clipboard, ipcMain, nativeTheme, session as electronSession, shell, systemPreferences, webFrameMain } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PARTITION = 'persist:synapse-web';
const SEARCH = {
  duckduckgo: 'https://duckduckgo.com/?q=%s', google: 'https://www.google.com/search?q=%s', brave: 'https://search.brave.com/search?q=%s',
  kagi: 'https://kagi.com/search?q=%s', bing: 'https://www.bing.com/search?q=%s', perplexity: 'https://www.perplexity.ai/search?q=%s',
};
export const SEARCH_ENGINES = Object.keys(SEARCH);
const ASK = new Set(['media', 'geolocation', 'notifications', 'clipboard-read', 'display-capture', 'midi', 'idle-detection']);
const ALLOW = new Set(['fullscreen', 'clipboard-sanitized-write', 'pointerLock', 'window-management', 'speaker-selection']);

// agentBusy(id): whether that agent is working its browser now (its pages here show it)
export function createWeb({ root, dataDir, signIns, cards, settings, openSettings, toAgent = null, agentBusy = () => false }) {
  const TABS_FILE = path.join(dataDir, 'web-tabs.json');
  const PERMS_FILE = path.join(dataDir, 'web-permissions.json');
  const NEVER_FILE = path.join(dataDir, 'web-never-save.json');
  const ADS_CACHE = path.join(dataDir, 'web-adblock.bin');
  const pending = []; // links that came before the app was ready
  let blocker = null, blockerOn = false, blocked = new Map(); // webContents id -> ads blocked on its page
  const opt = () => ({ search: 'duckduckgo', adblock: true, sleepMinutes: 15, theme: 'system', ...(settings() || {}) });
  const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
  const writeJson = (f, v) => { try { fs.writeFileSync(f, JSON.stringify(v), { mode: 0o600 }); } catch {} };
  const ses = () => electronSession.fromPartition(PARTITION);
  const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
  const originOf = (u) => { try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.origin : null; } catch { return null; } };
  // a view whose page was destroyed (closed tab, crashed page) has no webContents left: not alive
  const alive = (t) => !!t?.view?.webContents && !t.view.webContents.isDestroyed();
  const wcOf = (t) => (alive(t) ? t.view.webContents : null);

  const isDark = () => opt().theme === 'dark' || (opt().theme !== 'light' && nativeTheme.shouldUseDarkColors);
  const browserOf = (wc) => (wc ? [...browsers].find((b) => b.owns(wc)) : null);
  const pushAll = () => { for (const b of browsers) b.pushSoon(); };

  // what you typed: an address, or words to search for
  function toUrl(text) {
    const s = String(text || '').trim();
    if (!s) return null;
    if (/^(https?|file|about|chrome|data):/i.test(s)) return s;
    if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(s)) return `http://${s}`;
    if (!/\s/.test(s) && /^[\w-]+(\.[\w-]+)+(:\d+)?(\/.*)?$/.test(s)) return `https://${s}`;
    return (SEARCH[opt().search] || SEARCH.duckduckgo).replace('%s', encodeURIComponent(s));
  }

  // ------------------------------------------------------------ the session: ads, permissions, downloads
  let sessionReady = false, adsReady = Promise.resolve();
  function setupSession() {
    if (sessionReady) return adsReady;
    sessionReady = true;
    const s = ses();
    // a Chrome user agent: some sites refuse or downgrade "Electron"
    s.setUserAgent(s.getUserAgent().replace(/\s(Electron|synapse-app|Synapse)\/\S+/gi, ''));
    const perms = () => readJson(PERMS_FILE, {});
    s.setPermissionCheckHandler((_wc, permission, origin) => ALLOW.has(permission) || perms()[`${new URL(origin || 'about:blank').origin} ${permission}`] === true);
    s.setPermissionRequestHandler((wc, permission, callback, details) => {
      if (ALLOW.has(permission)) return callback(true);
      if (!ASK.has(permission)) return callback(false);
      const origin = originOf(details.requestingUrl || wc.getURL());
      if (!origin) return callback(false);
      const key = `${origin} ${permission}`, saved = perms()[key];
      if (saved !== undefined) return callback(!!saved);
      const what = permission === 'media' ? (details.mediaTypes?.includes('video') ? 'your camera and microphone' : 'your microphone')
        : permission === 'geolocation' ? 'your location' : permission === 'notifications' ? 'to show notifications'
        : permission === 'display-capture' ? 'to share your screen' : permission === 'clipboard-read' ? 'to read your clipboard' : permission;
      const b = browserOf(wc) || main, t = b.tabOf(wc);
      b.ask({ kind: 'permission', tab: t?.id, text: `${hostOf(origin)} wants ${what}`, resolve: async (choice) => {
        if (choice === 'always' || choice === 'never') { const p = perms(); p[key] = choice === 'always'; writeJson(PERMS_FILE, p); }
        const ok = choice === 'always' || choice === 'once';
        if (ok && permission === 'media' && process.platform === 'darwin') {
          for (const m of details.mediaTypes?.length ? details.mediaTypes : ['audio']) { const k = m === 'video' ? 'camera' : 'microphone'; if (systemPreferences.getMediaAccessStatus(k) !== 'granted') await systemPreferences.askForMediaAccess(k).catch(() => false); }
        }
        callback(ok);
      } });
    });
    // downloads go to ~/Downloads, never a dialog; the sidebar shows them
    s.on('will-download', (_e, item, wc) => (browserOf(wc) || main).download(item));
    // pages wait for the block lists (from the cache after the first run), at most a few seconds
    adsReady = Promise.race([applyAdblock(), new Promise((r) => setTimeout(r, 4000))]);
    return adsReady;
  }
  async function applyAdblock() {
    const want = opt().adblock !== false;
    if (want === blockerOn) return;
    blockerOn = want;
    try {
      if (want) {
        if (!blocker) {
          const { ElectronBlocker } = await import('@ghostery/adblocker-electron');
          blocker = await ElectronBlocker.fromPrebuiltAdsAndTracking(globalThis.fetch, {
            path: ADS_CACHE, read: (p) => fs.promises.readFile(p), write: (p, b) => fs.promises.writeFile(p, b),
          });
          blocker.on('request-blocked', (req) => { const id = req.tabId; if (id == null) return; blocked.set(id, (blocked.get(id) || 0) + 1); pushAll(); });
        }
        if (blockerOn) blocker.enableBlockingInSession(ses());
      } else if (blocker) blocker.disableBlockingInSession(ses());
    } catch (e) { blockerOn = false; console.error('Synapse Browser ad blocking:', e.message); }
  }

  // ------------------------------------------------------------ one window with its tabs
  // Synapse Browser is one window, plus one more for each page popped out when Settings > Browser > Pop out says
  // "Own window". The session, ad blocking and saved logins are shared; tabs, the page area and the bars are per window.
  function makeBrowser({ primary = true } = {}) {
    let win = null, tabs = [], active = null, pageRect = null, sidebar = true, find = null, offer = null, self = null;
    const closed = []; // recently closed tabs, for ⇧⌘T (this run only)
    const downloads = [];
    const tabById = (id) => tabs.find((t) => t.id === id);
    const activeTab = () => tabById(active) || null;

    // ------------------------------------------------------------ tabs
    function makeView(t) {
      const view = new WebContentsView({ webPreferences: {
        partition: PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: true,
        preload: path.join(root, 'web-tab-preload.cjs'), spellcheck: true, scrollBounce: true,
      } });
      view.setBackgroundColor('#ffffff');
      return wire(t, view);
    }
    // a tab's page: keep its title, icon and address in step and give it the browser's keys, menu and new-tab rules
    function wire(t, view) {
      try { view.setBorderRadius(14); } catch {}
      t.view = view;
      const wc = view.webContents;
      // every listener goes through on(), so a page that leaves (Back to the agent) takes none of the browser's keys with it
      const offs = [];
      const on = (ev, fn) => { wc.on(ev, fn); offs.push(() => wc.removeListener(ev, fn)); };
      t.unwire = () => { for (const off of offs.splice(0)) try { off(); } catch {} };
      const sync = () => { if (!wc.isDestroyed()) { t.url = wc.getURL() || t.url; t.title = wc.getTitle() || t.title; } pushSoon(); saveSoon(); };
      for (const ev of ['did-navigate', 'did-navigate-in-page', 'page-title-updated', 'did-start-loading', 'did-stop-loading', 'audio-state-changed']) on(ev, sync);
      on('did-start-navigation', (d) => { if (d.isMainFrame && !d.isSameDocument) { blocked.delete(wc.id); if (offer?.tab === t.id && offer.kind !== 'save') clearOffer(); } });
      on('page-favicon-updated', (_e, icons) => { t.icon = icons.find((u) => /^https?:|^data:/.test(u)) || null; pushSoon(); saveSoon(); });
      on('found-in-page', (_e, r) => { if (find && active === t.id) { find.matches = r.matches; find.at = r.activeMatchOrdinal; push(); } });
      on('enter-html-full-screen', () => { t.full = true; place(); });
      on('leave-html-full-screen', () => { t.full = false; place(); });
      on('render-process-gone', () => { setTimeout(() => { if (!wc.isDestroyed()) wc.reload(); }, 500); });
      on('before-input-event', (e, input) => keys(e, input));
      on('context-menu', (_e, p) => contextMenu(t, p));
      wc.setWindowOpenHandler((d) => {
        // a sign-in popup (window.open with a size) stays a real window: the page that opened it waits for its answer
        if (d.disposition === 'new-window' && d.features) return { action: 'allow', overrideBrowserWindowOptions: { width: 520, height: 680, autoHideMenuBar: true, parent: win || undefined } };
        if (originOf(d.url) || d.url.startsWith('about:')) newTab(d.url, { background: d.disposition === 'background-tab', after: t });
        return { action: 'deny' };
      });
      return wc;
    }
    // group: the tab group it opens in (a page opened from a grouped tab joins its group), at the group's end
    function newTab(url, { background = false, after = null, title = '', icon = null, sleeping = false, group = after?.group || null } = {}) {
      const t = { id: crypto.randomBytes(4).toString('hex'), view: null, url: url || '', title, icon, used: Date.now(), group: group || null };
      const end = group && !after ? tabs.findLastIndex((x) => x.group === group) : -1;
      const at = after ? tabs.indexOf(after) + 1 : end >= 0 ? end + 1 : tabs.length;
      tabs.splice(at > 0 ? at : tabs.length, 0, t);
      if (!sleeping) { const wc = makeView(t); if (url) wc.loadURL(url).catch(() => {}); }
      if (!background) select(t.id);
      else { place(); saveSoon(); }
      return t;
    }
    // a page from somewhere else (an agent's browser, Pop out) moves in as a tab, as it is: same page, same sign-ins
    // owner: the agent it came from ({ id, name }), so the tab can go back to it (Back to the agent)
    // focus: bring the window forward (you popped it); a page the agent opens meanwhile joins without taking focus
    async function adopt(view, owner = null, { show = true, focus = true } = {}) {
      await setupSession();
      if (!win || win.isDestroyed()) createWindow();
      const wc = view.webContents;
      const t = { id: crypto.randomBytes(4).toString('hex'), view: null, url: wc.getURL(), title: wc.getTitle(), icon: null, used: Date.now(), adopted: true, owner, group: owner?.project || null };
      wire(t, view);
      const blank = activeTab();
      if (blank && !blank.url) { const i = tabs.indexOf(blank); sleep(blank); tabs.splice(i, 1); }
      // next to the other pages of its project (its tab group), else at the end
      const last = t.group ? tabs.findLastIndex((x) => x.group === t.group) : -1;
      tabs.splice(last >= 0 ? last + 1 : tabs.length, 0, t);
      if (show) select(t.id); else { place(); saveSoon(); }
      if (!focus) { if (!win.isVisible()) win.showInactive(); return; }
      if (win.isMinimized()) win.restore();
      win.show(); win.focus();
    }
    // the page goes back where it came from: out of this window, still loaded, with none of this browser's listeners
    function release(view) {
      const t = tabs.find((x) => x.view === view); if (!t) return false;
      t.unwire?.();
      if (win && !win.isDestroyed()) try { win.contentView.removeChildView(view); } catch {}
      t.view = null;
      const i = tabs.indexOf(t); tabs.splice(i, 1);
      if (offer?.tab === t.id) clearOffer();
      if (active === t.id) { active = null; const next = tabs[i] || tabs[i - 1]; if (next) select(next.id); }
      if (!tabs.length) { saveNow(); win?.close(); return true; }
      place(); saveSoon();
      return true;
    }
    function wake(t) {
      if (alive(t)) return;
      const wc = makeView(t);
      if (t.url) wc.loadURL(t.url).catch(() => {});
    }
    function sleep(t) {
      if (!alive(t)) return;
      const wc = t.view.webContents;
      t.url = wc.getURL() || t.url; t.title = wc.getTitle() || t.title;
      if (win && !win.isDestroyed()) try { win.contentView.removeChildView(t.view); } catch {}
      try { wc.close(); } catch {}
      t.view = null;
    }
    function select(id) {
      const t = tabById(id); if (!t) return;
      active = id; t.used = Date.now();
      wake(t);
      if (find) { find = null; }
      if (offer && offer.tab !== id) clearOffer();
      place(); saveSoon();
      // a new empty tab: straight to the address field
      if (!t.url) win?.webContents.send('web:focus-url');
      else if (win?.isFocused()) wcOf(t)?.focus();
    }
    function closeTab(id) {
      const i = tabs.findIndex((t) => t.id === id); if (i < 0) return;
      const t = tabs[i];
      if (t.url) { closed.push({ url: t.url, title: t.title, icon: t.icon }); closed.splice(0, closed.length - 20); }
      sleep(t);
      tabs.splice(i, 1);
      if (offer?.tab === id) clearOffer();
      if (active === id) {
        const next = tabs[i] || tabs[i - 1];
        active = null;
        if (next) select(next.id);
      }
      if (!tabs.length) { saveNow(); win?.close(); return; }
      place(); saveSoon();
    }
    // group: the group it lands in (a string), out of any group (null), or as it was (undefined). A group's tabs stay
    // side by side: a tab dropped among them joins, one dragged out leaves
    function moveTab(id, to, group) {
      const i = tabs.findIndex((t) => t.id === id); if (i < 0) return;
      const [t] = tabs.splice(i, 1);
      tabs.splice(Math.max(0, Math.min(tabs.length, Number(to) || 0)), 0, t);
      if (group !== undefined) t.group = typeof group === 'string' && group ? group.slice(0, 80) : null;
      const blocks = [];
      for (const x of tabs) { const b = x.group && blocks.find((y) => y.group === x.group); if (b) b.tabs.push(x); else blocks.push({ group: x.group, tabs: [x] }); }
      tabs = blocks.flatMap((b) => b.tabs);
      push(); saveSoon();
    }

    // the tabs you leave alone go to sleep: their page is unloaded, the tab keeps its place, title and icon
    const sleeper = setInterval(() => {
      const mins = Number(opt().sleepMinutes) || 0;
      if (!mins) return;
      const cutoff = Date.now() - mins * 60_000;
      let changed = false;
      for (const t of tabs) {
        if (t.id === active || !alive(t) || t.used > cutoff || t.adopted) continue;
        const wc = t.view.webContents;
        if (wc.isCurrentlyAudible() || t.full) continue;
        sleep(t); changed = true;
      }
      if (changed) push();
    }, 60_000).unref?.();

    // ------------------------------------------------------------ the window
    function place() {
      if (!win || win.isDestroyed()) return;
      for (const t of tabs) {
        if (!t.view) continue;
        const show = t.id === active && (pageRect || t.full);
        const has = win.contentView.children.includes(t.view);
        if (!show) { if (has) win.contentView.removeChildView(t.view); continue; }
        if (!has) win.contentView.addChildView(t.view);
        if (t.full) { const [w, h] = win.getContentSize(); t.view.setBounds({ x: 0, y: 0, width: w, height: h }); try { t.view.setBorderRadius(0); } catch {} }
        else { t.view.setBounds(pageRect); try { t.view.setBorderRadius(14); } catch {} }
      }
      push();
    }
    async function open(url) {
      if (!app.isReady()) { pending.push(url); return; }
      await setupSession();
      if (!win || win.isDestroyed()) createWindow();
      if (url) {
        const blank = activeTab();
        if (blank && !blank.url && alive(blank)) { blank.url = url; blank.view.webContents.loadURL(url).catch(() => {}); select(blank.id); }
        else newTab(url);
      } else if (!tabs.length) newTab('');
      if (win.isMinimized()) win.restore();
      win.show(); win.focus();
    }
    function createWindow() {
      const saved = primary ? readJson(TABS_FILE, null) : null;
      // another window opens a little down and right of the one you were in
      const near = !primary ? (BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0])?.getBounds() : null;
      const b = saved?.bounds || (near ? { width: Math.max(900, near.width - 40), height: Math.max(600, near.height - 40), x: near.x + 40, y: near.y + 40 } : null);
      win = new BrowserWindow({
        width: b?.width || 1320, height: b?.height || 860, ...(b && Number.isFinite(b.x) ? { x: b.x, y: b.y } : {}), minWidth: 560, minHeight: 400,
        title: primary ? 'Synapse Browser' : 'Synapse Browser · popped out', show: false,
        titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default', trafficLightPosition: { x: 18, y: 18 },
        backgroundColor: isDark() ? '#0c0c0b' : '#f2f0eb',
        webPreferences: { preload: path.join(root, 'web-preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
      });
      win.loadFile(path.join(root, 'renderer', 'web.html'));
      win.webContents.on('before-input-event', (e, input) => keys(e, input));
      win.webContents.on('did-finish-load', () => { place(); push(); });
      win.on('resize', place);
      win.on('enter-full-screen', push); win.on('leave-full-screen', push);
      const remember = () => { if (win && !win.isDestroyed() && !win.isFullScreen()) lastBounds = win.getBounds(); saveSoon(); };
      win.on('moved', remember); win.on('resized', remember);
      // closing the window closes its tabs, popped-out agent pages too (Back to the agent is the way to keep one):
      // next time it opens on a new tab. Quitting Synapse with it open keeps them for next time, like any browser
      win.on('close', () => { if (quitting) return saveNow(); const all = tabs; tabs = []; saveNow(); tabs = all; }); // 'closed' closes every page
      win.on('closed', () => {
        const owners = new Set(tabs.filter((t) => t.owner).map((t) => t.owner.id));
        for (const t of tabs) sleep(t); tabs = [];
        for (const id of owners) toAgent?.(id, { quiet: true, closed: true }); active = null; pageRect = null; win = null; offer = null; find = null;
        if (!primary) { clearInterval(sleeper); browsers.delete(self); } });
      win.once('ready-to-show', () => win?.show());
      sidebar = saved?.sidebar !== false;
      // last time's tabs come back asleep, except the one you were on
      const list = Array.isArray(saved?.tabs) ? saved.tabs.filter((t) => originOf(t.url)).slice(0, 200) : [];
      const was = Math.min(Math.max(0, saved?.active || 0), list.length - 1);
      list.forEach((s, i) => newTab(s.url, { background: true, title: s.title, icon: s.icon, sleeping: i !== was, group: typeof s.group === 'string' ? s.group.slice(0, 80) : null }));
      if (tabs[was]) select(tabs[was].id);
    }
    let lastBounds = null;

    // ------------------------------------------------------------ the open tabs, saved (never history)
    let saveTimer = null;
    const saveSoon = () => { clearTimeout(saveTimer); saveTimer = setTimeout(saveNow, 800); };
    function saveNow() {
      clearTimeout(saveTimer);
      if (!primary || (!win && !tabs.length)) return; // only the main window's tabs come back next time
      // an agent's popped-out page is not yours to keep: it goes back to the agent, so it never comes back as a tab here
      const keep = tabs.filter((t) => originOf(t.url) && !t.owner);
      writeJson(TABS_FILE, { tabs: keep.map((t) => ({ url: t.url, title: t.title, icon: t.icon && t.icon.length < 2000 ? t.icon : null, group: t.group || null })), active: Math.max(0, keep.indexOf(activeTab())), sidebar, bounds: lastBounds || (win && !win.isDestroyed() ? win.getBounds() : null) });
    }

    // ------------------------------------------------------------ what web.html sees
    function snapshot() {
      const t = activeTab(), wc = wcOf(t);
      return {
        tabs: tabs.map((x) => ({ id: x.id, title: x.title || hostOf(x.url) || 'New tab', url: x.url, icon: x.icon || null, asleep: !x.view, owner: x.owner?.name || null, working: !!x.owner && agentBusy(x.owner.id), group: x.group || null, loading: !!wcOf(x)?.isLoading(), audible: !!wcOf(x)?.isCurrentlyAudible(), muted: !!wcOf(x)?.isAudioMuted() })),
        active, sidebar, tabsAt: opt().tabsAt === 'top' ? 'top' : 'side', dark: isDark(), fullscreen: !!win?.isFullScreen(), mac: process.platform === 'darwin',
        owner: t?.owner?.name || null,
        url: t?.url || '', canBack: !!wc?.navigationHistory.canGoBack(), canForward: !!wc?.navigationHistory.canGoForward(), loading: !!wc?.isLoading(),
        secure: /^https:/.test(t?.url || ''), zoom: wc ? Math.round(wc.getZoomFactor() * 100) : 100,
        blocked: wc ? blocked.get(wc.id) || 0 : 0, adblock: blockerOn,
        find, offer: offer ? { kind: offer.kind, text: offer.text, items: offer.items || [], id: offer.id } : null,
        downloads: downloads.map((d) => ({ id: d.id, name: d.name, state: d.state, progress: d.total ? d.received / d.total : 0 })),
        closed: closed.length,
      };
    }
    let pushTimer = null;
    const push = () => { if (win && !win.isDestroyed()) win.webContents.send('web:state', snapshot()); };
    const pushSoon = () => { clearTimeout(pushTimer); pushTimer = setTimeout(push, 50); };

    // ------------------------------------------------------------ the bar over the page: a question, a login or card to fill
    function ask(o) {
      // one at a time: a newer question answers the older one with "not now"
      if (offer?.resolve) offer.resolve('dismiss');
      offer = { id: crypto.randomBytes(4).toString('hex'), ...o };
      if (o.tab && o.tab !== active) select(o.tab);
      push();
    }
    function clearOffer() { if (offer?.resolve) offer.resolve('dismiss'); offer = null; push(); }

    // a page's preload: you are in a field of this kind
    function field(event, msg) {
      const t = tabs.find((x) => wcOf(x) === event.sender);
      if (!t || t.id !== active || !event.senderFrame) return;
      const frame = event.senderFrame, url = frame.url, kind = msg?.kind;
      if (offer && offer.kind === 'save') return; // finish that question first
      if (kind === 'login') {
        const list = signIns.loginsFor(url);
        if (!list.length || !originOf(url)) return;
        if (offer?.kind === 'login' && offer.tab === t.id) return;
        ask({ kind: 'login', tab: t.id, frame: [frame.processId, frame.routingId], host: hostOf(url), text: `Use a saved login for ${hostOf(url)}`, items: list.map((l) => ({ id: l.base, label: l.user || '(no username)' })) });
      } else if (kind === 'card') {
        const list = cards.list();
        if (!list.length) return;
        if (offer?.kind === 'card' && offer.tab === t.id) return;
        ask({ kind: 'card', tab: t.id, frame: [frame.processId, frame.routingId], host: hostOf(url), text: `Fill a saved card on ${hostOf(t.url || url) || 'this page'}`,
          items: list.map((c) => ({ id: c.id, label: `${c.nickname || c.brand} •••• ${c.last4}${c.month ? `  ${String(c.month).padStart(2, '0')}/${String(c.year).slice(-2)}` : ''}` })) });
      }
    }

    // a page's preload: a sign-in form was sent; offer to save it when it is new or changed
    function submitted(event, msg) {
      const t = tabs.find((x) => wcOf(x) === event.sender);
      const url = event.senderFrame?.url, host = hostOf(url);
      const username = String(msg?.username || '').slice(0, 512), password = String(msg?.password || '');
      if (!t || !host || !originOf(url) || !password || password.length > 4096) return;
      if (readJson(NEVER_FILE, []).includes(host)) return;
      const same = signIns.loginsFor(url).find((l) => l.user === username);
      if (same) { try { if (signIns.secret(same.base).password === password) return; } catch {} }
      ask({ kind: 'save', tab: t.id, text: same ? `Update the saved password for ${username || host}?` : `Save the password for ${username ? `${username} on ` : ''}${host}?`,
        resolve: (choice) => {
          if (choice === 'save') { try { signIns.add({ site: host, username: username || host, password }); } catch (e) { console.error('Save login:', e.message); } }
          if (choice === 'never') { const n = readJson(NEVER_FILE, []); if (!n.includes(host)) { n.push(host); writeJson(NEVER_FILE, n); } }
        } });
    }


    function fill(itemId) {
      const o = offer; if (!o || !['login', 'card'].includes(o.kind)) return;
      const frame = webFrameMain.fromId(o.frame[0], o.frame[1]);
      if (!frame || frame.isDestroyed?.()) { clearOffer(); throw new Error('That page is gone.'); }
      if (o.kind === 'login') {
        // only into the site the login is for, and only the frame you were typing in
        if (hostOf(frame.url) !== o.host || !signIns.loginsFor(frame.url).some((l) => l.base === itemId)) throw new Error('This login is not for this page.');
        const s = signIns.secret(itemId);
        frame.send('web:fill', { kind: 'login', username: s.username, password: s.password });
      } else {
        const c = cards.secret(itemId);
        // card forms (Stripe, Adyen) split the fields into one frame each, all from the payment provider: fill every
        // frame of that origin in this tab, and no other
        const wc = wcOf(tabById(o.tab)), origin = frame.origin;
        const frames = wc && origin && origin !== 'null' ? wc.mainFrame.framesInSubtree.filter((f) => f.origin === origin) : [frame];
        for (const f of frames) f.send('web:fill', { kind: 'card', number: c.number, cvc: c.cvc, name: c.name, month: c.month, year: c.year });
      }
      offer = null; push();
    }

    // ------------------------------------------------------------ keys (the window and every page)
    function keys(e, i) {
      if (i.type !== 'keyDown') return;
      const mod = process.platform === 'darwin' ? i.meta : i.control;
      const k = i.key.toLowerCase(), t = activeTab(), wc = wcOf(t);
      let hit = true;
      if (mod && !i.alt && !i.shift && k === 't') { newTab('', { group: activeTab()?.group || null }); }
      else if (mod && !i.alt && i.shift && k === 't') { const c = closed.pop(); if (c) newTab(c.url, { title: c.title, icon: c.icon }); }
      else if (mod && !i.alt && !i.shift && k === 'w') { if (t) closeTab(t.id); else win?.close(); }
      else if (mod && !i.alt && !i.shift && k === 'l') { win?.webContents.focus(); win?.webContents.send('web:focus-url'); }
      else if (mod && !i.alt && !i.shift && k === 'r') { wc?.reload(); }
      else if (mod && !i.alt && i.shift && k === 'r') { wc?.reloadIgnoringCache(); }
      else if (mod && !i.alt && (k === '[' || (k === 'arrowleft' && !i.shift))) { wc?.navigationHistory.goBack(); }
      else if (mod && !i.alt && (k === ']' || (k === 'arrowright' && !i.shift))) { wc?.navigationHistory.goForward(); }
      else if (mod && !i.alt && !i.shift && k === 'f') { find = { text: find?.text || '', matches: 0, at: 0 }; push(); win?.webContents.focus(); win?.webContents.send('web:focus-find'); }
      else if (mod && !i.alt && !i.shift && k === 's') { sidebar = !sidebar; push(); saveSoon(); }
      else if (mod && !i.alt && !i.shift && (k === '=' || k === '+')) { if (wc) wc.setZoomFactor(Math.min(3, wc.getZoomFactor() + 0.1)); push(); }
      else if (mod && !i.alt && !i.shift && k === '-') { if (wc) wc.setZoomFactor(Math.max(0.3, wc.getZoomFactor() - 0.1)); push(); }
      else if (mod && !i.alt && !i.shift && k === '0') { wc?.setZoomFactor(1); push(); }
      else if (mod && !i.alt && !i.shift && /^[1-9]$/.test(k)) { const n = Number(k); const x = n === 9 ? tabs.at(-1) : tabs[n - 1]; if (x) select(x.id); }
      else if (i.control && k === 'tab') { const n = tabs.findIndex((x) => x.id === active); const x = tabs[(n + (i.shift ? -1 : 1) + tabs.length) % tabs.length]; if (x) select(x.id); }
      else if (mod && i.alt && k === 'i') { wc?.toggleDevTools(); }
      else if (mod && !i.alt && i.shift && k === 'c') { if (t?.url) clipboard.writeText(t.url); }
      else if (k === 'escape' && find) { stopFind(); }
      else if (k === 'escape' && offer) { clearOffer(); hit = false; }
      else hit = false;
      if (hit) e.preventDefault();
    }
    function stopFind() { find = null; wcOf(activeTab())?.stopFindInPage('clearSelection'); push(); }

    function contextMenu(t, p) {
      {
        const items = [];
        if (p.linkURL) items.push({ label: 'Open link in new tab', click: () => newTab(p.linkURL, { background: true, after: t }) }, { label: 'Copy link', click: () => clipboard.writeText(p.linkURL) }, { type: 'separator' });
        if (p.hasImageContents && p.srcURL) items.push({ label: 'Open image in new tab', click: () => newTab(p.srcURL, { background: true, after: t }) }, { label: 'Copy image', click: () => wcOf(t)?.copyImageAt(p.x, p.y) }, { label: 'Save image', click: () => wcOf(t)?.downloadURL(p.srcURL) }, { type: 'separator' });
        if (p.selectionText) items.push({ label: 'Copy', role: 'copy' }, { label: `Search for “${p.selectionText.slice(0, 30)}${p.selectionText.length > 30 ? '…' : ''}”`, click: () => newTab(toUrl(p.selectionText), { after: t }) }, { type: 'separator' });
        if (p.isEditable) items.push({ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { type: 'separator' });
        if (p.misspelledWord) for (const s of p.dictionarySuggestions.slice(0, 4)) items.unshift({ label: s, click: () => wcOf(t)?.replaceMisspelling(s) });
        items.push({ label: 'Back', enabled: !!wcOf(t)?.navigationHistory.canGoBack(), click: () => wcOf(t)?.navigationHistory.goBack() }, { label: 'Reload', click: () => wcOf(t)?.reload() }, { type: 'separator' }, { label: 'Inspect', click: () => wcOf(t)?.inspectElement(p.x, p.y) });
        Menu.buildFromTemplate(items).popup({ window: win || undefined });
      }
    }

    // ------------------------------------------------------------ what web.html asks for
    function act(action, a = {}) {
      const t = activeTab(), wc = wcOf(t);
      switch (action) {
        case 'bounds': {
          const r = a.rect;
          pageRect = r && [r.x, r.y, r.width, r.height].every(Number.isFinite) && r.width > 10 && r.height > 10
            ? { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) } : null;
          place(); return;
        }
        case 'go': {
          const url = toUrl(a.text); if (!url) return;
          if (t) { if (!alive(t)) makeView(t); t.url = url; t.view.webContents.loadURL(url).catch(() => {}); t.view.webContents.focus(); }
          else newTab(url);
          break;
        }
        case 'back': wc?.navigationHistory.goBack(); break;
        case 'forward': wc?.navigationHistory.goForward(); break;
        // a page an agent's browser popped out goes back into that agent's panel
        case 'to-agent': if (t?.owner && toAgent) toAgent(t.owner.id); return;
        case 'reload': if (wc?.isLoading()) wc.stop(); else wc?.reload(); break;
        case 'new-tab': newTab(a.url ? toUrl(a.url) : '', { group: typeof a.group === 'string' ? a.group.slice(0, 80) : a.group === false ? null : activeTab()?.group || null }); break;
        case 'close-tab': closeTab(a.tab); return;
        case 'select-tab': select(a.tab); return;
        case 'move-tab': moveTab(a.tab, a.to, Object.hasOwn(a, 'group') ? a.group : undefined); return;
        case 'mute-tab': { const x = wcOf(tabById(a.tab)); if (x) x.setAudioMuted(!x.isAudioMuted()); break; }
        case 'sleep-tab': { const x = tabById(a.tab); if (x && x.id !== active) sleep(x); break; }
        case 'sidebar': sidebar = !sidebar; saveSoon(); break;
        case 'find': {
          const text = String(a.text || '');
          find = { text, matches: find?.matches || 0, at: find?.at || 0 };
          if (!wc) break;
          if (!text) { wc.stopFindInPage('clearSelection'); find.matches = 0; find.at = 0; }
          else wc.findInPage(text, { forward: a.back !== true, findNext: !!a.next });
          break;
        }
        case 'find-stop': stopFind(); return;
        case 'zoom-reset': wc?.setZoomFactor(1); break;
        case 'answer': { const o = offer; if (!o || o.id !== a.id) return; offer = null; o.resolve?.(String(a.choice || 'dismiss')); break; }
        case 'fill': fill(String(a.item || '')); return;
        case 'dismiss': clearOffer(); return;
        case 'reveal-download': { const d = downloads.find((x) => x.id === a.id); if (d) shell.showItemInFolder(d.file); return; }
        case 'open-download': { const d = downloads.find((x) => x.id === a.id); if (d && d.state === 'completed') shell.openPath(d.file); return; }
        case 'clear-downloads': downloads.splice(0); break;
        case 'settings': openSettings?.(); return;
        case 'copy-url': if (t?.url) clipboard.writeText(t.url); return;
        case 'external': if (t?.url && originOf(t.url)) shell.openExternal(t.url); return;
        default: throw new Error(`Unknown action ${action}.`);
      }
      push();
    }
    function download(item) {
      const dir = path.join(os.homedir(), 'Downloads');
      let name = item.getFilename().replace(/[/\\]/g, '_') || 'download', file = path.join(dir, name), n = 1;
      while (fs.existsSync(file)) { const ext = path.extname(name); file = path.join(dir, `${path.basename(name, ext)} (${n++})${ext}`); }
      item.setSavePath(file);
      const d = { id: crypto.randomBytes(4).toString('hex'), file, name: path.basename(file), state: 'progressing', received: 0, total: item.getTotalBytes() };
      downloads.unshift(d); downloads.splice(8);
      item.on('updated', (_ev, state) => { d.state = state; d.received = item.getReceivedBytes(); d.total = item.getTotalBytes(); push(); });
      item.once('done', (_ev, state) => { d.state = state; d.received = item.getReceivedBytes(); push(); });
      push();
    }

    function applyLook() { if (win && !win.isDestroyed()) win.setBackgroundColor(isDark() ? '#0c0c0b' : '#f2f0eb'); push(); }
    self = {
      primary, open, adopt, release, act, snapshot, field, submitted, ask, download, push, pushSoon, saveNow, applyLook,
      tabs: () => tabs, tabOf: (wc) => tabs.find((x) => wcOf(x) === wc), isWindow: (wc) => !!win && !win.isDestroyed() && wc === win.webContents && win.webContents,
      owns: (wc) => (!!win && !win.isDestroyed() && wc === win.webContents) || tabs.some((x) => wcOf(x) === wc), isOpen: () => !!win && !win.isDestroyed(),
      focus: () => { if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } },
    };
    return self;
  }

  const browsers = new Set();
  const main = makeBrowser({ primary: true }); browsers.add(main);
  // ⌘N in Synapse Browser, or a popped-out page with "Own window": one more window, not saved for next time
  function newWindow() { const b = makeBrowser({ primary: false }); browsers.add(b); return b; }

  ipcMain.on('web:field', (event, msg) => browserOf(event.sender)?.field(event, msg));
  ipcMain.on('web:submitted', (event, msg) => browserOf(event.sender)?.submitted(event, msg));
  ipcMain.handle('web:act', async (event, msg) => {
    const b = [...browsers].find((x) => x.isWindow(event.sender));
    if (!b || event.senderFrame !== event.sender.mainFrame) return { ok: false, error: 'Untrusted frame.' };
    try { return { ok: true, value: await b.act(String(msg?.action || ''), msg?.args || {}) }; } catch (e) { return { ok: false, error: e.message }; }
  });
  ipcMain.handle('web:state', (event) => [...browsers].find((x) => x.isWindow(event.sender))?.snapshot() ?? null);
  nativeTheme.on('updated', pushAll);

  // ------------------------------------------------------------ settings and import (from Synapse's Settings)
  async function importCookies(list) {
    setupSession();
    const s = ses();
    let n = 0;
    // in batches: a few thousand cookies at once would starve the main process
    for (let i = 0; i < list.length; i += 200) {
      await Promise.all(list.slice(i, i + 200).map(async (c) => {
        const host = c.domain.replace(/^\./, '');
        const url = `${c.secure ? 'https' : 'http'}://${host}${c.path || '/'}`;
        const details = { url, name: c.name, value: c.value, path: c.path || '/', secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite, ...(c.domain.startsWith('.') ? { domain: c.domain } : {}), ...(c.expirationDate ? { expirationDate: c.expirationDate } : {}) };
        if (c.name.startsWith('__Host-')) delete details.domain;
        try { await s.cookies.set(details); n++; } catch {}
      }));
    }
    await s.cookies.flushStore().catch(() => {});
    return n;
  }
  async function clearData(what = 'all') {
    setupSession();
    const s = ses();
    if (what === 'cookies') await s.clearStorageData({ storages: ['cookies'] });
    else { await s.clearStorageData(); await Promise.all([s.clearCache(), s.clearAuthCache()]); }
    for (const b of browsers) for (const t of b.tabs()) wcOf(t)?.reload();
  }
  function applySettings() { if (sessionReady) applyAdblock(); for (const b of browsers) b.applyLook(); }
  async function stats() {
    let cookies = 0;
    try { cookies = (await ses().cookies.get({})).length; } catch {}
    const all = [...browsers].flatMap((b) => b.tabs());
    return { cookies, cards: cards.list().length, tabs: all.length, awake: all.filter((t) => t.view).length };
  }

  // a page popped out of an agent's browser: into its own window, or into this window in a group named for its project
  function adopt(view, owner = null) {
    if (opt().popOut === 'window') return newWindow().adopt(view, owner);
    return main.adopt(view, owner);
  }
  // an agent's pages popped out together: one window (or this one), side by side in the agent's group, `shown` in front
  // an agent's pages already out stay together: its new ones go to the window its others are in
  async function adoptAll(views, owner = null, shown = views.length - 1, { focus = true } = {}) {
    const home = owner && [...browsers].find((b) => b.isOpen() && b.tabs().some((t) => t.owner?.id === owner.id));
    const b = home || (opt().popOut === 'window' ? newWindow() : main);
    for (const [i, view] of views.entries()) await b.adopt(view, owner, { show: i === shown || (shown < 0 && i === views.length - 1), focus });
  }
  const release = (view) => [...browsers].some((b) => b.release(view));
  // every tab in every window, for an agent's @ menu (what you can tag in a chat)
  function list() {
    return [...browsers].flatMap((b, w) => b.tabs().filter((t) => originOf(t.url)).map((t) => ({ id: t.id, title: t.title || hostOf(t.url), url: t.url, group: t.group || null, window: w })));
  }

  // the pages you tag in a chat: title, address and the text on screen (a sleeping tab gives its address only)
  async function read(ids) {
    const all = [...browsers].flatMap((b) => b.tabs());
    return Promise.all(ids.map(async (id) => {
      const t = all.find((x) => x.id === id); if (!t) return null;
      let text = '';
      if (alive(t)) try { text = String(await Promise.race([t.view.webContents.executeJavaScript('document.body ? document.body.innerText : ""', true), new Promise((r) => setTimeout(() => r(''), 3000))]) || ''); } catch {}
      return { id, title: t.title || hostOf(t.url), url: t.url, group: t.group || null, text: text.replace(/\n{3,}/g, '\n\n').trim().slice(0, 6000) };
    })).then((r) => r.filter(Boolean));
  }

  // a tagged tab's look, for the hover card in the chat: a small JPEG, taken only when asked and kept for 20s so
  // moving the pointer over and off a tag costs one capture. A sleeping or hidden tab keeps its last good picture.
  const shots = new Map();
  async function shot(id) {
    const t = [...browsers].flatMap((b) => b.tabs()).find((x) => x.id === id);
    if (!t) return null;
    const card = { id, title: t.title || hostOf(t.url), url: t.url, group: t.group || null, icon: t.icon || null };
    const had = shots.get(id);
    if (had && had.url === t.url && Date.now() - had.at < 20_000) return { ...card, image: had.image };
    let image = had?.url === t.url ? had.image : null;
    if (alive(t)) try {
      const img = await Promise.race([t.view.webContents.capturePage(), new Promise((r) => setTimeout(() => r(null), 1500))]);
      if (img && !img.isEmpty()) {
        image = `data:image/jpeg;base64,${img.resize({ width: 480, quality: 'good' }).toJPEG(72).toString('base64')}`;
        shots.set(id, { url: t.url, at: Date.now(), image });
      }
    } catch {}
    return { ...card, image };
  }

  app.whenReady().then(() => { for (const u of pending.splice(0)) main.open(u); });
  let quitting = false; app.on('before-quit', () => { quitting = true; });
  // bring forward the window an agent's pages are in
  const showAgent = (id) => { const b = [...browsers].find((x) => x.isOpen() && x.tabs().some((t) => t.owner?.id === id)); if (b) b.focus(); return !!b; };
  return { refresh: pushAll, showAgent, open: (url) => main.open(url), adopt, adoptAll, release, list, read, shot, importCookies, clear: clearData, applySettings, stats, isOpen: () => [...browsers].some((b) => b.isOpen()), flush: () => main.saveNow() };
}
