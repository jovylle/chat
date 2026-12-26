// Worker tests for item 2.2: web search adapters (Brave, DuckDuckGo HTML,
// Wikipedia), adapter fallthrough, timeouts, header encoding, and the
// /api/chat hook (title requests never search; failures never break chat).
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  searchBrave, searchDuckDuckGo, searchWikipedia, searchWeb,
  parseDuckDuckGoHtml, resolveDuckDuckGoUrl, deriveSearchQuery,
  buildWebSearchSystemMessage, encodeSourcesHeader, sanitizeSources,
  webSearchHeaders, prepareWebSearch,
  MAX_RESULTS, MAX_INJECTED_CHARS, MAX_TITLE_HEADER_CHARS, ADAPTER_TIMEOUT_MS,
} from './web-search.js';
import { handleChat, corsHeaders } from './chat.js';

const ENV = { GATEWAY_URL: 'https://llm-gateway.test', GATEWAY_TOKEN: 'fake-gateway-token' };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
});
const htmlRes = (body, status = 200) => new Response(body, {
  status,
  headers: { 'Content-Type': 'text/html' },
});
const sseRes = (text = 'data: {"choices":[{"delta":{"content":"Answer [1]"}}]}\n\ndata: [DONE]\n\n') =>
  new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); },
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
const chatRequest = (body) => new Request('http://x/api/chat', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ stream: false, ...body }),
});
const decodeHeader = (value) => {
  const binary = atob(value);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
};

// --- fixtures --------------------------------------------------------------

const DDG_HTML = `
<html><body>
<div class="result results_links">
  <h2 class="result__title">
    <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdevelopers.cloudflare.com%2Fworkers%2F&amp;rut=abc">Cloudflare <b>Workers</b> docs</a>
  </h2>
  <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdevelopers.cloudflare.com%2Fworkers%2F">Build &amp; deploy <b>serverless</b> functions.</a>
</div>
<div class="result results_links">
  <h2 class="result__title"><a class="result__a" href="https://example.com/page?a=1&amp;b=2">Example</a></h2>
  <div class="result__snippet">Direct link snippet</div>
</div>
<div class="result"><a class="result__a" href="https://duckduckgo.com/y.js?ad_domain=foo">Ad</a></div>
<div class="result"><a class="result__a" href="/y.js?ad=1">Another ad</a></div>
<div class="result"><a class="result__a" href="javascript:alert(1)">Bad</a></div>
<div class="result"><a class="result__a" href="//example.org/proto">Proto relative</a></div>
</body></html>`;

const DDG_CHALLENGE = `<!DOCTYPE html><html><head><title>DuckDuckGo</title></head><body>
<div class="anomaly-modal">Unfortunately, bots use DuckDuckGo too. Please complete the following challenge.</div>
</body></html>`;

const BRAVE_JSON = {
  web: {
    results: [
      { title: 'Cloudflare <strong>Workers</strong>', url: 'https://workers.cloudflare.com/', description: 'Run code at the edge &amp; more' },
      { title: 'Docs', url: 'https://developers.cloudflare.com/workers/', description: 'Developer docs' },
      { title: 'Bad scheme', url: 'javascript:alert(1)', description: 'nope' },
      { title: 'Dup', url: 'https://workers.cloudflare.com/', description: 'dupe' },
      { title: 'Four', url: 'https://four.example/', description: 'four' },
      { title: 'Five', url: 'https://five.example/', description: 'five' },
      { title: 'Six', url: 'https://six.example/', description: 'six' },
    ],
  },
};

// --- adapters --------------------------------------------------------------

describe('searchBrave', () => {
  it('returns [] without a key and does not fetch', async () => {
    const spy = vi.fn();
    vi.stubGlobal('fetch', spy);
    expect(await searchBrave('cloudflare workers', {})).toEqual([]);
    expect(await searchBrave('cloudflare workers', { BRAVE_API_KEY: '   ' })).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
  });

  it('calls the Brave API with the subscription token and normalizes to max 5', async () => {
    let seen = null;
    vi.stubGlobal('fetch', async (url, opts) => {
      seen = { url: String(url), opts };
      return jsonRes(BRAVE_JSON);
    });
    const res = await searchBrave('cloudflare workers', { BRAVE_API_KEY: 'brave-key-123' });
    expect(seen.url).toBe('https://api.search.brave.com/res/v1/web/search?q=cloudflare%20workers&count=5');
    expect(seen.opts.headers['X-Subscription-Token']).toBe('brave-key-123');
    expect(res).toHaveLength(MAX_RESULTS);
    expect(res[0]).toEqual({
      title: 'Cloudflare Workers',
      url: 'https://workers.cloudflare.com/',
      snippet: 'Run code at the edge & more',
    });
    expect(res.map((r) => r.url)).not.toContain('javascript:alert(1)');
    expect(new Set(res.map((r) => r.url)).size).toBe(res.length);
  });

  it('returns [] on HTTP errors and thrown fetches', async () => {
    vi.stubGlobal('fetch', async () => jsonRes({}, 429));
    expect(await searchBrave('q', { BRAVE_API_KEY: 'k' })).toEqual([]);
    vi.stubGlobal('fetch', async () => { throw new TypeError('network'); });
    expect(await searchBrave('q', { BRAVE_API_KEY: 'k' })).toEqual([]);
  });
});

describe('DuckDuckGo HTML adapter', () => {
  it('parses results, decodes uddg redirects, skips ads and internal links', () => {
    const res = parseDuckDuckGoHtml(DDG_HTML);
    expect(res).toEqual([
      {
        title: 'Cloudflare Workers docs',
        url: 'https://developers.cloudflare.com/workers/',
        snippet: 'Build & deploy serverless functions.',
      },
      { title: 'Example', url: 'https://example.com/page?a=1&b=2', snippet: 'Direct link snippet' },
      { title: 'Proto relative', url: 'https://example.org/proto', snippet: '' },
    ]);
  });

  it('returns [] for the DuckDuckGo bot challenge page', () => {
    expect(parseDuckDuckGoHtml(DDG_CHALLENGE)).toEqual([]);
    expect(parseDuckDuckGoHtml('')).toEqual([]);
    expect(parseDuckDuckGoHtml(null)).toEqual([]);
  });

  it('resolves redirect links and rejects bad targets', () => {
    expect(resolveDuckDuckGoUrl('//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%3Fb%3D1&rut=x'))
      .toBe('https://example.com/a?b=1');
    expect(resolveDuckDuckGoUrl('https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2F%2520')).toBe('https://example.com/%20');
    expect(resolveDuckDuckGoUrl('https://duckduckgo.com/l/?uddg=javascript%3Aalert(1)')).toBeNull();
    expect(resolveDuckDuckGoUrl('https://duckduckgo.com/l/?uddg=%E0%A4%A')).toBeNull();
    expect(resolveDuckDuckGoUrl('https://duckduckgo.com/y.js?ad=1')).toBeNull();
    expect(resolveDuckDuckGoUrl('javascript:alert(1)')).toBeNull();
    expect(resolveDuckDuckGoUrl('')).toBeNull();
  });

  it('fetches html.duckduckgo.com/html/?q= with a browser-like UA', async () => {
    let seen = null;
    vi.stubGlobal('fetch', async (url, opts) => {
      seen = { url: String(url), opts };
      return htmlRes(DDG_HTML);
    });
    const res = await searchDuckDuckGo('cloudflare workers', {});
    expect(seen.url).toBe('https://html.duckduckgo.com/html/?q=cloudflare%20workers');
    expect(seen.opts.headers['User-Agent']).toMatch(/Mozilla\/5\.0/);
    expect(seen.opts.signal).toBeInstanceOf(AbortSignal);
    expect(res).toHaveLength(3);
  });

  it('returns [] on non-ok status', async () => {
    vi.stubGlobal('fetch', async () => htmlRes('blocked', 403));
    expect(await searchDuckDuckGo('q', {})).toEqual([]);
  });
});

describe('Wikipedia adapter', () => {
  it('uses opensearch then page summaries for snippets and canonical URLs', async () => {
    const calls = [];
    vi.stubGlobal('fetch', async (url, opts) => {
      calls.push({ url: String(url), opts });
      if (String(url).includes('action=opensearch')) {
        return jsonRes(['cloudflare', ['Cloudflare', 'Cloudflare One'], ['', ''], ['', '']]);
      }
      if (String(url).includes('/page/summary/Cloudflare_One')) {
        return jsonRes({ extract: 'Cloudflare One is a network service.', content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Cloudflare_One' } } });
      }
      if (String(url).includes('/page/summary/Cloudflare')) {
        return jsonRes({ extract: 'Cloudflare, Inc. is an American company.', content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Cloudflare' } } });
      }
      return jsonRes({}, 404);
    });
    const res = await searchWikipedia('cloudflare', {});
    expect(calls[0].url).toBe('https://en.wikipedia.org/w/api.php?action=opensearch&search=cloudflare&limit=5&format=json&redirects=resolve');
    expect(calls[0].opts.headers['User-Agent']).toMatch(/websearch/);
    expect(res).toEqual([
      {
        title: 'Cloudflare',
        url: 'https://en.wikipedia.org/wiki/Cloudflare',
        snippet: 'Cloudflare, Inc. is an American company.',
      },
      {
        title: 'Cloudflare One',
        url: 'https://en.wikipedia.org/wiki/Cloudflare_One',
        snippet: 'Cloudflare One is a network service.',
      },
    ]);
  });

  it('falls back to MediaWiki search when opensearch returns nothing', async () => {
    const urls = [];
    vi.stubGlobal('fetch', async (url) => {
      urls.push(String(url));
      if (String(url).includes('action=opensearch')) return jsonRes(['cloudflare workers', [], [], []]);
      return jsonRes({
        query: {
          search: [
            { title: 'Cloudflare', snippet: 'edge computing through <span class="searchmatch">Workers</span> platform' },
            { title: 'Hono.js', snippet: 'runs on <span class="searchmatch">Cloudflare Workers</span>' },
          ],
        },
      });
    });
    const res = await searchWikipedia('cloudflare workers', {});
    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain('action=query&list=search&srsearch=cloudflare%20workers&srlimit=5');
    expect(res).toEqual([
      { title: 'Cloudflare', url: 'https://en.wikipedia.org/wiki/Cloudflare', snippet: 'edge computing through Workers platform' },
      { title: 'Hono.js', url: 'https://en.wikipedia.org/wiki/Hono.js', snippet: 'runs on Cloudflare Workers' },
    ]);
  });

  it('returns [] when both endpoints fail or return junk', async () => {
    vi.stubGlobal('fetch', async () => { throw new TypeError('down'); });
    expect(await searchWikipedia('x', {})).toEqual([]);
    vi.stubGlobal('fetch', async () => new Response('<html>', { status: 500 }));
    expect(await searchWikipedia('x', {})).toEqual([]);
  });
});

// --- fallthrough + timeouts ------------------------------------------------

describe('searchWeb adapter chain', () => {
  it('skips Brave without a key and returns DuckDuckGo results first', async () => {
    const urls = [];
    vi.stubGlobal('fetch', async (url) => {
      urls.push(String(url));
      if (String(url).includes('duckduckgo')) return htmlRes(DDG_HTML);
      return jsonRes({}, 500);
    });
    const res = await searchWeb('cloudflare workers', {});
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('html.duckduckgo.com');
    expect(res[0].url).toBe('https://developers.cloudflare.com/workers/');
  });

  it('tries Brave first when a key is set, then falls through on empty/error', async () => {
    const urls = [];
    vi.stubGlobal('fetch', async (url) => {
      urls.push(String(url));
      if (String(url).includes('api.search.brave.com')) return jsonRes({ web: { results: [] } });
      if (String(url).includes('duckduckgo')) return htmlRes(DDG_CHALLENGE, 202);
      if (String(url).includes('action=opensearch')) return jsonRes(['python', ['Python (programming language)'], [''], ['']]);
      if (String(url).includes('/page/summary/')) {
        return jsonRes({ extract: 'Python is a programming language.', content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Python_(programming_language)' } } });
      }
      return jsonRes({}, 500);
    });
    const res = await searchWeb('python', { BRAVE_API_KEY: 'k' });
    expect(urls[0]).toContain('api.search.brave.com');
    expect(urls[1]).toContain('duckduckgo');
    expect(urls[2]).toContain('en.wikipedia.org');
    expect(res).toEqual([{
      title: 'Python (programming language)',
      url: 'https://en.wikipedia.org/wiki/Python_(programming_language)',
      snippet: 'Python is a programming language.',
    }]);
  });

  it('returns [] only after every adapter fails', async () => {
    const urls = [];
    vi.stubGlobal('fetch', async (url) => {
      urls.push(String(url));
      return jsonRes({}, 503);
    });
    expect(await searchWeb('anything', { BRAVE_API_KEY: 'k' })).toEqual([]);
    expect(urls.some((u) => u.includes('api.search.brave.com'))).toBe(true);
    expect(urls.some((u) => u.includes('duckduckgo'))).toBe(true);
    expect(urls.some((u) => u.includes('en.wikipedia.org'))).toBe(true);
  });

  it('never throws for empty or non-string queries', async () => {
    const spy = vi.fn();
    vi.stubGlobal('fetch', spy);
    expect(await searchWeb('', {})).toEqual([]);
    expect(await searchWeb('   ', {})).toEqual([]);
    expect(await searchWeb(null, {})).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('adapter timeouts', () => {
  function hangingFetch(calls = []) {
    return vi.fn((url, opts) => new Promise((_, reject) => {
      calls.push(String(url));
      opts.signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    }));
  }

  it('aborts after 4s via AbortController and returns []', async () => {
    vi.useFakeTimers();
    const fetchMock = hangingFetch();
    vi.stubGlobal('fetch', fetchMock);
    const pending = searchDuckDuckGo('slow query', {});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(ADAPTER_TIMEOUT_MS - 1);
    let settled = false;
    pending.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual([]);
    const signal = fetchMock.mock.calls[0][1].signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal.aborted).toBe(true);
  });

  it('each adapter times out independently and the chain caps the total wait', async () => {
    vi.useFakeTimers();
    const fetchMock = hangingFetch();
    vi.stubGlobal('fetch', fetchMock);
    const pending = searchWeb('slow query', { BRAVE_API_KEY: 'k' });
    await vi.advanceTimersByTimeAsync(ADAPTER_TIMEOUT_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2); // Brave then DuckDuckGo
    await vi.advanceTimersByTimeAsync(ADAPTER_TIMEOUT_MS);
    expect(await pending).toEqual([]);
    // Braces: after 8s total the Wikipedia adapter is skipped, not started.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('a timed-out Brave falls through to Wikipedia when within budget', async () => {
    vi.useFakeTimers();
    let wikiCalls = 0;
    vi.stubGlobal('fetch', vi.fn((url, opts) => {
      if (String(url).includes('api.search.brave.com')) {
        return new Promise((_, reject) => {
          opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        });
      }
      if (String(url).includes('action=opensearch')) {
        wikiCalls++;
        return Promise.resolve(jsonRes(['python', ['Python'], ['a language'], ['https://en.wikipedia.org/wiki/Python']]));
      }
      return Promise.resolve(jsonRes({}, 404));
    }));
    const pending = searchWeb('python', { BRAVE_API_KEY: 'k' });
    await vi.advanceTimersByTimeAsync(ADAPTER_TIMEOUT_MS);
    const res = await pending;
    expect(wikiCalls).toBe(1);
    expect(res).toEqual([{ title: 'Python', url: 'https://en.wikipedia.org/wiki/Python', snippet: 'a language' }]);
  });
});

// --- query + prompt + header helpers ---------------------------------------

describe('deriveSearchQuery', () => {
  it('trims and collapses whitespace', () => {
    expect(deriveSearchQuery('  what   is   this?  ')).toBe('what is this?');
  });

  it('caps long messages at 200 chars or the first sentence', () => {
    expect(deriveSearchQuery('x'.repeat(250))).toBe('x'.repeat(200));
    expect(deriveSearchQuery('Capital of France? Then tell me about its history. ' + 'y'.repeat(300)))
      .toBe('Capital of France?');
    expect(deriveSearchQuery('a'.repeat(150) + ' ' + 'b'.repeat(150))).toBe('a'.repeat(150) + ' ' + 'b'.repeat(49));
  });

  it('strips text-file attachment blocks and image placeholders', () => {
    const withFile = 'Summarize this\n\nFile: notes.txt\n```text\nTOP SECRET ATTACHMENT\n```';
    expect(deriveSearchQuery(withFile)).toBe('Summarize this');
    expect(deriveSearchQuery('Attached image: cat.png')).toBe('');
    expect(deriveSearchQuery('Attached images: a.png, b.png')).toBe('');
    expect(deriveSearchQuery('File: a.md\n````md\ncode with ``` inside\n````')).toBe('');
  });

  it('reads text parts of content-part messages and skips image-only ones', () => {
    const parts = [
      { type: 'text', text: 'What is in this screenshot?\n\nFile: log.txt\n```\nerror line\n```' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ];
    expect(deriveSearchQuery(parts)).toBe('What is in this screenshot?');
    expect(deriveSearchQuery([{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }])).toBe('');
    expect(deriveSearchQuery(null)).toBe('');
    expect(deriveSearchQuery(42)).toBe('');
  });
});

describe('buildWebSearchSystemMessage', () => {
  const now = new Date('2026-12-26T10:00:00Z');
  const results = [
    { title: 'First', url: 'https://a.example/1', snippet: 'Alpha' },
    { title: 'Second', url: 'https://b.example/2', snippet: 'Beta' },
  ];

  it('lists numbered results with date and citation instructions', () => {
    const msg = buildWebSearchSystemMessage(results, now);
    expect(msg.role).toBe('system');
    expect(msg.content).toContain('2026-12-26');
    expect(msg.content).toContain('[1] First\nURL: https://a.example/1\nSnippet: Alpha');
    expect(msg.content).toContain('[2] Second\nURL: https://b.example/2\nSnippet: Beta');
    expect(msg.content).toMatch(/cite sources inline as \[1\], \[2\]/);
    expect(msg.content).toMatch(/insufficient/i);
  });

  it('tells the model when no results were available', () => {
    const msg = buildWebSearchSystemMessage([], now);
    expect(msg.role).toBe('system');
    expect(msg.content).toContain('2026-12-26');
    expect(msg.content).toMatch(/no search results were available/i);
    expect(msg.content).toMatch(/could not search the web/i);
    expect(buildWebSearchSystemMessage(null, now).content).toMatch(/no search results were available/i);
  });

  it('caps injected text at 6000 chars and never lists more than 5 results', () => {
    const many = Array.from({ length: 8 }, (_, i) => ({
      title: 'T' + i,
      url: 'https://example.com/' + i,
      snippet: 's'.repeat(4000),
    }));
    const msg = buildWebSearchSystemMessage(many, now);
    expect(msg.content.length).toBeLessThanOrEqual(MAX_INJECTED_CHARS);
    expect(msg.content).not.toContain('[6]');
  });
});

describe('X-Web-Sources encoding', () => {
  it('encodes base64 JSON, keeps http/https only, cuts titles to 120 and caps at 5', () => {
    const items = [
      { title: 'Café ☕ "quoted" & <b>tag</b>', url: 'https://example.com/a?x=1&y=2', snippet: 'ignored' },
      { title: 'Bad', url: 'javascript:alert(1)' },
      { title: 'Also bad', url: 'ftp://example.com/file' },
      { title: 'x'.repeat(200), url: 'https://long.example/' },
      { title: 'Two', url: 'https://two.example/' },
      { title: 'Three', url: 'https://three.example/' },
      { title: 'Four', url: 'https://four.example/' },
      { title: 'Five', url: 'https://five.example/' },
      { title: 'Six', url: 'https://six.example/' },
      { title: 'Dup', url: 'https://two.example/' },
    ];
    const encoded = encodeSourcesHeader(items);
    expect(encoded).toMatch(/^[A-Za-z0-9+/]+=*$/);
    const decoded = decodeHeader(encoded);
    expect(decoded).toHaveLength(MAX_RESULTS);
    expect(decoded.map((s) => s.url)).toEqual([
      'https://example.com/a?x=1&y=2',
      'https://long.example/',
      'https://two.example/',
      'https://three.example/',
      'https://four.example/',
    ]);
    expect(decoded[0].title).toBe('Café ☕ "quoted" & tag');
    expect(decoded[0].snippet).toBeUndefined();
    expect(decoded[1].title.length).toBe(MAX_TITLE_HEADER_CHARS);
  });

  it('omits the header when there are no usable sources', () => {
    expect(encodeSourcesHeader([])).toBeNull();
    expect(encodeSourcesHeader([{ title: 'x', url: 'data:text/html,hi' }])).toBeNull();
    expect(webSearchHeaders([])).toEqual({});
    expect(sanitizeSources(null)).toEqual([]);
  });
});

// --- /api/chat hook --------------------------------------------------------

function installSearchFetch({ search = 'ok', gateway = 'sse' } = {}) {
  const calls = [];
  const gatewayBodies = [];
  vi.stubGlobal('fetch', async (url, opts = {}) => {
    const u = String(url);
    calls.push({ url: u, opts });
    if (u.startsWith('https://llm-gateway.test')) {
      gatewayBodies.push(JSON.parse(opts.body));
      if (gateway === 'json') {
        return jsonRes({ choices: [{ message: { role: 'assistant', content: 'JSON answer [1]' } }] });
      }
      return sseRes();
    }
    if (search === 'fail') throw new TypeError('search down');
    if (u.includes('duckduckgo')) return htmlRes(DDG_HTML);
    if (u.includes('en.wikipedia.org')) return jsonRes(['q', [], [], []]);
    return jsonRes({}, 500);
  });
  return { calls, gatewayBodies };
}

describe('POST /api/chat — web search hook', () => {
  it('exposes X-Web-Sources via CORS', () => {
    expect(corsHeaders['Access-Control-Expose-Headers']).toBe('X-Web-Sources');
  });

  it('runs the search, prepends a system message, and returns encoded sources', async () => {
    const { calls, gatewayBodies } = installSearchFetch();
    const res = await handleChat(chatRequest({ message: 'Cloudflare Workers docs', webSearch: true }), ENV, null, null);
    expect(res.status).toBe(200);
    await res.text();

    expect(calls.filter((c) => c.url.includes('duckduckgo'))).toHaveLength(1);
    expect(calls[0].url).toContain('html.duckduckgo.com/html/?q=Cloudflare%20Workers%20docs');
    const messages = gatewayBodies[0].messages;
    expect(messages).toHaveLength(3);
    expect(messages[0].role).toBe('system');
    expect(messages[0].content).toContain('Web search results');
    expect(messages[0].content).toContain('[1] Cloudflare Workers docs');
    expect(messages[0].content).toContain('URL: https://developers.cloudflare.com/workers/');
    expect(messages[0].content).toContain('Snippet: Build & deploy serverless functions.');
    expect(messages[0].content).toMatch(/cite sources inline as \[1\], \[2\]/);
    expect(messages[1]).toEqual({ role: 'system', content: 'You are a helpful chat assistant.' });
    expect(messages[2]).toEqual({ role: 'user', content: 'Cloudflare Workers docs' });

    const header = res.headers.get('X-Web-Sources');
    expect(header).toBeTruthy();
    const sources = decodeHeader(header);
    expect(sources).toHaveLength(3);
    expect(sources[0]).toEqual({
      title: 'Cloudflare Workers docs',
      url: 'https://developers.cloudflare.com/workers/',
    });
  });

  it('returns X-Web-Sources on non-stream JSON responses too', async () => {
    installSearchFetch({ gateway: 'json' });
    const res = await handleChat(chatRequest({ message: 'Cloudflare Workers', webSearch: true, stream: false }), ENV, null, null);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('application/json');
    const sources = decodeHeader(res.headers.get('X-Web-Sources'));
    expect(sources[0].url).toBe('https://developers.cloudflare.com/workers/');
    expect((await res.json()).choices[0].message.content).toBe('JSON answer [1]');
  });

  it('never searches when webSearch is missing or not true', async () => {
    for (const extra of [{}, { webSearch: false }, { webSearch: 'true' }, { webSearch: 1 }]) {
      const { calls, gatewayBodies } = installSearchFetch();
      const res = await handleChat(chatRequest({ message: 'hello', ...extra }), ENV, null, null);
      await res.text();
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toContain('llm-gateway.test');
      expect(gatewayBodies[0].messages).toHaveLength(2);
      expect(res.headers.get('X-Web-Sources')).toBeNull();
    }
  });

  it('never searches for title requests even when webSearch is true', async () => {
    const env = { ...ENV, BRAVE_API_KEY: 'brave-key' };
    const { calls, gatewayBodies } = installSearchFetch();
    const res = await handleChat(
      chatRequest({ message: 'User: hi\n\nAssistant: hello', webSearch: true, purpose: 'title', stream: false }),
      env, null, null
    );
    expect(res.status).toBe(200);
    await res.text();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain('llm-gateway.test');
    expect(gatewayBodies[0].messages).toEqual([
      { role: 'system', content: 'You are a helpful chat assistant.' },
      { role: 'user', content: 'User: hi\n\nAssistant: hello' },
    ]);
    expect(gatewayBodies[0].max_tokens).toBe(64);
    expect(res.headers.get('X-Web-Sources')).toBeNull();
  });

  it('answers normally without sources when every search adapter fails', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { calls, gatewayBodies } = installSearchFetch({ search: 'fail' });
    const res = await handleChat(chatRequest({ message: 'latest news', webSearch: true }), ENV, null, null);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('Answer [1]');
    expect(res.headers.get('X-Web-Sources')).toBeNull();
    expect(calls.some((c) => c.url.includes('llm-gateway.test'))).toBe(true);
    const messages = gatewayBodies[0].messages;
    expect(messages[0].role).toBe('system');
    expect(messages[0].content).toMatch(/no search results were available/i);
    expect(messages[1]).toEqual({ role: 'system', content: 'You are a helpful chat assistant.' });
    expect(err).not.toHaveBeenCalled();
  });

  it('skips search for attachment-only messages and strips attachment text from the query', async () => {
    const imageOnly = installSearchFetch();
    const r1 = await handleChat(chatRequest({
      message: [
        { type: 'text', text: 'Attached image: cat.png' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z3ZkAAAAASUVORK5CYII=' } },
      ],
      model: 'smart',
      webSearch: true,
    }), ENV, null, null);
    await r1.text();
    expect(imageOnly.calls).toHaveLength(1);
    expect(imageOnly.calls[0].url).toContain('llm-gateway.test');
    expect(r1.headers.get('X-Web-Sources')).toBeNull();

    const withFile = installSearchFetch();
    const r2 = await handleChat(chatRequest({
      message: 'Cloudflare Workers overview\n\nFile: notes.txt\n```text\nSECRET_FILE_BODY\n```',
      webSearch: true,
    }), ENV, null, null);
    await r2.text();
    const searchCall = withFile.calls.find((c) => c.url.includes('duckduckgo'));
    expect(searchCall.url).toContain('q=Cloudflare%20Workers%20overview');
    expect(searchCall.url).not.toContain('SECRET_FILE_BODY');
  });

  it('never logs the query or the search results', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    installSearchFetch();
    const res = await handleChat(
      chatRequest({ message: 'private-query-token-xyz', webSearch: true }),
      ENV, null, null
    );
    await res.text();
    const logged = [...log.mock.calls, ...error.mock.calls, ...warn.mock.calls]
      .map((c) => c.join(' ')).join('\n');
    expect(logged).not.toContain('private-query-token-xyz');
    expect(logged).not.toContain('developers.cloudflare.com');
    expect(logged).not.toContain('Cloudflare Workers docs');
    expect(log).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('prepareWebSearch', () => {
  it('returns empty values without calling search for titles or when off', async () => {
    const spy = vi.fn();
    vi.stubGlobal('fetch', spy);
    expect(await prepareWebSearch({ webSearch: true }, 'hello', true, ENV)).toEqual({ systemMessage: null, headers: {} });
    expect(await prepareWebSearch({ webSearch: false }, 'hello', false, ENV)).toEqual({ systemMessage: null, headers: {} });
    expect(await prepareWebSearch({ webSearch: true }, '   ', false, ENV)).toEqual({ systemMessage: null, headers: {} });
    expect(await prepareWebSearch({ webSearch: true }, [{}], false, ENV)).toEqual({ systemMessage: null, headers: {} });
    expect(spy).not.toHaveBeenCalled();
  });
});
