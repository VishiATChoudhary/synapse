// Notebooks: .ipynb files in the file viewer, and ```notebook blocks an agent writes in the chat. Both draw as
// cells: an [n] badge, the code (folds away), and its outputs. Outputs are Jupyter's own (stream, display data,
// errors) or small components an agent can name instead of pixels: table, chart, stats, markdown, image, html.
// Everything is drawn from data here; html output goes to the same sandboxed frame as an ```html graphic.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const text = (v) => (Array.isArray(v) ? v.join('') : typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v, null, 2));
const ICON = {
  fold: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  copy: '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><rect x="5" y="5" width="8" height="8" rx="2" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M3 10V4a1 1 0 0 1 1-1h6" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>',
};

// ---- parsing: a whole .ipynb, {cells: [...]}, an array of cells, or one cell
export function parseNotebook(source) {
  let data;
  try { data = typeof source === 'string' ? JSON.parse(source) : source; } catch { return null; }
  const cells = Array.isArray(data) ? data : Array.isArray(data?.cells) ? data.cells : data && typeof data === 'object' && (data.source != null || data.outputs) ? [data] : null;
  if (!cells) return null;
  const meta = data.metadata || {};
  const lang = meta.language_info?.name || meta.kernelspec?.language || data.language || 'python';
  return { title: data.title || '', lang, kernel: meta.kernelspec?.display_name || '', cells: cells.filter((c) => c && typeof c === 'object') };
}

// ---- python-ish highlighting, token by token so escaping stays right
const KW = new Set('and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield match case const let var function new this typeof'.split(' '));
function highlight(code) {
  const re = /(#[^\n]*|\/\/[^\n]*)|("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|(\b\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?\b)|([A-Za-z_][\w]*)(?=\s*\()|([A-Za-z_]\w*)/g;
  let out = '', last = 0, m;
  while ((m = re.exec(code))) {
    out += esc(code.slice(last, m.index)); last = re.lastIndex;
    const [t, c, s, n, f, w] = m;
    out += c ? `<span class="nb-c">${esc(t)}</span>` : s ? `<span class="nb-s">${esc(t)}</span>` : n ? `<span class="nb-n">${esc(t)}</span>`
      : f ? (KW.has(f) ? `<span class="nb-k">${esc(t)}</span>` : `<span class="nb-f">${esc(t)}</span>`) : KW.has(w) ? `<span class="nb-k">${esc(t)}</span>` : esc(t);
  }
  return out + esc(code.slice(last));
}

// ANSI colours in tracebacks become spans; anything else is dropped
function ansi(s) {
  const COL = { 30: 'k', 31: 'r', 32: 'g', 33: 'y', 34: 'b', 35: 'm', 36: 'c', 37: 'w', 90: 'k', 91: 'r', 92: 'g', 93: 'y', 94: 'b', 95: 'm', 96: 'c' };
  let open = 0, out = '';
  for (const part of String(s).split(/\x1b\[([\d;]*)m/).map((p, i) => [p, i % 2])) {
    const [p, isCode] = part;
    if (!isCode) { out += esc(p); continue; }
    out += '</span>'.repeat(open); open = 0;
    const codes = p.split(';').map(Number), col = codes.map((c) => COL[c]).find(Boolean), bold = codes.includes(1);
    if (col || bold) { out += `<span class="nb-a${col ? ` nb-a-${col}` : ''}${bold ? ' nb-a-bold' : ''}">`; open = 1; }
  }
  return (out + '</span>'.repeat(open)).replace(/\x1b\[[\d;]*[A-Za-z]/g, '');
}

// ---- components
const num = (v) => typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' && !isNaN(+v) ? +v : null;
const fmt = (v) => { const n = num(v); return n == null ? esc(v ?? '') : Math.abs(n) >= 1e4 || Number.isInteger(n) ? esc(n.toLocaleString('en-US', { maximumFractionDigits: 2 })) : esc(+n.toPrecision(4)); };

function table(o) {
  let rows = Array.isArray(o.rows) ? o.rows : Array.isArray(o.data) ? o.data : [];
  let cols = Array.isArray(o.columns) ? o.columns.map(String) : [];
  if (rows.length && !Array.isArray(rows[0]) && typeof rows[0] === 'object') { if (!cols.length) cols = [...new Set(rows.flatMap((r) => Object.keys(r)))]; rows = rows.map((r) => cols.map((c) => r[c])); }
  if (!cols.length && rows.length) cols = rows[0].map((_, i) => `${i}`);
  const numeric = cols.map((_, i) => rows.length > 0 && rows.every((r) => r[i] == null || num(r[i]) != null));
  const LIMIT = 50;
  const body = rows.map((r, ri) => `<tr${ri >= LIMIT ? ' class="nb-more" hidden' : ''}>${cols.map((_, i) => `<td${numeric[i] ? ' class="nb-num"' : ''} data-v="${esc(r[i] ?? '')}">${r[i] == null ? '<span class="nb-nil">–</span>' : fmt(r[i])}</td>`).join('')}</tr>`).join('');
  return `<div class="nb-table"><table><thead><tr>${cols.map((c, i) => `<th data-nb-sort="${i}"${numeric[i] ? ' class="nb-num"' : ''}>${esc(c)}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table>`
    + `${rows.length > LIMIT ? `<button type="button" class="nb-pill" data-nb-act="more">Show all ${rows.length} rows</button>` : ''}<div class="nb-foot">${rows.length} row${rows.length === 1 ? '' : 's'} × ${cols.length} column${cols.length === 1 ? '' : 's'} · click a header to sort</div></div>`;
}

function chart(o) {
  const data = Array.isArray(o.data) ? o.data : [];
  const xKey = o.x || (data[0] && Object.keys(data[0])[0]);
  const yKeys = (Array.isArray(o.y) ? o.y : o.y ? [o.y] : data[0] ? Object.keys(data[0]).filter((k) => k !== xKey && num(data[0][k]) != null) : []).slice(0, 4);
  if (!data.length || !yKeys.length) return '<p class="nb-note">Empty chart.</p>';
  const W = 600, H = 230, L = 46, R = 14, T = 14, B = 28, bar = o.kind === 'bar' || o.type === 'bar';
  const vals = data.flatMap((d) => yKeys.map((k) => num(d[k]))).filter((v) => v != null);
  let lo = Math.min(...vals, bar ? 0 : Infinity), hi = Math.max(...vals);
  if (lo === hi) { lo -= 1; hi += 1; }
  const step = 10 ** Math.floor(Math.log10((hi - lo) / 4)), tick = [1, 2, 2.5, 5, 10].map((m) => m * step).find((s) => (hi - lo) / s <= 5);
  lo = Math.floor(lo / tick) * tick; hi = Math.ceil(hi / tick) * tick;
  const n = data.length, slot = (W - L - R) / (bar ? n : Math.max(1, n - 1));
  const X = (i) => L + (bar ? slot * (i + 0.5) : slot * i), Y = (v) => T + (H - T - B) * (1 - (v - lo) / (hi - lo));
  let s = '';
  for (let v = lo; v <= hi + tick / 2; v += tick) s += `<line class="nb-grid" x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}"/><text class="nb-axis" x="${L - 8}" y="${Y(v) + 3.5}" text-anchor="end">${fmt(+v.toPrecision(6))}</text>`;
  const every = Math.ceil(n / 12);
  data.forEach((d, i) => { if (i % every === 0) s += `<text class="nb-axis" x="${X(i)}" y="${H - 8}" text-anchor="middle">${esc(String(d[xKey] ?? i).slice(0, 10))}</text>`; });
  const hl = o.highlight; // { where: "delta < -250" } is too clever; an agent can mark points with highlight: [indexes]
  const marked = new Set(Array.isArray(hl) ? hl : Array.isArray(hl?.points) ? hl.points : []);
  yKeys.forEach((k, si) => {
    const pts = data.map((d, i) => [i, num(d[k])]).filter(([, v]) => v != null);
    if (bar) {
      const w = Math.max(2, (slot * 0.7) / yKeys.length);
      for (const [i, v] of pts) s += `<rect class="nb-bar nb-s${si}${marked.has(i) ? ' nb-mark' : ''}" x="${X(i) - (slot * 0.35) + si * w}" y="${Math.min(Y(v), Y(Math.max(lo, 0)))}" width="${w - 1}" height="${Math.abs(Y(Math.max(lo, 0)) - Y(v)) || 1}" rx="3" data-tip="${esc(`${data[i][xKey] ?? i} · ${k}: ${fmt(v)}`)}"/>`;
    } else {
      const path = pts.map(([i, v], j) => `${j ? 'L' : 'M'}${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join('');
      if (yKeys.length === 1) s += `<path class="nb-area" d="${path}L${X(pts.at(-1)[0])},${Y(lo)}L${X(pts[0][0])},${Y(lo)}Z"/>`;
      s += `<path class="nb-line nb-s${si}" d="${path}"/>`;
      for (const [i, v] of pts) s += `<circle class="nb-pt nb-s${si}${marked.has(i) ? ' nb-mark' : ''}" cx="${X(i)}" cy="${Y(v)}" r="${marked.has(i) ? 5 : 3.2}" data-tip="${esc(`${data[i][xKey] ?? i} · ${k}: ${fmt(v)}`)}"/>`;
    }
  });
  const legend = yKeys.length > 1 ? `<div class="nb-legend">${yKeys.map((k, i) => `<span><i class="nb-s${i}"></i>${esc(k)}</span>`).join('')}</div>` : '';
  return `<div class="nb-chart">${o.title ? `<div class="nb-chart-title">${esc(o.title)}</div>` : ''}<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="${esc(o.title || `${yKeys.join(', ')} by ${xKey}`)}">${s}</svg>${legend}<span class="nb-tip"></span></div>`;
}

function stats(o) {
  const items = Array.isArray(o.items) ? o.items : Object.entries(o.values || {}).map(([label, value]) => ({ label, value }));
  return `<div class="nb-stats">${items.slice(0, 8).map((it) => `<div class="nb-stat"><div class="nb-stat-v">${fmt(it.value)}${it.unit ? `<small>${esc(it.unit)}</small>` : ''}</div><div class="nb-stat-l">${esc(it.label)}</div></div>`).join('')}</div>`;
}

const isUrl = (s) => /^(https?:|data:image\/)/i.test(s);
const image = (src, alt = '') => isUrl(src) ? `<img class="nb-img" alt="${esc(alt)}" src="${esc(src)}">` : `<img class="nb-img" alt="${esc(alt)}" data-local-src="${esc(src)}">`;
// html output (pandas tables, widgets' static html) gets Jupyter's quiet table look inside its frame
const FRAME_CSS = '<style>body{padding:2px 4px!important;font:13px/1.45 system-ui,sans-serif}table{border-collapse:collapse;border:0;font-variant-numeric:tabular-nums}th,td{border:0;padding:5px 10px;text-align:right}thead th{border-bottom:1px solid #8886}tbody tr:nth-child(odd){background:#8881}tbody th{font-weight:600}</style>';
const html = (h) => `<div class="code-block graphic nb-html" data-graphic="html"><div class="graphic-view" data-pending></div><pre hidden><code>${esc(FRAME_CSS + h)}</code></pre></div>`;
const pre = (t, cls = '') => `<pre class="nb-text${cls}">${ansi(t)}</pre>`;

// one output; md renders markdown (the app's own renderer)
function output(o, md) {
  const type = o.output_type || o.type || o.component || '';
  if (type === 'stream') return pre(text(o.text), o.name === 'stderr' ? ' nb-stderr' : '');
  if (type === 'error') return `<div class="nb-error"><div class="nb-error-h">${esc(o.ename || 'Error')}${o.evalue ? `: ${esc(o.evalue)}` : ''}</div>${o.traceback?.length ? pre(text(Array.isArray(o.traceback) ? o.traceback.join('\n') : o.traceback)) : ''}</div>`;
  if (type === 'execute_result' || type === 'display_data' || o.data && typeof o.data === 'object' && !Array.isArray(o.data)) {
    const d = o.data || {};
    if (d['application/vnd.synapse.cell+json']) return output(d['application/vnd.synapse.cell+json'], md);
    for (const mime of ['image/png', 'image/jpeg', 'image/gif', 'image/webp']) if (d[mime]) return image(`data:${mime};base64,${text(d[mime]).replace(/\s/g, '')}`);
    if (d['image/svg+xml']) return image(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(text(d['image/svg+xml']))}`);
    if (d['text/html']) return html(text(d['text/html']));
    if (d['text/markdown']) return `<div class="nb-md">${md(text(d['text/markdown']))}</div>`;
    if (d['text/latex']) return pre(text(d['text/latex']));
    if (d['application/json']) return pre(JSON.stringify(d['application/json'], null, 2));
    if (d['text/plain'] != null) return pre(text(d['text/plain']));
    return '';
  }
  if (/^(table|datatable|dataframe)$/i.test(type)) return table(o.props || o);
  if (/^(chart|linechart|line|barchart|bar)$/i.test(type)) return chart({ kind: /bar/i.test(type) ? 'bar' : undefined, ...(o.props || o) });
  if (/^stats?$/i.test(type)) return stats(o.props || o);
  if (/^(markdown|md)$/i.test(type)) return `<div class="nb-md">${md(text(o.text ?? o.markdown))}</div>`;
  if (/^image$/i.test(type)) return image(String(o.src || o.path || o.url || ''), o.alt);
  if (/^html$/i.test(type)) return html(text(o.html ?? o.text));
  if (/^json$/i.test(type)) return pre(JSON.stringify(o.value ?? o.data, null, 2));
  if (type === 'text' || o.text != null) return pre(text(o.text));
  return pre(JSON.stringify(o, null, 2));
}
const outLabel = (o, i) => o.title || o.label || ({ table: 'Table', datatable: 'Table', dataframe: 'Table', chart: 'Chart', linechart: 'Chart', line: 'Chart', barchart: 'Chart', bar: 'Chart', stats: 'Stats', stat: 'Stats', markdown: 'Text', md: 'Text', text: 'Text', image: 'Image', html: 'Page', json: 'Data' })[String(o.type || o.component || '').toLowerCase()] || `Output ${i + 1}`;

let seq = 0;
function cell(c, nb, md) {
  const type = c.cell_type || (c.source != null || c.outputs ? 'code' : 'markdown');
  const src = text(c.source ?? c.code);
  if (type === 'markdown') return `<div class="nb-mdcell nb-md">${md(src)}</div>`;
  if (type === 'raw') return `<div class="nb-mdcell">${pre(src)}</div>`;
  const outs = Array.isArray(c.outputs) ? c.outputs : c.output ? [c.output] : [];
  const n = c.execution_count ?? c.n ?? c.count;
  const failed = c.status === 'error' || outs.some((o) => (o.output_type || o.type) === 'error');
  const running = c.status === 'running';
  const lang = c.language || nb.lang;
  const title = c.title || (/^\s*(#|\/\/)\s*(.{3,80})/.exec(src)?.[2]) || '';
  const dur = c.duration ?? (typeof c.duration_ms === 'number' ? `${(c.duration_ms / 1000).toFixed(2)}s` : '');
  const sub = [lang, dur, c.tool, c.model].filter(Boolean).map(esc).join(' · ');
  // agent components (not Jupyter outputs) with more than one output get tabs; notebooks stack them like Jupyter
  const component = outs.length > 1 && outs.every((o) => !o.output_type);
  const id = `nb${++seq}`;
  const body = !outs.length ? '' : component
    ? `<div class="nb-out"><div class="nb-seg" role="tablist">${outs.map((o, i) => `<button type="button" role="tab" data-nb-tab="${id}-${i}" class="${i ? '' : 'on'}">${esc(outLabel(o, i))}</button>`).join('')}</div>${outs.map((o, i) => `<div class="nb-pane" data-nb-pane="${id}-${i}"${i ? ' hidden' : ''}>${output(o, md)}</div>`).join('')}</div>`
    : `<div class="nb-out">${outs.map((o) => output(o, md)).join('')}</div>`;
  return `<div class="nb-cell${failed ? ' nb-failed' : ''}${running ? ' nb-running' : ''}${c.collapsed || c.metadata?.jupyter?.source_hidden ? ' nb-folded' : ''}">`
    + `<div class="nb-head"><span class="nb-badge">[${running ? '*' : n ?? ' '}]</span><div class="nb-hl">${title ? `<div class="nb-title">${esc(title)}</div>` : ''}<div class="nb-sub"><i class="nb-dot"></i>${sub || 'code'}</div></div>`
    + `${src ? `<button type="button" class="nb-icon" data-nb-act="copy" title="Copy code">${ICON.copy}</button><button type="button" class="nb-icon nb-fold" data-nb-act="fold" title="Hide code">${ICON.fold}</button>` : ''}</div>`
    + `${src ? `<pre class="nb-code"><code>${highlight(src)}</code></pre>` : ''}${body}</div>`;
}

export function renderNotebook(nb, md = (s) => `<p>${esc(s)}</p>`) {
  const head = nb.title || nb.kernel ? `<div class="nb-top"><span class="nb-logo">nb</span><b>${esc(nb.title || 'Notebook')}</b><span class="nb-sub">${esc([nb.kernel, `${nb.cells.length} cell${nb.cells.length === 1 ? '' : 's'}`].filter(Boolean).join(' · '))}</span></div>` : '';
  return `<div class="nb">${head}${nb.cells.map((c) => cell(c, nb, md)).join('')}</div>`;
}

// ---- interaction, delegated once for the whole page
let wired = false;
export function wireNotebooks(doc = document) {
  if (wired) return; wired = true;
  doc.addEventListener('click', (e) => {
    const t = e.target.closest?.('.nb [data-nb-act], .nb [data-nb-tab], .nb [data-nb-sort]');
    if (!t) return;
    const c = t.closest('.nb-cell') || t.closest('.nb');
    if (t.dataset.nbAct === 'fold') { c.classList.toggle('nb-folded'); t.title = c.classList.contains('nb-folded') ? 'Show code' : 'Hide code'; }
    else if (t.dataset.nbAct === 'copy') { navigator.clipboard?.writeText(c.querySelector('.nb-code')?.textContent || ''); t.classList.add('nb-done'); setTimeout(() => t.classList.remove('nb-done'), 900); }
    else if (t.dataset.nbAct === 'more') { t.parentElement.querySelectorAll('tr.nb-more').forEach((r) => { r.hidden = false; }); t.remove(); }
    else if (t.dataset.nbTab) {
      const out = t.closest('.nb-out');
      out.querySelectorAll('[data-nb-tab]').forEach((b) => b.classList.toggle('on', b === t));
      out.querySelectorAll('[data-nb-pane]').forEach((p) => { p.hidden = p.dataset.nbPane !== t.dataset.nbTab; });
    } else if (t.dataset.nbSort != null) {
      const tableEl = t.closest('table'), i = +t.dataset.nbSort, dir = t.dataset.dir === 'asc' ? -1 : 1;
      tableEl.querySelectorAll('th').forEach((h) => { delete h.dataset.dir; });
      t.dataset.dir = dir > 0 ? 'asc' : 'desc';
      const tb = tableEl.tBodies[0], rows = [...tb.rows], numeric = t.classList.contains('nb-num');
      const key = (r) => { const v = r.cells[i]?.dataset.v ?? ''; return numeric ? (v === '' ? -Infinity : +v) : v.toLowerCase(); };
      rows.sort((a, b) => (key(a) > key(b) ? 1 : key(a) < key(b) ? -1 : 0) * dir).forEach((r) => tb.append(r));
    }
  });
  doc.addEventListener('mouseover', (e) => {
    const p = e.target.closest?.('.nb-chart [data-tip]');
    const box = e.target.closest?.('.nb-chart');
    if (!box) return;
    const tip = box.querySelector('.nb-tip');
    if (!p) { tip.classList.remove('on'); return; }
    const a = p.getBoundingClientRect(), b = box.getBoundingClientRect();
    tip.textContent = p.dataset.tip; tip.style.left = `${a.left - b.left + a.width / 2}px`; tip.style.top = `${a.top - b.top}px`; tip.classList.add('on');
  });
  doc.addEventListener('mouseout', (e) => { const box = e.target.closest?.('.nb-chart'); if (box && !box.contains(e.relatedTarget)) box.querySelector('.nb-tip')?.classList.remove('on'); });
}
