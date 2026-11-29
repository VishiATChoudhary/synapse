// Chat graphics for the phone: the Mac draws ```mermaid, ```svg and ```html preview blocks into pictures.
// Run: electron tests/phone-graphics.cjs
const { app } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

process.env.SYNAPSE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-graphics-'));
const fail = (m) => { console.error(`FAIL phone graphics: ${m}`); app.exit(1); };

app.whenReady().then(async () => {
  const g = await import(pathToFileURL(path.join(__dirname, '..', 'phone-graphics.mjs')).href);
  const jobs = [
    ['mermaid', 'flowchart LR\n  P[Phone] --> R[Relay] --> M[Mac]'],
    ['svg', '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="#FF4400"/></svg>'],
    ['html', '<!doctype html><html><body><h1 id=x>wait</h1><script>x.textContent = "ran"</script></body></html>'],
  ];
  const text = `Here:\n\`\`\`mermaid\n${jobs[0][1]}\n\`\`\`\nand plain \`\`\`js\nconst a = 1\n\`\`\`\n\`\`\`html\n<div>snippet</div>\n\`\`\``;
  const kinds = g.blocksIn(text).map((b) => b.kind);
  if (kinds.join() !== 'mermaid') return fail(`blocks found: ${kinds}`);
  let changes = 0;
  g.setOnChange(() => { changes++; });
  for (const [k, s] of jobs) if (g.picture(k, s)) return fail(`${k} was there before drawing`);
  const until = Date.now() + 40_000;
  while (changes < jobs.length && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
  for (const [k, s] of jobs) {
    const p = g.picture(k, s);
    if (!p) return fail(`${k} not drawn`);
    const png = Buffer.from(p.data, 'base64');
    if (png.readUInt32BE(0) !== 0x89504e47 || png.readUInt32BE(16) < 100) return fail(`${k} is not a picture`);
  }
  if (g.picture('mermaid', 'flowchart LR\n  A --> ')) return fail('a broken diagram drew at once');
  await new Promise((r) => setTimeout(r, 3000));
  console.log('PASS phone graphics: mermaid, svg and html preview drawn to pictures, only drawable blocks picked');
  fs.rmSync(process.env.SYNAPSE_HOME, { recursive: true, force: true });
  app.exit(0);
});
