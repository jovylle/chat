// Item 2.1 — message content parts validation + vision routing in
// POST /api/chat. Run with `npm test`.
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  handleChat, validateContentParts, base64Bytes,
  MAX_IMAGE_BYTES, MAX_CONTENT_PARTS, MAX_PAYLOAD_CHARS, MODELS,
} from './chat.js';

const ENV = { GATEWAY_URL: 'https://llm-gateway.test', GATEWAY_TOKEN: 'fake-vision-token' };
const PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z3ZkAAAAASUVORK5CYII=';
const SECRET_B64 = PNG_DATA_URL.split(',')[1];

afterEach(() => vi.unstubAllGlobals());

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function sseResponse(text) {
  const enc = new TextEncoder();
  return new Response(new ReadableStream({
    start(c) { c.enqueue(enc.encode(text)); c.close(); },
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function chatRequest(body) {
  return new Request('http://x/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ stream: false, ...body }),
  });
}

const imagePart = (url = PNG_DATA_URL) => ({ type: 'image_url', image_url: { url } });

describe('validateContentParts', () => {
  it('accepts text + allowlisted image data URLs', () => {
    expect(validateContentParts([{ type: 'text', text: 'hello' }, imagePart()])).toBeNull();
    for (const mime of ['image/png', 'image/jpeg', 'image/webp', 'image/gif']) {
      expect(validateContentParts([imagePart('data:' + mime + ';base64,AAAA')])).toBeNull();
    }
  });

  it('rejects bad shapes, unknown types and too many parts', () => {
    expect(validateContentParts(null)).toBeTruthy();
    expect(validateContentParts([])).toBeTruthy();
    expect(validateContentParts([{ type: 'text' }])).toBeTruthy();
    expect(validateContentParts([{ type: 'audio', audio: 'x' }])).toBeTruthy();
    expect(validateContentParts([null])).toBeTruthy();
    expect(validateContentParts([{ type: 'image_url', image_url: 'not-object' }])).toBeTruthy();
    expect(validateContentParts([{ type: 'image_url', image_url: {} }])).toBeTruthy();
    const many = Array.from({ length: MAX_CONTENT_PARTS + 1 }, () => ({ type: 'text', text: 'x' }));
    expect(validateContentParts(many)).toMatch(/too many/i);
  });

  it('accepts only inline raster image data URLs', () => {
    expect(validateContentParts([imagePart('https://example.com/a.png')])).toBeTruthy();
    expect(validateContentParts([imagePart('data:image/svg+xml;base64,AAAA')])).toBeTruthy();
    expect(validateContentParts([imagePart('data:text/html;base64,AAAA')])).toBeTruthy();
    expect(validateContentParts([imagePart('data:image/png;base64,not base64')])).toBeTruthy();
    expect(validateContentParts([imagePart('data:image/png,rawdata')])).toBeTruthy();
  });

  it('enforces the per-image 5MB cap', () => {
    // 6,990,508 base64 chars ≈ 5MB + 1 byte decoded
    const tooBig = 'data:image/png;base64,' + 'A'.repeat(Math.ceil((MAX_IMAGE_BYTES + 1) * 4 / 3));
    expect(base64Bytes(tooBig.split(',')[1])).toBeGreaterThan(MAX_IMAGE_BYTES);
    expect(validateContentParts([imagePart(tooBig)])).toMatch(/5MB/);
  });
});

describe('POST /api/chat — image parts', () => {
  it('forwards content parts to the gateway for the vision alias (smart)', async () => {
    let seenBody = null;
    vi.stubGlobal('fetch', async (url, opts) => {
      seenBody = JSON.parse(opts.body);
      return sseResponse('data: {"choices":[{"delta":{"content":"a cat"}}]}\n\ndata: [DONE]\n\n');
    });
    const waits = [];
    const ctx = { waitUntil: (p) => waits.push(p) };
    const persist = vi.fn(async () => {});
    const logs = [];
    const log = vi.spyOn(console, 'log').mockImplementation((...a) => logs.push(a.join(' ')));
    try {
      const content = [{ type: 'text', text: 'What is this?' }, imagePart()];
      const res = await handleChat(chatRequest({
        model: 'smart', message: content, conversationId: 'c1',
      }), ENV, ctx, persist);
      expect(res.status).toBe(200);
      expect(MODELS.smart.vision).toBe(true);
      const last = seenBody.messages[seenBody.messages.length - 1];
      expect(last).toEqual({ role: 'user', content });
      await res.text();
      await Promise.all(waits);
      expect(persist).toHaveBeenCalledWith(expect.objectContaining({
        userMessage: 'What is this?', conversationId: 'c1', assistantText: 'a cat',
      }));
      const logged = logs.join('\n');
      expect(logged).toContain('Chat usage:');
      expect(logged).not.toContain(SECRET_B64);
      expect(logged).not.toContain('data:image/');
      expect(JSON.stringify(logs)).not.toContain('What is this?');
    } finally {
      log.mockRestore();
    }
  });

  it('rejects image parts on a non-vision alias without calling the gateway', async () => {
    const spy = vi.fn();
    vi.stubGlobal('fetch', spy);
    expect(MODELS.fast.vision).toBe(false);
    const res = await handleChat(chatRequest({
      model: 'fast', message: [{ type: 'text', text: 'look' }, imagePart()],
    }), ENV, null, null);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/does not support images/i);
    expect(spy).not.toHaveBeenCalled();
  });

  it('treats the default model as non-vision', async () => {
    const spy = vi.fn();
    vi.stubGlobal('fetch', spy);
    const res = await handleChat(chatRequest({ message: [imagePart()] }), ENV, null, null);
    expect(res.status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
  });

  it('rejects malformed content parts with 400', async () => {
    const spy = vi.fn();
    vi.stubGlobal('fetch', spy);
    for (const message of [
      [],
      [imagePart('https://evil.test/x.png')],
      [{ type: 'tool', x: 1 }],
      [{ type: 'text', text: 5 }],
    ]) {
      const res = await handleChat(chatRequest({ model: 'smart', message }), ENV, null, null);
      expect(res.status).toBe(400);
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('validates history content parts and rejects images there on non-vision', async () => {
    const spy = vi.fn();
    vi.stubGlobal('fetch', spy);
    const badHist = await handleChat(chatRequest({
      model: 'smart', message: 'hi', history: [{ role: 'user', content: [imagePart('data:text/plain;base64,AAAA')] }],
    }), ENV, null, null);
    expect(badHist.status).toBe(400);

    const fastHist = await handleChat(chatRequest({
      model: 'fast', message: 'hi', history: [{ role: 'user', content: [imagePart()] }],
    }), ENV, null, null);
    expect(fastHist.status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
  });

  it('enforces the total payload cap', async () => {
    const spy = vi.fn();
    vi.stubGlobal('fetch', spy);
    // Three inline images each just under the per-image cap: total > 16MB chars.
    const big = 'data:image/png;base64,' + 'A'.repeat(6_000_000);
    expect(6_000_000 * 3).toBeGreaterThan(MAX_PAYLOAD_CHARS);
    const res = await handleChat(chatRequest({
      model: 'smart',
      message: [{ type: 'text', text: 'x' }, imagePart(big), imagePart(big), imagePart(big)],
    }), ENV, null, null);
    expect(res.status).toBe(413);
    expect(spy).not.toHaveBeenCalled();
  });

  it('keeps string messages working', async () => {
    let seenBody = null;
    vi.stubGlobal('fetch', async (url, opts) => {
      seenBody = JSON.parse(opts.body);
      return sseResponse('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
    });
    const res = await handleChat(chatRequest({ model: 'fast', message: '  hi  ' }), ENV, null, null);
    expect(res.status).toBe(200);
    expect(seenBody.messages.at(-1)).toEqual({ role: 'user', content: 'hi' });
    await res.text();
  });
});
