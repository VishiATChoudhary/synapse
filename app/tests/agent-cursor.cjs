// Films the agent's cursor: an agent opens a page, clicks buttons far apart, types and hovers, while frames of the
// page are saved. electron tests/agent-cursor.cjs --out=DIR ; ffmpeg -framerate 30 -i DIR/f%04d.png out.mp4
const { app, BrowserWindow, webContents } = require('electron');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const OUT = process.argv.find((a) => a.startsWith('--out='))?.slice(6);
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cursor-'));
app.setPath('userData', path.join(DATA, 'ud'));
setTimeout(() => app.exit(3), 60000);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const PAGE = `<!doctype html><meta charset=utf-8><title>Flights</title><style>body{margin:0;font:15px system-ui;background:#f6f5f1;color:#1a1a18}
.w{padding:48px 64px}h1{font-size:34px;letter-spacing:-.03em;margin:0 0 24px}input{font:15px system-ui;padding:12px 14px;border:1px solid #d6d2c8;border-radius:10px;width:320px}
button{font:500 15px system-ui;padding:12px 18px;border-radius:10px;border:1px solid #d6d2c8;background:#fff;cursor:pointer}button:hover{background:#efeee9}
.row{display:flex;gap:16px;margin:28px 0}.far{position:absolute;right:80px;bottom:90px;background:#1a1a18;color:#fff}</style>
<div class=w><h1>Find a flight</h1><input placeholder="Where to?"><div class=row><button>Lisbon</button><button>Porto</button><button>Madrid</button></div>
<p id=out>Nothing picked yet.</p></div><button class=far onclick="document.getElementById('out').textContent='Booked'">Book</button>
<script>document.querySelectorAll('.row button').forEach(b=>b.onclick=()=>document.getElementById('out').textContent='Picked '+b.textContent)</script>`;
app.whenReady().then(async () => {
  const server = http.createServer((q, r) => { r.setHeader('content-type', 'text/html; charset=utf-8'); r.end(PAGE); }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const win = new BrowserWindow({ width: 1100, height: 720, show: true });
  await win.loadURL('data:text/html,<body style="background:#111">');
  const { createAgentBrowser } = await import(path.join(__dirname, '..', 'agent-browser.mjs'));
  const ab = createAgentBrowser({ dataDir: DATA, root: path.join(__dirname, '..'), getWin: () => win, agentName: () => 'Claude', askSites: () => false, packaged: false });
  ab.setBounds('a1', { x: 0, y: 0, width: 1100, height: 720 });
  const first = await ab.agentAct('a1', 'open', { url: `http://127.0.0.1:${server.address().port}/` });
  await wait(600);
  const page = webContents.getAllWebContents().find((w) => w.getURL().startsWith('http://127.0.0.1'));
  let n = 0, on = true;
  (async () => { while (on) { const t = Date.now(); try { const img = await page.capturePage(); fs.writeFileSync(path.join(OUT, `f${String(n++).padStart(4, '0')}.png`), img.resize({ width: 1100 }).toPNG()); } catch {} await wait(Math.max(0, 33 - (Date.now() - t))); } })();
  const refs = Object.fromEntries([...String(first.elements || JSON.stringify(first)).matchAll(/\[(\d+)\][^\n]*?(Lisbon|Porto|Madrid|Book|Where to)/g)].map((m) => [m[2], Number(m[1])]));
  console.log('refs', JSON.stringify(refs));
  const t0 = Date.now();
  await ab.agentAct('a1', 'type', { ref: refs['Where to'], text: 'Lisbon' });
  await ab.agentAct('a1', 'click', { ref: refs.Madrid });
  await ab.agentAct('a1', 'click', { ref: refs.Lisbon });
  await ab.agentAct('a1', 'hover', { ref: refs.Porto });
  await ab.agentAct('a1', 'click', { ref: refs.Book });
  console.log('actions took', Date.now() - t0, 'ms');
  await wait(700); on = false; await wait(100);
  console.log('frames', n, 'result', await page.executeJavaScript(`document.getElementById('out').textContent`));
  server.close(); app.exit(0);
});
