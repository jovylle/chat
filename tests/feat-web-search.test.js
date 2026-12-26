// Unit tests for the pure logic in public/js/feat-web-search.js (item 2.2).
// The file is a classic browser script, so load it in a vm context with the
// browser globals its helpers use.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { encodeSourcesHeader } from '../worker/web-search.js';

const source = readFileSync(new URL('../public/js/feat-web-search.js', import.meta.url), 'utf8');
const sandbox = { URL, atob, TextDecoder, Uint8Array };
vm.createContext(sandbox);
vm.runInContext(source, sandbox);
const {
  STORAGE_KEY, HEADER_NAME, MAX_SOURCES, MAX_TITLE_CHARS,
  sanitizeSources, decodeSourcesHeader, domainOf, chatPayload, applyMeta, mergeSyncedMessages,
} = sandbox.FeatWebSearch;

describe('constants', () => {
  it('uses localStorage key and header name', () => {
    expect(STORAGE_KEY).toBe('quickgpt_web_search_enabled');
    expect(HEADER_NAME).toBe('X-Web-Sources');
    expect(MAX_SOURCES).toBe(5);
    expect(MAX_TITLE_CHARS).toBe(120);
  });
});

describe('domainOf', () => {
  it('returns the hostname without www', () => {
    expect(domainOf('https://www.example.com/a/b?c=1')).toBe('example.com');
    expect(domainOf('https://developers.cloudflare.com/workers/')).toBe('developers.cloudflare.com');
    expect(domainOf('not a url')).toBe('');
    expect(domainOf(null)).toBe('');
  });
});

describe('sanitizeSources', () => {
  it('keeps http/https only, dedupes, cuts titles and caps at 5', () => {
    const out = sanitizeSources([
      { title: '  A   title ', url: 'https://example.com/a' },
      { title: 'Dup', url: 'https://example.com/a' },
      { title: 'Bad', url: 'javascript:alert(1)' },
      { title: 'Bad2', url: 'data:text/html,<b>x</b>' },
      { title: 'x'.repeat(300), url: 'https://b.example/' },
      { title: '', url: 'https://www.c.example/page' },
      null,
      'nope',
      { title: 'D', url: 'https://d.example/' },
      { title: 'E', url: 'https://e.example/' },
      { title: 'F', url: 'https://f.example/' },
    ]);
    expect(out).toHaveLength(MAX_SOURCES);
    expect(out[0]).toEqual({ title: 'A title', url: 'https://example.com/a' });
    expect(out[1].title).toBe('x'.repeat(MAX_TITLE_CHARS));
    expect(out[2]).toEqual({ title: 'c.example', url: 'https://www.c.example/page' });
    expect(out.map((s) => s.url)).toEqual([
      'https://example.com/a',
      'https://b.example/',
      'https://www.c.example/page',
      'https://d.example/',
      'https://e.example/',
    ]);
    expect(sanitizeSources('nope')).toEqual([]);
  });
});

describe('decodeSourcesHeader', () => {
  it('decodes the worker-encoded base64 JSON header roundtrip', () => {
    const header = encodeSourcesHeader([
      { title: 'Café ☕ "quoted"', url: 'https://example.com/a?x=1&y=2', snippet: 'dropped' },
      { title: 'Docs', url: 'https://developers.cloudflare.com/workers/' },
    ]);
    expect(decodeSourcesHeader(header)).toEqual([
      { title: 'Café ☕ "quoted"', url: 'https://example.com/a?x=1&y=2' },
      { title: 'Docs', url: 'https://developers.cloudflare.com/workers/' },
    ]);
  });

  it('sanitizes decoded items', () => {
    const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
    const raw = JSON.stringify([
      { title: 'Ok', url: 'https://ok.example/' },
      { title: 'Bad', url: 'ftp://bad.example/' },
      { title: 'Also bad', url: 'javascript:alert(1)' },
    ]);
    expect(decodeSourcesHeader(b64(raw))).toEqual([{ title: 'Ok', url: 'https://ok.example/' }]);
  });

  it('returns [] for missing, malformed or non-array values', () => {
    const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
    expect(decodeSourcesHeader(null)).toEqual([]);
    expect(decodeSourcesHeader('')).toEqual([]);
    expect(decodeSourcesHeader('!!!not base64!!!')).toEqual([]);
    expect(decodeSourcesHeader(b64('not json'))).toEqual([]);
    expect(decodeSourcesHeader(b64('{"a":1}'))).toEqual([]);
  });
});

describe('chatPayload', () => {
  it('sends webSearch: true only when the toggle is on', () => {
    expect(chatPayload(true)).toEqual({ webSearch: true });
    expect(chatPayload(false)).toEqual({});
    expect('webSearch' in chatPayload(false)).toBe(false);
  });
});

describe('applyMeta', () => {
  it('stores sanitized sources on the assistant message', () => {
    const msg = { role: 'assistant', content: 'hi' };
    applyMeta(msg, { sources: [{ title: 'A', url: 'https://a.example/' }, { title: 'Bad', url: 'ftp://x/' }] });
    expect(msg.sources).toEqual([{ title: 'A', url: 'https://a.example/' }]);
  });

  it('clears old sources when a reply has none', () => {
    const msg = { role: 'assistant', content: 'hi', sources: [{ title: 'A', url: 'https://a.example/' }] };
    applyMeta(msg, {});
    expect('sources' in msg).toBe(false);
    const msg2 = { role: 'assistant', content: 'hi', sources: [{ title: 'A', url: 'https://a.example/' }] };
    applyMeta(msg2, { sources: [] });
    expect('sources' in msg2).toBe(false);
    expect(applyMeta(null, { sources: [] })).toBeNull();
  });
});

describe('research messages can store/display up to 12 sources', () => {
  const twelve = Array.from({ length: 12 }, (_, i) => ({ title: 'S' + i, url: 'https://s' + i + '.example/' }));

  it('default stays capped at 5; an explicit max (clamped to 12) keeps 12', () => {
    expect(sanitizeSources(twelve)).toHaveLength(5);
    expect(sanitizeSources(twelve, 12)).toHaveLength(12);
    expect(sanitizeSources(twelve, 99)).toHaveLength(12);
  });

  it('applyMeta honours meta.maxSources', () => {
    const msg = { role: 'assistant', content: 'report' };
    applyMeta(msg, { sources: twelve, maxSources: 12 });
    expect(msg.sources).toHaveLength(12);
    const web = { role: 'assistant', content: 'reply' };
    applyMeta(web, { sources: twelve });
    expect(web.sources).toHaveLength(5);
  });

  it('mergeSyncedMessages re-attaches up to 12 local sources after pullAll', () => {
    const local = { messages: [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a', sources: twelve }] };
    const server = [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }];
    mergeSyncedMessages(local, server);
    expect(server[1].sources).toHaveLength(12);
  });
});

describe('mergeSyncedMessages', () => {
  const local = {
    messages: [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'a', sources: [{ title: 'A', url: 'https://a.example/' }] },
    ],
  };

  it('re-attaches local sources when the server content matches', () => {
    const server = [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }];
    const out = mergeSyncedMessages(local, server);
    expect(out).toBe(server);
    expect(server[1].sources).toEqual([{ title: 'A', url: 'https://a.example/' }]);
  });

  it('drops local sources when the server content differs or shapes do not line up', () => {
    const changed = [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'edited' }];
    expect(mergeSyncedMessages(local, changed)[1].sources).toBeUndefined();
    const shorter = [{ role: 'user', content: 'q' }];
    expect(mergeSyncedMessages(local, shorter)).toBe(shorter);
    expect(mergeSyncedMessages(null, changed)).toBe(changed);
  });
});
