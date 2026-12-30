import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { it } from 'node:test';

const clientFetch = globalThis.fetch;
const endpoint = 'https://api.cheaperinference.com/v1/messages';
const alias = 'cheaper-inference';

// Each import starts a fresh proxy on an ephemeral port. Keep the proxy's
// outgoing fetch mocked, including the existing DeepSeek startup check.
async function start(t, key, model) {
  const calls = [];
  Object.assign(process.env, {
    PROXY_PORT: '0',
    DEEPSEEK_API_KEY: 'fixture-ds',
    DEEPSEEK_UPSTREAM_URL: 'https://deepseek.invalid/v1/messages',
    ANTHROPIC_API_KEY: '',
    PROXY_HAIKU_MODEL: 'deepseek-v4-flash',
    ANTHROPIC_BASE_URL_OVERRIDE: 'https://anthropic.invalid',
    CHEAPER_INFERENCE_API_KEY: key,
    CC_PROXY_CHEAPER_INFERENCE_MODEL: model,
  });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === process.env.DEEPSEEK_UPSTREAM_URL) {
      return Response.json({ model: JSON.parse(init.body).model });
    }
    if (url === 'https://anthropic.invalid/v1/models') return Response.json({ data: [] });
    const body = JSON.parse(init.body);
    calls.push({ url, headers: new Headers(init.headers), body, redirect: init.redirect });
    if (body.stream) return new Response('data: done\n\n', { headers: { 'content-type': 'text/event-stream' } });
    return Response.json({ ok: true });
  });
  const { server } = await import(`./server.js?case=${encodeURIComponent(t.name)}`);
  t.after(() => server.close());
  if (!server.listening) await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  return {
    calls,
    async models(headers = {}) {
      const res = await clientFetch(base + '/models', { headers });
      return (await res.json()).data.map(m => m.id);
    },
    post: (path, headers = {}, fields = {}) => clientFetch(base + path, {
      method: 'POST',
      headers: { 'x-api-key': 'client-key', authorization: 'Bearer client-token', ...headers },
      body: JSON.stringify({ model: alias, messages: [{ role: 'user', content: 'hello' }], ...fields }),
    }),
  };
}

it('routes the configured alias without rewriting the destination model or forwarding client credentials', async (t) => {
  const { calls, models, post } = await start(t, 'fixture-ci', 'claude-haiku-4.5');
  assert.ok((await models()).includes(alias));
  assert.equal((await post('/messages?beta=true', { cookie: 'private' })).status, 200);
  assert.equal(calls.length, 1);
  const { url, headers, body, redirect } = calls[0];
  assert.equal(url, endpoint);
  assert.equal(headers.get('x-api-key'), 'fixture-ci');
  assert.equal(headers.get('anthropic-version'), '2023-06-01');
  assert.equal(headers.has('authorization'), false);
  assert.equal(headers.has('cookie'), false);
  assert.equal(redirect, 'error');
  assert.equal(body.model, 'claude-haiku-4.5');
  assert.equal(body.max_tokens, 4096);
});

it('preserves streaming and explicit limits while unaliased Haiku keeps its DeepSeek mapping', async (t) => {
  const { calls, post } = await start(t, 'fixture-ci', 'claude-haiku-4.5');
  const res = await post('/messages', {}, { stream: true, max_tokens: 128 });
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  assert.equal(await res.text(), 'data: done\n\n');
  assert.equal(calls[0].body.max_tokens, 128);
  const regular = await post('/messages', {}, { model: 'claude-haiku-4-5' });
  assert.equal((await regular.json()).model, 'deepseek-v4-flash');
  assert.equal(calls.length, 1);
});

it('uses the same provider for token counts and keeps DeepSeek-only clients isolated', async (t) => {
  const { calls, models, post } = await start(t, 'fixture-ci', 'claude-haiku-4.5');
  const marker = { authorization: 'Bearer cc-proxy-deepseek-only' };
  assert.ok(!(await models(marker)).includes(alias));
  assert.equal((await post('/messages/count_tokens?beta=true')).status, 200);
  assert.equal(calls[0].url, endpoint + '/count_tokens');
  assert.equal(calls[0].body.model, 'claude-haiku-4.5');
  assert.equal(calls[0].body.max_tokens, undefined);
  assert.equal((await post('/messages', marker)).status, 400);
  assert.equal(calls.length, 1);
});

for (const [missing, key, model] of [['model', 'fixture-ci', ''], ['key', '', 'claude-haiku-4.5']]) {
  it(`leaves the alias disabled without a dedicated ${missing}`, async (t) => {
    const { calls, models, post } = await start(t, key, model);
    assert.ok(!(await models()).includes(alias));
    assert.equal((await post('/messages')).status, 400);
    assert.equal(calls.length, 0);
  });
}
