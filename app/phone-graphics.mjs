// Chat graphics for the phone. The desktop chat draws ```mermaid, ```svg and ```html preview blocks in place;
// the phone must never run code or HTML (App Store 2.5.2), so this Mac draws each one in a hidden window and
// the phone gets the picture as an ordinary image. A block not drawn yet stays code on the phone, and the
// picture replaces it once it is ready (onChange). Pictures are kept in ~/.synapse/media by a hash of the source.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DIR } from './phone-media.mjs';

const VENDOR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'vendor', 'mermaid.min.js');
const WIDTH = 450;              // css pixels the graphic is laid out in
const ZOOM = 2;                 // drawn at twice that, sharp on a phone
const MAX_HEIGHT = 2400;
const GIVE_UP = 20_000;         // a page that never settles is left as code
const FENCE = /```([\w ]+)\n([\s\S]*?)\n```/g;

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 20);
const file = (key) => path.join(DIR, `g${key}.png`);

// the blocks of a message the desktop would draw, with the same rules (plain ```html only if it is a whole page)
export function blocksIn(text) {
  const out = [];
  for (const m of String(text || '').matchAll(FENCE)) {
    const lang = m[1].trim().toLowerCase(), src = m[2];
    let kind = null;
    if (lang === 'mermaid') kind = 'mermaid';
    else if (lang === 'svg' && /<svg[\s>]/i.test(src)) kind = 'svg';
    else if (lang === 'html preview' || lang === 'visual' || (lang === 'html' && /^\s*(<!doctype html|<html[\s>])/i.test(src))) kind = 'html';
    if (kind) out.push({ kind, src, whole: m[0] });
  }
  return out;
}

const state = new Map(); // key -> 'queued' | 'failed'
const queue = [];
let running = false, onChange = () => {};
export const setOnChange = (f) => { onChange = f; };

// a drawn picture as { mime, data } (base64), or null; asks for it to be drawn when it is not there yet
export function picture(kind, src) {
  const key = sha(`${kind}\0${src}`), f = file(key);
  try { return { mime: 'image/png', data: fs.readFileSync(f).toString('base64') }; } catch {}
  if (!state.has(key)) { state.set(key, 'queued'); queue.push({ key, kind, src }); pump(); }
  return null;
}

async function pump() {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      const job = queue.shift();
      try {
        const png = await draw(job.kind, job.src);
        fs.mkdirSync(DIR, { recursive: true });
        fs.writeFileSync(file(job.key), png);
        state.delete(job.key);
        onChange();
      } catch (e) { state.set(job.key, 'failed'); if (process.env.SYNAPSE_DEBUG) console.error('graphic', job.kind, e.message); }
    }
  } finally { running = false; }
}

const BASE = '<meta charset="utf-8"><style>html,body{margin:0;background:#FBFAF7;color:#16130F;font:15px -apple-system,system-ui,sans-serif}#g{display:inline-block;padding:16px;max-width:418px}#g svg{max-width:100%;height:auto}</style><div id="g"></div>';
let mermaidJs = null;

// every graphic is a data: page, so nothing drawn can read this Mac's files; the agent's own html runs as it
// would in the desktop sandbox (its scripts and CDN libraries included), then is photographed
async function load(win, kind, src) {
  const url = (html) => `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
  if (kind === 'html') return win.loadURL(url(src));
  await win.loadURL(url(BASE));
  if (kind === 'svg') return win.webContents.executeJavaScript(`document.getElementById('g').innerHTML = ${JSON.stringify(src)}; window.__done = true`);
  mermaidJs ||= fs.readFileSync(VENDOR, 'utf8');
  await win.webContents.executeJavaScript(`${mermaidJs}\n;0`);
  return win.webContents.executeJavaScript(`
    mermaid.initialize({ startOnLoad: false, theme: 'neutral', securityLevel: 'strict' });
    mermaid.render('m', ${JSON.stringify(src)}).then(({ svg }) => { document.getElementById('g').innerHTML = svg; window.__done = true; })
      .catch(() => { window.__failed = true; }); 0`);
}

// one hidden window draws them all, one at a time; made when first needed, again if it crashed
let painter = null;
async function canvas() {
  if (painter && !painter.isDestroyed() && !painter.webContents.isCrashed()) return painter;
  const { BrowserWindow } = await import('electron');
  painter = new BrowserWindow({
    show: false, width: WIDTH * ZOOM, height: 200, useContentSize: true, paintWhenInitiallyHidden: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, offscreen: true, partition: 'synapse-phone-graphics' },
  });
  painter.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  painter.webContents.on('will-navigate', (e) => e.preventDefault());
  return painter;
}

async function draw(kind, src) {
  const win = await canvas();
  win.setContentSize(WIDTH * ZOOM, 200);
  try {
    await load(win, kind, src);
    win.webContents.setZoomFactor(ZOOM);
    const until = Date.now() + GIVE_UP;
    if (kind === 'html') await new Promise((r) => setTimeout(r, 1500)); // charts animate in and fetch their scripts
    else {
      for (;;) {
        const s = await win.webContents.executeJavaScript('window.__failed ? "failed" : window.__done ? "done" : ""');
        if (s === 'failed') throw new Error('could not draw');
        if (s === 'done') break;
        if (Date.now() > until) throw new Error('timed out');
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const box = await win.webContents.executeJavaScript(kind === 'html'
      ? '({ w: Math.max(document.documentElement.scrollWidth, 320), h: Math.max(document.body.scrollHeight, document.body.getBoundingClientRect().bottom) + 16 })'
      : '(() => { const r = document.getElementById("g").getBoundingClientRect(); return { w: Math.ceil(r.width), h: Math.ceil(r.height) }; })()');
    const w = Math.round(Math.min(Math.max(box.w, 80), WIDTH) * ZOOM), h = Math.round(Math.min(Math.max(box.h, 60) * ZOOM, MAX_HEIGHT));
    win.setContentSize(WIDTH * ZOOM, h);
    await new Promise((r) => setTimeout(r, 120));
    const img = await win.webContents.capturePage({ x: 0, y: 0, width: w, height: h });
    if (img.isEmpty()) throw new Error('empty');
    return img.toPNG();
  } finally { win.webContents.loadURL('about:blank').catch(() => {}); } // the agent's page stops running
}
