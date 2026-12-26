// Units for `purpose: 'title'` handling in POST /api/chat: tiny max_tokens and
// never persisted, while normal chat stays at 4096 and persists.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { handleChat, TITLE_MAX_TOKENS } from './chat.js';

const ENV = { GATEWAY_URL: 'https://llm-gateway.test', GATEWAY_TOKEN: 'fake-title-test-token' };

afterEach(() => vi.unstubAllGlobals());

function chatRequest(body) {
  return new Request('http://x/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'hi', model: 'fast', ...body }),
  });
}

function jsonResponse(body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function sseResponse(text) {
  const enc = new TextEncoder();
  return new Response(new ReadableStream({
    start(c) { c.enqueue(enc.encode(text)); c.close(); },
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

describe('POST /api/chat — purpose: title', () => {
  it('non-stream title request uses tiny max_tokens and skips persistence', async () => {
    let seenBody = null;
    vi.stubGlobal('fetch', async (url, opts) => {
      seenBody = JSON.parse(opts.body);
      return jsonResponse({ choices: [{ message: { role: 'assistant', content: 'Fix Login Bug' } }] });
    });
    const waited = [];
    const ctx = { waitUntil(p) { waited.push(p); } };
    const persist = vi.fn(async () => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const res = await handleChat(
        chatRequest({
          message: 'User: fix login\n\nAssistant: try this',
          stream: false,
          purpose: 'title',
          conversationId: 'conv-1',
          systemPrompt: 'Write a short title.',
        }),
        ENV, ctx, persist
      );
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.choices[0].message.content).toBe('Fix Login Bug');
      expect(seenBody.max_tokens).toBe(TITLE_MAX_TOKENS);
      expect(TITLE_MAX_TOKENS).toBeLessThan(4096);
      expect(seenBody.stream).toBe(false);
      expect(seenBody.messages).toEqual([
        { role: 'system', content: 'Write a short title.' },
        { role: 'user', content: 'User: fix login\n\nAssistant: try this' },
      ]);
      await Promise.all(waited);
      expect(persist).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('streaming title request also skips persistence', async () => {
    let seenBody = null;
    vi.stubGlobal('fetch', async (url, opts) => {
      seenBody = JSON.parse(opts.body);
      return sseResponse('data: {"choices":[{"delta":{"content":"Short Title"}}]}\n\ndata: [DONE]\n\n');
    });
    const waited = [];
    const ctx = { waitUntil(p) { waited.push(p); } };
    const persist = vi.fn(async () => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const res = await handleChat(
        chatRequest({ purpose: 'title', conversationId: 'conv-1' }),
        ENV, ctx, persist
      );
      expect(res.status).toBe(200);
      expect(seenBody.max_tokens).toBe(TITLE_MAX_TOKENS);
      await res.text();
      await Promise.all(waited);
      expect(persist).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('normal chat and unknown purpose values keep 4096 tokens and persist', async () => {
    for (const extra of [{}, { purpose: 'chat' }, { purpose: 1 }]) {
      let seenBody = null;
      vi.stubGlobal('fetch', async (url, opts) => {
        seenBody = JSON.parse(opts.body);
        return sseResponse('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
      });
      const waited = [];
      const ctx = { waitUntil(p) { waited.push(p); } };
      const persist = vi.fn(async () => {});
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const res = await handleChat(
          chatRequest({ ...extra, conversationId: 'conv-2' }),
          ENV, ctx, persist
        );
        expect(res.status).toBe(200);
        expect(seenBody.max_tokens).toBe(4096);
        await res.text();
        await Promise.all(waited);
        expect(persist).toHaveBeenCalledTimes(1);
      } finally {
        log.mockRestore();
      }
    }
  });
});
