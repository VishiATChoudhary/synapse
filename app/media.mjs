// Images and video for the agents (synapse_image and synapse_video in mcp.mjs). The coding agents cannot draw, so
// they ask the app: it calls the image or video model with the user's own API key (Settings > API keys: OpenAI or
// Google Gemini), saves the file and says where. The agent shows it in the chat with ![](path).
//
// Like the agent browser, the app answers on a local endpoint named in ~/.synapse/media.json (port and token).
// Video takes minutes, longer than an agent waits for one tool call: a job runs on in the app, the tool returns
// after WAIT_MS with a job id, and the agent asks again with that id.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const MODELS = {
  image: { openai: 'gpt-image-1', google: 'gemini-2.5-flash-image' },
  video: { google: 'veo-3.0-generate-001', openai: 'sora-2' },
};
const WAIT_MS = 45_000;
const JOB_MAX_MS = 15 * 60_000;
const GOOGLE = 'https://generativelanguage.googleapis.com/v1beta';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ok(r, who) {
  if (r.ok) return r;
  const t = await r.text().catch(() => '');
  let msg = t; try { const j = JSON.parse(t); msg = j.error?.message || j.message || t; } catch {}
  if (r.status === 401 || r.status === 403) throw new Error(`${who} refused the API key (${r.status}): ${String(msg).slice(0, 300)}. Check it in Synapse > Settings > API keys.`);
  throw new Error(`${who} answered ${r.status}: ${String(msg).slice(0, 400)}`);
}

// ---------------------------------------------------------------- the providers: each returns { bytes, ext }

const ASPECT = { square: ['1024x1024', '1:1', '720x720'], landscape: ['1536x1024', '16:9', '1280x720'], portrait: ['1024x1536', '9:16', '720x1280'] };

async function openaiImage(key, { prompt, aspect }, get) {
  const r = await ok(await get('https://api.openai.com/v1/images/generations', { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODELS.image.openai, prompt, size: ASPECT[aspect][0], n: 1 }) }), 'OpenAI');
  const d = (await r.json()).data?.[0];
  if (d?.b64_json) return { bytes: Buffer.from(d.b64_json, 'base64'), ext: 'png' };
  if (d?.url) return { bytes: Buffer.from(await (await ok(await get(d.url), 'OpenAI')).arrayBuffer()), ext: 'png' };
  throw new Error('OpenAI sent no image back.');
}

async function googleImage(key, { prompt, aspect }, get) {
  const r = await ok(await get(`${GOOGLE}/models/${MODELS.image.google}:generateContent`, { method: 'POST', headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: ASPECT[aspect][1] } } }) }), 'Gemini');
  const j = await r.json();
  const part = (j.candidates?.[0]?.content?.parts || []).find((p) => p.inlineData?.data);
  if (!part) throw new Error(`Gemini sent no image back${j.candidates?.[0]?.finishReason ? ` (${j.candidates[0].finishReason})` : ''}. Try another prompt.`);
  return { bytes: Buffer.from(part.inlineData.data, 'base64'), ext: /jpe?g/.test(part.inlineData.mimeType || '') ? 'jpg' : 'png' };
}

async function googleVideo(key, { prompt, aspect, seconds }, get, alive) {
  const r = await ok(await get(`${GOOGLE}/models/${MODELS.video.google}:predictLongRunning`, { method: 'POST', headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
    body: JSON.stringify({ instances: [{ prompt }], parameters: { aspectRatio: aspect === 'portrait' ? '9:16' : '16:9', ...(seconds ? { durationSeconds: Math.min(8, Math.max(4, seconds)) } : {}) } }) }), 'Gemini');
  let op = await r.json();
  while (!op.done) {
    alive(); await sleep(8000);
    op = await (await ok(await get(`${GOOGLE}/${op.name}`, { headers: { 'x-goog-api-key': key } }), 'Gemini')).json();
  }
  if (op.error) throw new Error(`Veo failed: ${op.error.message || JSON.stringify(op.error).slice(0, 300)}`);
  const uri = op.response?.generateVideoResponse?.generatedSamples?.[0]?.video?.uri;
  if (!uri) throw new Error('Veo sent no video back (it may have been filtered). Try another prompt.');
  return { bytes: Buffer.from(await (await ok(await get(uri, { headers: { 'x-goog-api-key': key } }), 'Gemini')).arrayBuffer()), ext: 'mp4' };
}

async function openaiVideo(key, { prompt, aspect, seconds }, get, alive) {
  const form = new FormData();
  form.set('model', MODELS.video.openai); form.set('prompt', prompt); form.set('size', ASPECT[aspect][2]);
  const want = seconds || 8;
  form.set('seconds', String([4, 8, 12].reduce((a, b) => (Math.abs(b - want) < Math.abs(a - want) ? b : a))));
  const auth = { authorization: `Bearer ${key}` };
  let v = await (await ok(await get('https://api.openai.com/v1/videos', { method: 'POST', headers: auth, body: form }), 'OpenAI')).json();
  while (v.status !== 'completed') {
    if (v.status === 'failed') throw new Error(`Sora failed: ${v.error?.message || 'no reason given'}`);
    alive(); await sleep(8000);
    v = await (await ok(await get(`https://api.openai.com/v1/videos/${v.id}`, { headers: auth }), 'OpenAI')).json();
  }
  return { bytes: Buffer.from(await (await ok(await get(`https://api.openai.com/v1/videos/${v.id}/content`, { headers: auth }), 'OpenAI')).arrayBuffer()), ext: 'mp4' };
}

const MAKERS = { image: { openai: openaiImage, google: googleImage }, video: { google: googleVideo, openai: openaiVideo } };

// ---------------------------------------------------------------- where the file goes

const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'media';
// path: where the agent wants it, relative to its folder (it must stay inside), else ~/.synapse/media
export function target({ dataDir, cwd, want, prompt, ext }) {
  if (want) {
    const base = cwd && path.isAbsolute(cwd) ? cwd : null;
    if (!base) throw new Error('Synapse does not know this agent\'s folder; leave path out.');
    let f = path.resolve(base, String(want));
    if (f !== base && !f.startsWith(base + path.sep)) throw new Error('path must be inside your project folder.');
    if (!path.extname(f)) f = `${f}.${ext}`;
    else if (path.extname(f).slice(1).toLowerCase() !== ext && !(ext === 'jpg' && /\.jpeg$/i.test(f))) f = `${f.slice(0, -path.extname(f).length)}.${ext}`;
    return f;
  }
  const d = new Date(), day = d.toISOString().slice(0, 10);
  return path.join(dataDir, 'media', day, `${d.toTimeString().slice(0, 8).replace(/:/g, '')}-${slug(prompt)}-${crypto.randomBytes(2).toString('hex')}.${ext}`);
}

// ---------------------------------------------------------------- the endpoint

// keyFor(provider) -> the key or '' ; providers tried in MODELS order unless the agent named one
export function createMedia({ dataDir, keyFor, fetch: get = globalThis.fetch, cwdOf = () => null, onMade = () => {} }) {
  const FILE = path.join(dataDir, 'media.json');
  const token = crypto.randomBytes(24).toString('hex');
  const jobs = new Map(); // id -> { promise, done, value, error, started, kind, agent }
  let server = null;

  function pick(kind, provider) {
    const order = Object.keys(MODELS[kind]);
    if (provider) {
      if (!order.includes(provider)) throw new Error(`provider must be one of: ${order.join(', ')}.`);
      const key = keyFor(provider);
      if (!key) throw new Error(`No ${provider === 'google' ? 'Google Gemini' : 'OpenAI'} API key in Synapse. The user adds one in Settings > API keys.`);
      return [provider, key];
    }
    for (const p of order) { const key = keyFor(p); if (key) return [p, key]; }
    throw new Error(`To make ${kind === 'image' ? 'images' : 'videos'}, Synapse needs an OpenAI or Google Gemini API key. Ask the user to add one in Synapse > Settings > API keys (or tell them they can ask the Brain to set it up).`);
  }

  function run(kind, agent, args) {
    const prompt = String(args.prompt || '').trim().slice(0, 4000);
    if (!prompt) throw new Error('Give a prompt: what the picture or video should show.');
    const aspect = Object.hasOwn(ASPECT, args.aspect) ? args.aspect : kind === 'video' ? 'landscape' : 'square';
    const [provider, key] = pick(kind, args.provider ? String(args.provider) : '');
    const cwd = cwdOf(agent) || null;
    const id = `m${crypto.randomBytes(5).toString('hex')}`;
    const job = { kind, agent, started: Date.now(), done: false };
    const alive = () => { if (Date.now() - job.started > JOB_MAX_MS) throw new Error('This took too long; try again.'); };
    job.promise = (async () => {
      const { bytes, ext } = await MAKERS[kind][provider](key, { prompt, aspect, seconds: Number(args.seconds) || 0 }, get, alive);
      const file = target({ dataDir, cwd, want: args.path, prompt, ext });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, bytes);
      const value = { path: file, provider, model: MODELS[kind][provider], show: `![${prompt.slice(0, 60).replace(/[[\]]/g, '')}](${file})`,
        note: 'Put the "show" line in your reply so the user sees it in the chat.' };
      onMade({ agent, kind, path: file });
      return value;
    })().then((v) => { job.value = v; }, (e) => { job.error = e.message; }).finally(() => { job.done = true; setTimeout(() => jobs.delete(id), 60 * 60_000).unref?.(); });
    jobs.set(id, job);
    return id;
  }

  async function wait(id, agent) {
    const job = jobs.get(id);
    if (!job || job.agent !== agent) throw new Error('No such job (they are kept for an hour).');
    if (!job.done) { let t; await Promise.race([job.promise, new Promise((r) => { t = setTimeout(r, WAIT_MS); })]); clearTimeout(t); }
    if (!job.done) return { status: 'working', job: id, note: `Still making the ${job.kind}. Call the same tool again with job "${id}" to wait for it (a video takes one to five minutes).` };
    if (job.error) throw new Error(job.error);
    return { status: 'done', ...job.value };
  }

  async function act(agent, action, args) {
    if (action !== 'image' && action !== 'video') throw new Error('Unknown media action.');
    if (args.job) return wait(String(args.job), agent);
    return wait(run(action, agent, args), agent);
  }

  function start() {
    server = http.createServer(async (req, res) => {
      const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.method !== 'POST' || req.url !== '/act' || req.headers.authorization !== `Bearer ${token}`) return send(403, { error: 'Not allowed.' });
      let raw = ''; for await (const c of req) { raw += c; if (raw.length > 1e5) return send(413, { error: 'Too big.' }); }
      try {
        const { agent, action, args } = JSON.parse(raw || '{}');
        send(200, { value: await act(String(agent || ''), String(action || ''), args && typeof args === 'object' ? args : {}) });
      } catch (e) { send(200, { error: e.message }); }
    });
    server.listen(0, '127.0.0.1', () => {
      fs.writeFileSync(FILE, JSON.stringify({ port: server.address().port, token, pid: process.pid }), { mode: 0o600 });
      try { fs.chmodSync(FILE, 0o600); } catch {}
    });
  }
  function stop() {
    try { server?.close(); } catch {}
    try { const f = JSON.parse(fs.readFileSync(FILE, 'utf8')); if (f.pid === process.pid) fs.unlinkSync(FILE); } catch {}
  }
  return { start, stop, act };
}
