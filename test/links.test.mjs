import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown } from '../public/workspace.mjs';
import { openLink, validTarget, linkTargets } from '../app/link-open.mjs';

const hrefs = (html) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);

test('a bold or italic bare link: the marks stay out of the address, and the text is bold', () => {
  const html = renderMarkdown('Hub at **https://synapse-mesh-hub.vercel.app** and _https://example.com/a_.');
  assert.deepEqual(hrefs(html), ['https://synapse-mesh-hub.vercel.app', 'https://example.com/a']);
  assert.match(html, /<strong><a href="https:\/\/synapse-mesh-hub\.vercel\.app"/);
  assert.doesNotMatch(html, /\*\*/);
});

test('brackets: a sentence one is cut, one that belongs to the address stays', () => {
  assert.deepEqual(hrefs(renderMarkdown('(see https://example.com/x).')), ['https://example.com/x']);
  assert.deepEqual(hrefs(renderMarkdown('https://en.wikipedia.org/wiki/Foo_(bar) is it')), ['https://en.wikipedia.org/wiki/Foo_(bar)']);
});

test('links open where the setting says', () => {
  const seen = [];
  const via = { openSynapse: (u) => seen.push(['synapse', u]), openDefault: (u) => seen.push(['default', u]), run: (cmd, args) => { seen.push([cmd, ...args]); return { on() {}, unref() {} }; } };
  openLink('https://a.test/', 'synapse', via);
  openLink('https://b.test/', 'default', via);
  openLink('https://c.test/', 'nonsense', via);
  openLink('javascript:alert(1)', 'synapse', via);
  assert.deepEqual(seen, [['synapse', 'https://a.test/'], ['default', 'https://b.test/'], ['default', 'https://c.test/']]);
  assert.ok(validTarget('app:Google Chrome|Profile 1') && validTarget('app:Safari') && !validTarget('app:x;rm -rf'));
  const t = linkTargets();
  assert.deepEqual(t.slice(0, 2).map((x) => x.id), ['synapse', 'default']);
  if (process.platform === 'darwin') {
    const app = t.find((x) => x.id.startsWith('app:'));
    if (app) { seen.length = 0; openLink('https://d.test/', app.id, via); assert.equal(seen[0][0], 'open'); assert.equal(seen[0].at(-1), 'https://d.test/'); }
  }
});
