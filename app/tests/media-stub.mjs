// tests/gui-media.cjs: a stand-in for OpenAI's image API (a fetch, loaded through SYNAPSE_MEDIA_FETCH)
export default async function fetch(url, opts = {}) {
  if (String(url) !== 'https://api.openai.com/v1/images/generations') return new Response('{}', { status: 404 });
  const body = JSON.parse(opts.body);
  if (opts.headers.authorization !== 'Bearer sk-media-test-1234') return new Response('{"error":{"message":"wrong key"}}', { status: 401 });
  return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from(`PNG:${body.prompt}:${body.size}`).toString('base64') }] }));
}
