// Units for the chat proxy: live model list + Responses-API adapter (Spark).
// Run with `npm test` (vitest).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { handleModels, handleChat, MODELS } from './chat.js';

afterEach(() => vi.unstubAllGlobals());

function sseResponse(events) {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(enc.encode(events));
      c.close();
    },
  });
  return new Response(stream, { status: 200 });
}

async function readText(res) {
  return await res.text();
}

describe('GET /api/models', () => {
  it('returns the live model list with Spark as default', async () => {
    const res = handleModels({});
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.defaultModel).toBe('muse-spark-1.3-contributor');
    const slugs = data.models.map((m) => m.slug);
    expect(slugs).toContain('muse-spark-1.3-contributor');
    expect(slugs).toEqual(Object.keys(MODELS)); // backend is the source of truth
    expect(data.models[0]).toMatchObject({ slug: 'muse-spark-1.3-contributor', provider: 'opencode-go', api: 'responses' });
    expect(data.models.find((m) => m.slug === 'glm-5.3-flash')).toMatchObject({ provider: 'opencode-go', api: 'chat' });
    expect(data.providers['opencode-go']).toBe(false); // no key in {}
  });

  it('marks providers with a configured key as available', async () => {
    const res = handleModels({ MY_OPENCODE_GO_API: 'x' });
    const data = await res.json();
    expect(data.providers['opencode-go']).toBe(true);
    expect(data.providers.openai).toBe(false);
  });
});

describe('POST /api/chat via Responses API (opencode-go)', () => {
  const responsesSSE = [
    'event: response.created',
    'data: {"type":"response.created"}',
    '',
    'event: response.output_text.delta',
    'data: {"type":"response.output_text.delta","delta":"Hello"}',
    '',
    'event: response.output_text.delta',
    'data: {"type":"response.output_text.delta","delta":" world"}',
    '',
    'event: response.completed',
    'data: {"type":"response.completed"}',
    '',
  ].join('\n');

  it('posts to /responses and re-emits deltas as chat-completion SSE', async () => {
    let seenUrl = '';
    let seenBody = null;
    vi.stubGlobal('fetch', async (url, opts) => {
      seenUrl = String(url);
      seenBody = JSON.parse(opts.body);
      return sseResponse(responsesSSE);
    });
    const req = new Request('http://x/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi', model: 'muse-spark-1.3-contributor' }),
    });
    const res = await handleChat(req, { MY_OPENCODE_GO_API: 'test-key' }, null, null);
    expect(res.status).toBe(200);
    expect(seenUrl).toBe('https://opencode.ai/inference/go/openai/v1/responses');
    expect(seenBody.model).toBe('muse-spark-1.3-contributor');
    expect(Array.isArray(seenBody.input)).toBe(true); // Responses shape, not messages
    expect(seenBody.input.at(-1)).toMatchObject({ role: 'user', content: 'hi' });
    const text = await readText(res);
    expect(text).toContain('"content":"Hello"');
    expect(text).toContain('"content":" world"');
    expect(text).toContain('data: [DONE]');
  });

  it('always sends x-opencode-session (Go requires it)', async () => {
    const seen = [];
    vi.stubGlobal('fetch', async (url, opts) => {
      seen.push(opts.headers);
      return sseResponse(responsesSSE);
    });
    const post = (body) => new Request('http://x/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    await handleChat(post({ message: 'hi', model: 'muse-spark-1.3-contributor' }), { MY_OPENCODE_GO_API: 'k' }, null, null);
    expect(seen[0]['x-opencode-session']).toMatch(/^[0-9a-f-]{36}$/); // generated fallback
    await handleChat(
      post({ message: 'hi', model: 'muse-spark-1.3-contributor', conversationId: 'convo-1' }),
      { MY_OPENCODE_GO_API: 'k' }, null, null);
    expect(seen[1]['x-opencode-session']).toBe('convo-1'); // stable per conversation
  });

  it('routes a chat-wire Go model to /chat/completions with messages', async () => {
    let seenUrl = '';
    let seenBody = null;
    let seenHeaders = null;
    vi.stubGlobal('fetch', async (url, opts) => {
      seenUrl = String(url);
      seenBody = JSON.parse(opts.body);
      seenHeaders = opts.headers;
      return sseResponse('data: {"choices":[{"delta":{"content":"yo"}}]}\n\ndata: [DONE]\n\n');
    });
    const req = new Request('http://x/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi', model: 'glm-5.3-flash' }),
    });
    const res = await handleChat(req, { MY_OPENCODE_GO_API: 'k' }, null, null);
    expect(res.status).toBe(200);
    expect(seenUrl).toBe('https://opencode.ai/inference/go/openai/v1/chat/completions');
    expect(Array.isArray(seenBody.messages)).toBe(true); // chat shape, not input
    expect(seenHeaders['x-opencode-session']).toBeTruthy(); // Go needs it on both wires
    expect(await readText(res)).toContain('"content":"yo"');
  });

  it('logs per-request usage via ctx.waitUntil', async () => {
    vi.stubGlobal('fetch', async () => sseResponse('data: {"choices":[{"delta":{"content":"abcdef"}}]}\n\ndata: [DONE]\n\n'));
    const waited = [];
    const ctx = { waitUntil(p) { waited.push(p); } };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const req = new Request('http://x/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'hi', model: 'gpt-4o-mini' }),
      });
      await handleChat(req, { MY_OPENAI_API: 'k' }, ctx, null);
      await waited[0];
      expect(waited).toHaveLength(1);
      const logged = log.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(logged).toContain('Chat usage:');
      expect(logged).toContain('"model":"gpt-4o-mini"');
      expect(logged).toContain('"outChars":6');
    } finally {
      log.mockRestore();
    }
  });

  it('rejects unknown models before any upstream call', async () => {
    const spy = vi.fn(async () => sseResponse(''));
    vi.stubGlobal('fetch', spy);
    const req = new Request('http://x/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi', model: 'nope-nope' }),
    });
    const res = await handleChat(req, {}, null, null);
    expect(res.status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
  });
});
