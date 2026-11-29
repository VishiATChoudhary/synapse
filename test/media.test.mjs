import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMedia, target } from '../app/media.mjs';
import { renderMarkdown } from '../public/workspace.mjs';

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const json = (v) => new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' } });

function setup(keys, fake) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-'));
  const project = path.join(dataDir, 'proj'); fs.mkdirSync(project);
  const calls = [];
  const m = createMedia({ dataDir, keyFor: (p) => keys[p] || '', cwdOf: () => project, fetch: async (url, opts = {}) => { calls.push({ url: String(url), opts }); return fake(String(url), opts); } });
  return { m, dataDir, project, calls };
}

test('image: OpenAI first, saved under the media folder, with a show line', async () => {
  const { m, dataDir, calls } = setup({ openai: 'sk-test', google: 'AIza' }, () => json({ data: [{ b64_json: PNG.toString('base64') }] }));
  const v = await m.act('a1', 'image', { prompt: 'A red fox', aspect: 'landscape' });
  assert.equal(v.status, 'done'); assert.equal(v.provider, 'openai');
  assert.ok(v.path.startsWith(path.join(dataDir, 'media')) && v.path.endsWith('.png'));
  assert.deepEqual(fs.readFileSync(v.path), PNG);
  assert.equal(v.show, `![A red fox](${v.path})`);
  assert.equal(JSON.parse(calls[0].opts.body).size, '1536x1024');
  assert.equal(calls[0].opts.headers.authorization, 'Bearer sk-test');
});

test('image: Gemini when that is the only key, saved into the project at path', async () => {
  const { m, project, calls } = setup({ google: 'AIza' }, () => json({ candidates: [{ content: { parts: [{ text: 'here' }, { inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } }] } }] }));
  const v = await m.act('a1', 'image', { prompt: 'logo', path: 'assets/logo' });
  assert.equal(v.provider, 'google'); assert.equal(v.path, path.join(project, 'assets', 'logo.png'));
  assert.ok(fs.existsSync(v.path)); assert.match(calls[0].url, /gemini-2\.5-flash-image:generateContent$/);
  await assert.rejects(m.act('a1', 'image', { prompt: 'x', path: '../outside.png' }), /inside your project/);
});

test('no key: says where to add one', async () => {
  const { m } = setup({}, () => json({}));
  await assert.rejects(m.act('a1', 'image', { prompt: 'x' }), /Settings > API keys/);
  await assert.rejects(m.act('a1', 'video', { prompt: 'x', provider: 'openai' }), /No OpenAI API key/);
});

test('video: Veo polls the operation and downloads the mp4', async () => {
  let polls = 0;
  const { m } = setup({ google: 'AIza' }, (url) => {
    if (url.endsWith(':predictLongRunning')) return json({ name: 'operations/op1' });
    if (url.endsWith('/operations/op1')) return json(++polls < 1 ? { name: 'operations/op1' } : { name: 'operations/op1', done: true, response: { generateVideoResponse: { generatedSamples: [{ video: { uri: 'https://files.example/v.mp4' } }] } } });
    return new Response(Buffer.from('mp4data'));
  });
  const v = await m.act('a1', 'video', { prompt: 'waves' });
  assert.equal(v.status, 'done'); assert.ok(v.path.endsWith('.mp4')); assert.equal(fs.readFileSync(v.path, 'utf8'), 'mp4data');
});

test('a job belongs to the agent that started it; refusals name the key', async () => {
  const { m } = setup({ openai: 'sk' }, () => new Response('{"error":{"message":"bad key"}}', { status: 401 }));
  await assert.rejects(m.act('a1', 'image', { prompt: 'x' }), /refused the API key.*bad key/);
  await assert.rejects(m.act('a2', 'image', { job: 'mnope' }), /No such job/);
});

test('target keeps the extension the model made', () => {
  assert.equal(target({ dataDir: '/d', cwd: '/p', want: 'a/b.jpg', prompt: '', ext: 'png' }), '/p/a/b.png');
  assert.equal(target({ dataDir: '/d', cwd: '/p', want: 'b.jpeg', prompt: '', ext: 'jpg' }), '/p/b.jpeg');
});

test('chat: a video link plays in place, a picture stays a picture', () => {
  const html = renderMarkdown('![clip](/Users/me/.synapse/media/x.mp4)\n\n![pic](/tmp/a.png)\n\n![web](https://x.test/v.webm)');
  assert.match(html, /<video class="md-image md-video" controls[^>]*data-local-src="\/Users\/me\/.synapse\/media\/x.mp4"/);
  assert.match(html, /<img class="md-image" alt="pic"[^>]*data-local-src="\/tmp\/a.png"/);
  assert.match(html, /<video[^>]*src="https:\/\/x.test\/v.webm"/);
});
