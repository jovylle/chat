// Units for the chat proxy against a fake llm-gateway (mocked fetch).
// Run with `npm test` (vitest). Token values are fake test strings only.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { handleModels, handleChat, MODELS, DEFAULT_MODEL } from './chat.js';

const FAKE_TOKEN = 'fake-gateway-token-for-tests';
const FAKE_URL = 'https://llm-gateway.test';
const ENV = { GATEWAY_URL: FAKE_URL, GATEWAY_TOKEN: FAKE_TOKEN };

afterEach(() => vi.unstubAllGlobals());

function sseResponse(events, headers = {}) {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(enc.encode(events));
      c.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream', ...headers },
  });
}

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function chatRequest(body) {
  return new Request('http://x/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function assertNoToken(text, res) {
  expect(text).not.toContain(FAKE_TOKEN);
  if (res) {
    for (const [k, v] of res.headers) expect(`${k}:${v}`).not.toContain(FAKE_TOKEN);
  }
}

describe('GET /api/models', () => {
  it('returns only the fast and smart aliases with fast as default', async () => {
    const res = handleModels(ENV);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.defaultModel).toBe('fast');
    expect(DEFAULT_MODEL).toBe('fast');
    expect(data.models).toEqual([
      { slug: 'fast', label: 'Fast', vision: false },
      { slug: 'smart', label: 'Smart', vision: true },
    ]);
    expect(data.models.map((m) => m.slug)).toEqual(Object.keys(MODELS));
    expect(data.providers).toBeUndefined();
  });
});

describe('POST /api/chat — success', () => {
  it('non-stream: returns gateway JSON, forwards provider header, sends alias + auth', async () => {
    let seenUrl = '';
    let seenOpts = null;
    vi.stubGlobal('fetch', async (url, opts) => {
      seenUrl = String(url);
      seenOpts = opts;
      return jsonResponse(
        { id: 'cmpl-1', choices: [{ message: { role: 'assistant', content: 'Hello JSON' } }] },
        { headers: { 'x-gateway-provider': 'groq', 'x-gateway-model': 'm', 'x-gateway-step': '1' } }
      );
    });

    const history = [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'reply' }];
    const res = await handleChat(
      chatRequest({ message: ' hi ', model: 'smart', stream: false, history, systemPrompt: 'Be brief' }),
      ENV,
      null,
      null
    );

    expect(res.status).toBe(200);
    expect(seenUrl).toBe(FAKE_URL + '/v1/chat/completions');
    expect(seenOpts.method).toBe('POST');
    expect(seenOpts.headers.Authorization).toBe('Bearer ' + FAKE_TOKEN);
    expect(JSON.parse(seenOpts.body)).toEqual({
      model: 'smart',
      messages: [
        { role: 'system', content: 'Be brief' },
        ...history,
        { role: 'user', content: 'hi' },
      ],
      stream: false,
      max_tokens: 4096,
    });
    expect(res.headers.get('X-Gateway-Provider')).toBe('groq');
    expect(res.headers.get('X-Gateway-Model')).toBeNull();
    const text = await res.text();
    expect(JSON.parse(text).choices[0].message.content).toBe('Hello JSON');
    assertNoToken(text, res);
  });

  it('stream (default): requests stream and passes SSE + provider header through', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"Hel"}}]}',
      '',
      'data: {"choices":[{"delta":{"content":"lo"}}]}',
      '',
      'data: [DONE]',
      '',
      '',
    ].join('\n');
    let seenBody = null;
    let seenUrl = '';
    vi.stubGlobal('fetch', async (url, opts) => {
      seenUrl = String(url);
      seenBody = JSON.parse(opts.body);
      return sseResponse(sse, {
        'x-gateway-provider': 'cloudflare-workers-ai',
        'x-gateway-model': 'm',
        'x-gateway-step': '2',
      });
    });

    const res = await handleChat(
      chatRequest({ message: 'hi', history: [{ role: 'user', content: 'prev' }] }),
      { GATEWAY_URL: FAKE_URL + '/', GATEWAY_TOKEN: FAKE_TOKEN },
      null,
      null
    );

    expect(res.status).toBe(200);
    expect(seenUrl).toBe(FAKE_URL + '/v1/chat/completions'); // trailing slash tolerated
    expect(seenBody).toEqual({
      model: 'fast',
      messages: [
        { role: 'system', content: 'You are a helpful chat assistant.' },
        { role: 'user', content: 'prev' },
        { role: 'user', content: 'hi' },
      ],
      stream: true,
      max_tokens: 4096,
    });
    expect(res.headers.get('X-Gateway-Provider')).toBe('cloudflare-workers-ai');
    const text = await res.text();
    expect(text).toContain('"content":"Hel"');
    expect(text).toContain('"content":"lo"');
    expect(text).toContain('data: [DONE]');
    assertNoToken(text, res);
  });

  it('converts a JSON success to SSE when streaming was requested', async () => {
    vi.stubGlobal('fetch', async () => jsonResponse({
      choices: [{ message: { role: 'assistant', content: 'fallback json' } }],
    }, { headers: { 'x-gateway-provider': 'openrouter' } }));

    const res = await handleChat(chatRequest({ message: 'hi' }), ENV, null, null);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/event-stream');
    expect(res.headers.get('X-Gateway-Provider')).toBe('openrouter');
    const text = await res.text();
    expect(text).toContain('"content":"fallback json"');
    expect(text).toContain('data: [DONE]');
    assertNoToken(text, res);
  });

  it('logs usage and calls persist via waitUntil without leaking the token', async () => {
    vi.stubGlobal('fetch', async () => sseResponse(
      'data: {"choices":[{"delta":{"content":"abcdef"}}]}\n\ndata: [DONE]\n\n',
      { 'x-gateway-provider': 'gemini' }
    ));
    const waited = [];
    const ctx = { waitUntil(p) { waited.push(p); } };
    const persist = vi.fn(async () => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const res = await handleChat(
        chatRequest({ message: 'hi', conversationId: 'convo-1' }),
        ENV, ctx, persist
      );
      await res.text();
      expect(waited).toHaveLength(1);
      await waited[0];
      expect(persist).toHaveBeenCalledWith(expect.objectContaining({
        userMessage: 'hi',
        model: 'fast',
        assistantText: 'abcdef',
        conversationId: 'convo-1',
      }));
      const logged = log.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(logged).toContain('Chat usage:');
      expect(logged).toContain('"model":"fast"');
      expect(logged).toContain('"provider":"gemini"');
      expect(logged).toContain('"outChars":6');
      expect(logged).not.toContain(FAKE_TOKEN);
    } finally {
      log.mockRestore();
    }
  });
});

describe('POST /api/chat — gateway errors', () => {
  async function runError(status, headers = {}) {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', async () => jsonResponse(
      { error: { message: 'internal raw detail', type: 'internal_type' } },
      { status, headers: { 'x-gateway-provider': 'groq', ...headers } }
    ));
    try {
      const res = await handleChat(chatRequest({ message: 'hi' }), ENV, null, null);
      const text = await res.text();
      assertNoToken(text, res);
      expect(text).not.toContain('internal raw detail');
      const logged = err.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(logged).not.toContain(FAKE_TOKEN);
      return { res, body: JSON.parse(text) };
    } finally {
      err.mockRestore();
    }
  }

  it('maps 401 to a friendly configuration message', async () => {
    const { res, body } = await runError(401);
    expect(res.status).toBe(401);
    expect(body.error).toMatch(/not configured correctly/i);
  });

  it('maps 403 to disabled', async () => {
    const { res, body } = await runError(403);
    expect(res.status).toBe(403);
    expect(body.error).toMatch(/disabled/i);
  });

  it('maps 413 to input too long', async () => {
    const { res, body } = await runError(413);
    expect(res.status).toBe(413);
    expect(body.error).toMatch(/too long/i);
  });

  it('maps 429 and forwards Retry-After', async () => {
    const { res, body } = await runError(429, { 'retry-after': '30' });
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('30');
    expect(body.error).toMatch(/rate limit/i);
    expect(body.error).toContain('30 seconds');
  });

  it('maps 503 and forwards Retry-After', async () => {
    const { res, body } = await runError(503, { 'retry-after': '12' });
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('12');
    expect(body.error).toMatch(/busy/i);
    expect(body.error).toContain('12 seconds');
  });

  it('maps network failure to a friendly 502', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', async () => { throw new TypeError('network down'); });
    try {
      const res = await handleChat(chatRequest({ message: 'hi' }), ENV, null, null);
      expect(res.status).toBe(502);
      const text = await res.text();
      expect(JSON.parse(text).error).toMatch(/unreachable/i);
      assertNoToken(text, res);
      const logged = err.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(logged).not.toContain(FAKE_TOKEN);
    } finally {
      err.mockRestore();
    }
  });

  it('returns 500 without calling upstream when gateway config is missing', async () => {
    const spy = vi.fn();
    vi.stubGlobal('fetch', spy);
    const res = await handleChat(chatRequest({ message: 'hi' }), { GATEWAY_URL: FAKE_URL }, null, null);
    expect(res.status).toBe(500);
    expect(spy).not.toHaveBeenCalled();
    const text = await res.text();
    expect(JSON.parse(text).error).toMatch(/not configured/i);
    assertNoToken(text, res);
  });
});

describe('POST /api/chat — validation', () => {
  it('accepts only fast and smart aliases and never calls the gateway otherwise', async () => {
    const spy = vi.fn(async () => sseResponse('data: [DONE]\n\n'));
    vi.stubGlobal('fetch', spy);
    for (const model of ['gpt-6-luna', 'deepseek-v4.1-flash', 'openai', 'toString', 'nope']) {
      const res = await handleChat(chatRequest({ message: 'hi', model }), ENV, null, null);
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatch(/fast.*smart/i);
      expect(JSON.stringify(body)).not.toContain(FAKE_TOKEN);
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('allows smart alias explicitly', async () => {
    let seenBody = null;
    vi.stubGlobal('fetch', async (url, opts) => {
      seenBody = JSON.parse(opts.body);
      return sseResponse('data: [DONE]\n\n');
    });
    const res = await handleChat(chatRequest({ message: 'hi', model: 'smart' }), ENV, null, null);
    expect(res.status).toBe(200);
    expect(seenBody.model).toBe('smart');
    await res.text();
  });

  it('rejects oversized input before calling the gateway', async () => {
    const spy = vi.fn();
    vi.stubGlobal('fetch', spy);
    const res = await handleChat(chatRequest({ message: 'x'.repeat(50001) }), ENV, null, null);
    expect(res.status).toBe(413);
    expect(spy).not.toHaveBeenCalled();
  });

  it('rejects missing message and invalid JSON', async () => {
    vi.stubGlobal('fetch', vi.fn());
    expect((await handleChat(chatRequest({}), ENV, null, null)).status).toBe(400);
    expect((await handleChat(chatRequest({ message: 'hi', history: 'bad' }), ENV, null, null)).status).toBe(400);
    const bad = new Request('http://x/api/chat', { method: 'POST', body: '{not json' });
    expect((await handleChat(bad, ENV, null, null)).status).toBe(400);
  });
});
