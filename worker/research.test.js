// Worker tests for item 3.5: Deep research — validation, usage limit (5/24h),
// SSRF-guarded page reads, planning JSON fallback, event order, persistence
// and privacy (node:sqlite with the real migrations, mocked fetch).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  handleResearch, validateResearchRequest, claimResearchRun, formatWaitTime,
  validateResearchUrl, readResearchPage, extractReadableText, parsePlanQueries,
  buildPlanMessages, buildSynthesisMessages, readGatewayDeltas,
  RUN_LIMIT, USAGE_WINDOW_MS, RESEARCH_BUDGET_MS, MAX_SOURCES, MAX_READ_PAGES,
  MAX_PAGE_BYTES, MAX_PAGE_CHARS, MAX_TOTAL_EXTRACT_CHARS, MAX_REDIRECTS,
  READ_TIMEOUT_MS, PLAN_MODEL, REPORT_MODEL, MAX_QUESTION_CHARS,
} from './research.js';
import { hashToken } from './db.js';
import worker from './index.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const ENV_BASE = { GATEWAY_URL: 'https://gw.test', GATEWAY_TOKEN: 'fake-gateway-token', SEARCH_BASE_URL: 'https://search.test' };

function makeD1(db) {
  return {
    prepare(sql) {
      let params = [];
      const stmt = {
        bind(...args) { params = args; return stmt; },
        async first() {
          const row = db.prepare(sql).get(...params);
          return row ? { ...row } : null;
        },
        async all() {
          return { results: db.prepare(sql).all(...params).map((r) => ({ ...r })) };
        },
        async run() {
          const r = db.prepare(sql).run(...params);
          return { meta: { changes: Number(r.changes) } };
        },
      };
      return stmt;
    },
    async batch(stmts) {
      for (const s of stmts) await s.run();
      return [];
    },
  };
}

function seededDb() {
  const db = new DatabaseSync(':memory:');
  for (const file of ['0001_init.sql', '0002_conversations.sql', '0008_research.sql']) {
    db.exec(readFileSync(new URL('../migrations/' + file, import.meta.url), 'utf8'));
  }
  db.exec(`INSERT INTO chat_users (id, username, password_hash, password_salt, created_at)
           VALUES ('u1', 'tester', 'x', 'y', 1)`);
  db.exec(`INSERT INTO chat_users (id, username, password_hash, password_salt, created_at)
           VALUES ('u2', 'other', 'x', 'y', 1)`);
  return { db, env: { ...ENV_BASE, DB: makeD1(db) } };
}

async function addSession(db, userId, token) {
  const hash = await hashToken(token);
  db.prepare('INSERT INTO chat_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(hash, userId, 1, Date.now() + 60_000);
}

function req(method, path, token, body) {
  const headers = {};
  if (token) headers.Cookie = 'session=' + token;
  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  return new Request('http://x' + path, init);
}

async function authed() {
  const { db, env } = seededDb();
  await addSession(db, 'u1', 'tok-u1');
  await addSession(db, 'u2', 'tok-u2');
  return { db, env };
}

function usageCount(db, userId = 'u1') {
  return db.prepare('SELECT COUNT(*) AS n FROM chat_research_usage WHERE user_id = ?').get(userId).n;
}

function parseEvents(text) {
  return String(text || '')
    .split('\n\n')
    .map((block) => block.trim())
    .filter((block) => block.startsWith('data:'))
    .map((block) => JSON.parse(block.slice(5).trim()));
}

const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
});
const htmlRes = (body, status = 200, type = 'text/html; charset=utf-8') => new Response(body, {
  status,
  headers: { 'Content-Type': type },
});

function sseFromText(text) {
  const enc = new TextEncoder();
  const parts = [text.slice(0, 12), text.slice(12)].filter(Boolean)
    .map((p) => 'data: ' + JSON.stringify({ choices: [{ delta: { content: p } }] }) + '\n\n');
  parts.push('data: [DONE]\n\n');
  return new Response(new ReadableStream({
    start(c) { for (const p of parts) c.enqueue(enc.encode(p)); c.close(); },
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function ddgHtml(links) {
  return '<html><body>' + links.map((l) =>
    `<div class="result"><h2><a class="result__a" href="${l.url}">${l.title}</a></h2>` +
    `<div class="result__snippet">${l.snippet || 'Snippet'}</div></div>`
  ).join('') + '</body></html>';
}

// Mock gateway (`fast` plan JSON, `smart` SSE report), DuckDuckGo search,
// and page URLs. Returns recorded calls.
function installFetchMock(opts = {}) {
  const calls = { gateway: [], search: [], pages: [] };
  const plan = opts.plan !== undefined ? opts.plan : '["alpha query","beta query","gamma query"]';
  const report = opts.report !== undefined ? opts.report : '## Summary\n\nReport [1].';
  const searchResults = opts.searchResults !== undefined
    ? opts.searchResults
    : [
        { url: 'https://a.test/one', title: 'Page One' },
        { url: 'https://b.test/two', title: 'Page Two' },
      ];
  const pages = opts.pages || {};
  vi.stubGlobal('fetch', async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('https://gw.test/')) {
      const body = JSON.parse(init.body);
      calls.gateway.push(body);
      if (body.model === PLAN_MODEL) {
        const content = typeof plan === 'function' ? plan(body) : plan;
        return jsonRes({ choices: [{ message: { role: 'assistant', content } }] });
      }
      if (opts.reportStatus && opts.reportStatus !== 200) {
        return new Response(JSON.stringify({ error: 'boom' }), { status: opts.reportStatus, headers: { 'Content-Type': 'application/json' } });
      }
      return sseFromText(report);
    }
    if (u.startsWith('https://search.test/')) {
      calls.search.push(u);
      if (opts.searchStatus && opts.searchStatus !== 200) return htmlRes('', opts.searchStatus);
      const q = new URL(u).searchParams.get('q') || '';
      const links = typeof searchResults === 'function' ? searchResults(q) : searchResults;
      return htmlRes(ddgHtml(links || []));
    }
    calls.pages.push(u);
    const page = pages[u];
    if (typeof page === 'function') return page(u, init);
    if (page) return page;
    return htmlRes('<html><body><nav>menu</nav><h1>Default page</h1><p>Useful readable content for ' + u + '.</p></body></html>');
  });
  return { calls, report };
}

// --- pure helpers -----------------------------------------------------------

describe('validateResearchRequest', () => {
  it('requires a non-empty string question within the cap', () => {
    expect(validateResearchRequest(null).error).toBeTruthy();
    expect(validateResearchRequest({}).error).toBeTruthy();
    expect(validateResearchRequest({ question: '   ' }).error).toBeTruthy();
    expect(validateResearchRequest({ question: 42 }).error).toBeTruthy();
    expect(validateResearchRequest({ question: 'x'.repeat(MAX_QUESTION_CHARS + 1) }).error).toBeTruthy();
    const ok = validateResearchRequest({ question: '  What   is   D1? ' });
    expect(ok.value.question).toBe('What is D1?');
    expect(ok.value.history).toEqual([]);
    expect(ok.value.conversationId).toBeNull();
  });

  it('keeps only the last 4 valid history messages, trimmed and capped', () => {
    const long = 'y'.repeat(5000);
    const parsed = validateResearchRequest({
      question: 'q',
      conversationId: ' conv-1 ',
      history: [
        { role: 'user', content: 'm1' },
        { role: 'system', content: 'drop system' },
        { role: 'assistant', content: 'm2' },
        { role: 'user', content: '  ' },
        null,
        { role: 'assistant', content: long },
        { role: 'user', content: 'm4' },
        { role: 'user', content: 'm5' },
      ],
    });
    expect(parsed.value.history).toHaveLength(4);
    expect(parsed.value.history.map((m) => m.role)).toEqual(['assistant', 'assistant', 'user', 'user']);
    expect(parsed.value.history[1].content).toBe(long.slice(0, 2000));
    expect(parsed.value.history[0].content).toBe('m2');
    expect(parsed.value.history[2].content).toBe('m4');
    expect(parsed.value.history[3].content).toBe('m5');
    expect(parsed.value.conversationId).toBe('conv-1');
  });
});

describe('validateResearchUrl (SSRF rules)', () => {
  const env = {};
  it('accepts plain public https URLs (default port normalized)', () => {
    expect(validateResearchUrl('https://example.com/a?b=1', env)).toEqual({ ok: true, url: 'https://example.com/a?b=1' });
    expect(validateResearchUrl('https://example.com:443/a', env).ok).toBe(true);
    expect(validateResearchUrl('https://sub.example.com/', env).ok).toBe(true);
  });

  it('rejects non-https, credentials, non-standard ports', () => {
    expect(validateResearchUrl('http://example.com/', env).ok).toBe(false);
    expect(validateResearchUrl('ftp://example.com/', env).ok).toBe(false);
    expect(validateResearchUrl('javascript:alert(1)', env).ok).toBe(false);
    expect(validateResearchUrl('https://user:pass@example.com/', env).ok).toBe(false);
    expect(validateResearchUrl('https://user@example.com/', env).ok).toBe(false);
    expect(validateResearchUrl('https://example.com:8443/', env).ok).toBe(false);
    expect(validateResearchUrl('https://example.com:80/', env).ok).toBe(false);
    expect(validateResearchUrl('', env).ok).toBe(false);
    expect(validateResearchUrl(null, env).ok).toBe(false);
  });

  it('rejects IP literals (dotted, decimal, hex, IPv6) and local hostnames', () => {
    for (const url of [
      'https://127.0.0.1/',
      'https://10.0.0.5/admin',
      'https://169.254.169.254/latest/meta-data/',
      'https://2130706433/',
      'https://0x7f000001/',
      'https://[::1]/',
      'https://[::ffff:127.0.0.1]/',
      'https://localhost/',
      'https://api.localhost/',
      'https://printer.local/',
      'https://metadata.google.internal/',
      'https://LOCALHOST./',
    ]) {
      const res = validateResearchUrl(url, env);
      expect(res.ok, url).toBe(false);
    }
  });

  it('test-only ALLOW_LOCAL_RESEARCH_FETCH relaxes origin and port checks', () => {
    const local = { ALLOW_LOCAL_RESEARCH_FETCH: '1' };
    expect(validateResearchUrl('http://127.0.0.1:8787/page', local)).toEqual({ ok: true, url: 'http://127.0.0.1:8787/page' });
    expect(validateResearchUrl('http://localhost:3000/x', local).ok).toBe(true);
    expect(validateResearchUrl('https://127.0.0.1:8443/x', local).ok).toBe(true);
    expect(validateResearchUrl('ftp://127.0.0.1/x', local).ok).toBe(false);
    expect(validateResearchUrl('http://127.0.0.1:8787/page', { ALLOW_LOCAL_RESEARCH_FETCH: 'true' }).ok).toBe(false);
  });
});

describe('extractReadableText', () => {
  it('keeps headings and paragraphs, drops scripts/styles/nav and decodes entities', () => {
    const html = `<html><head><title>Ignored</title><style>.x{color:red}</style></head>
      <body><nav>Home | About</nav><script>alert("secret")</script>
      <h1>Main &amp; Title</h1><p>First   paragraph &nbsp; with <b>bold</b> &lt;tag&gt;.</p>
      <footer>Footer junk</footer></body></html>`;
    const text = extractReadableText(html, 'text/html');
    expect(text).toContain('Main & Title');
    expect(text).toContain('First paragraph with bold <tag>.');
    expect(text).not.toContain('alert');
    expect(text).not.toContain('color:red');
    expect(text).not.toContain('Home | About');
    expect(text).not.toContain('Footer junk');
    expect(text).not.toContain('Ignored');
  });

  it('returns plain text as-is (whitespace collapsed) and caps at 6000 chars', () => {
    const plain = extractReadableText('  hello\t world \n\n next  ', 'text/plain');
    expect(plain).toBe('hello world\nnext');
    const big = extractReadableText('a'.repeat(MAX_PAGE_CHARS + 500), 'text/plain');
    expect(big.length).toBe(MAX_PAGE_CHARS);
    expect(extractReadableText('<script>only()</script>', 'text/html')).toBe('');
  });
});

describe('parsePlanQueries', () => {
  const question = 'What is the best way to learn Rust?';

  it('parses strict JSON, cleans, dedupes and caps at 5', () => {
    const out = parsePlanQueries('["  rust   learning ", "rust learning", "rust books", "rust projects", "rust async", "extra sixth"]', question);
    expect(out).toEqual(['rust learning', 'rust books', 'rust projects', 'rust async', 'extra sixth']);
  });

  it('parses fenced JSON and JSON wrapped in prose', () => {
    expect(parsePlanQueries('```json\n["a query","b query"]\n```', question)).toEqual(['a query', 'b query']);
    expect(parsePlanQueries('Sure: ["one","two"] hope that helps', question)).toEqual(['one', 'two']);
  });

  it('falls back to the question itself (max 200 chars) on bad or empty output', () => {
    expect(parsePlanQueries('not json at all', question)).toEqual([question]);
    expect(parsePlanQueries('[]', question)).toEqual([question]);
    expect(parsePlanQueries('[1, 2, null, ""]', question)).toEqual([question]);
    expect(parsePlanQueries(null, question)).toEqual([question]);
    const longQ = 'z'.repeat(500);
    expect(parsePlanQueries('oops', longQ)[0].length).toBe(200);
    expect(parsePlanQueries('oops', '   ')).toEqual([]);
  });
});

describe('buildSynthesisMessages', () => {
  const extracts = [
    { index: 1, title: 'One', url: 'https://a.test/1', text: 'alpha text' },
    { index: 3, title: 'Three', url: 'https://c.test/3', text: 'gamma text' },
  ];

  it('demands the structured report and numbers extracts by source index', () => {
    const messages = buildSynthesisMessages('Why?', [{ role: 'user', content: 'earlier' }], extracts, { readOk: 2, attempted: 4 });
    expect(messages[0].role).toBe('system');
    expect(messages[0].content).toContain('## Summary');
    expect(messages[0].content).toContain('## Key findings');
    expect(messages[0].content).toContain('## Caveats and conflicts');
    expect(messages[0].content).toContain('## Sources');
    expect(messages[0].content).toContain('[1] or [2]');
    expect(messages[0].content.toLowerCase()).toContain('untrusted');
    expect(messages[0].content).toContain('fewer than 2');
    expect(messages[1]).toEqual({ role: 'user', content: 'earlier' });
    const user = messages[2].content;
    expect(user).toContain('[1] One\nURL: https://a.test/1\nalpha text');
    expect(user).toContain('[3] Three\nURL: https://c.test/3\ngamma text');
    expect(user).not.toContain('only '); // no partial-read note when 2 pages read
  });

  it('flags fewer than 2 readable pages and handles zero extracts', () => {
    const one = buildSynthesisMessages('Why?', [], [extracts[0]], { readOk: 1, attempted: 3 });
    expect(one[1].content).toContain('only 1 of 3 source pages could be read');
    const zero = buildSynthesisMessages('Why?', [], [], { readOk: 0, attempted: 2 });
    expect(zero[1].content).toContain('No source extracts are available');
    expect(zero[1].content).toContain('only 0 of 2 source pages could be read');
  });

  it('caps injected extract text at the total budget', () => {
    const many = Array.from({ length: 10 }, (_, i) => ({
      index: i + 1, title: 'T' + i, url: 'https://x.test/' + i, text: 'w'.repeat(MAX_PAGE_CHARS),
    }));
    const messages = buildSynthesisMessages('Q', [], many, { readOk: 10, attempted: 10 });
    const user = messages[1].content;
    const injected = user.slice(user.indexOf('Source extracts'));
    expect(injected.length).toBeLessThan(MAX_TOTAL_EXTRACT_CHARS + 1000);
    expect(user).not.toContain('[8]');
  });
});

describe('buildPlanMessages', () => {
  it('asks for strict JSON queries and includes recent history', () => {
    const messages = buildPlanMessages('Question?', [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }]);
    expect(messages[0].role).toBe('system');
    expect(messages[0].content).toContain('JSON array');
    expect(messages[1]).toEqual({ role: 'user', content: 'hi' });
    expect(messages[2]).toEqual({ role: 'assistant', content: 'hello' });
    expect(messages[3]).toEqual({ role: 'user', content: 'Question?' });
  });
});

// --- guarded page reads -----------------------------------------------------

describe('readResearchPage', () => {
  it('fetches an https page manually (no auto redirects) and extracts text', async () => {
    const calls = [];
    vi.stubGlobal('fetch', async (url, init) => {
      calls.push({ url: String(url), init });
      return htmlRes('<html><body><h1>Hello</h1><p>Readable body.</p></body></html>');
    });
    const result = await readResearchPage('https://a.test/page', {});
    expect(result.ok).toBe(true);
    expect(result.url).toBe('https://a.test/page');
    expect(result.text).toContain('Hello');
    expect(result.text).toContain('Readable body.');
    expect(result.chars).toBe(result.text.length);
    expect(calls).toHaveLength(1);
    expect(calls[0].init.redirect).toBe('manual');
  });

  it('rejects blocked URLs without fetching', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    for (const url of [
      'http://example.com/', 'https://127.0.0.1/', 'https://localhost/x',
      'https://[::1]/', 'https://user:pw@example.com/', 'https://example.com:8443/',
      'https://foo.internal/',
    ]) {
      const res = await readResearchPage(url, {});
      expect(res.ok, url).toBe(false);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('re-validates redirects: blocks a redirect to localhost/IP', async () => {
    const calls = [];
    vi.stubGlobal('fetch', async (url) => {
      calls.push(String(url));
      return new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1/secret' } });
    });
    const res = await readResearchPage('https://a.test/start', {});
    expect(res.ok).toBe(false);
    expect(res.reason).toContain('blocked redirect');
    expect(calls).toHaveLength(1);

    vi.stubGlobal('fetch', async () => new Response(null, { status: 301, headers: { Location: 'https://localhost/admin' } }));
    const res2 = await readResearchPage('https://a.test/start', {});
    expect(res2.ok).toBe(false);
    expect(res2.reason).toContain('blocked redirect');
  });

  it('follows relative redirects up to 3 hops and fails on the 4th', async () => {
    const makeChain = (hops) => async (url) => {
      const u = new URL(String(url));
      const step = Number(u.pathname.replace('/s', '')) || 0;
      if (step < hops) return new Response(null, { status: 302, headers: { Location: '/s' + (step + 1) } });
      return htmlRes('<html><body><p>Reached after ' + hops + ' redirects.</p></body></html>');
    };
    vi.stubGlobal('fetch', makeChain(MAX_REDIRECTS));
    const ok = await readResearchPage('https://a.test/s0', {});
    expect(ok.ok).toBe(true);
    expect(ok.text).toContain('Reached after 3 redirects.');
    expect(ok.finalUrl).toBe('https://a.test/s3');

    vi.stubGlobal('fetch', makeChain(MAX_REDIRECTS + 1));
    const tooMany = await readResearchPage('https://a.test/s0', {});
    expect(tooMany.ok).toBe(false);
    expect(tooMany.reason).toBe('too many redirects');
  });

  it('rejects unsupported content types and non-2xx responses', async () => {
    vi.stubGlobal('fetch', async () => new Response('{"a":1}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const json = await readResearchPage('https://a.test/data', {});
    expect(json.ok).toBe(false);
    expect(json.reason).toBe('unsupported content type');

    vi.stubGlobal('fetch', async () => new Response('nope', { status: 404, headers: { 'Content-Type': 'text/html' } }));
    const missing = await readResearchPage('https://a.test/missing', {});
    expect(missing.ok).toBe(false);
    expect(missing.reason).toBe('http 404');

    vi.stubGlobal('fetch', async () => htmlRes('<html><body><script>only()</script></body></html>'));
    const empty = await readResearchPage('https://a.test/empty', {});
    expect(empty.ok).toBe(false);
    expect(empty.reason).toBe('no readable text');
  });

  it('caps the bytes read at 400KB and cancels the stream early', async () => {
    let cancelled = false;
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024).fill(0x61); // 'a'
    vi.stubGlobal('fetch', async () => new Response(new ReadableStream({
      pull(controller) {
        pulled += 1;
        controller.enqueue(chunk);
      },
      cancel() { cancelled = true; },
    }), { status: 200, headers: { 'Content-Type': 'text/plain' } }));
    const res = await readResearchPage('https://a.test/big', {});
    expect(res.ok).toBe(true);
    expect(res.chars).toBe(MAX_PAGE_CHARS);
    expect(cancelled).toBe(true);
    // Stopped shortly after the 400KB cap (a little read-ahead is fine).
    expect(pulled * chunk.byteLength).toBeLessThan(MAX_PAGE_BYTES + 3 * chunk.byteLength);
  });

  it('times out after 5s', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', (url, init) => new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      }, { once: true });
    }));
    const pending = readResearchPage('https://a.test/slow', {});
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS + 10);
    const res = await pending;
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('timeout');
  });

  it('allows local http pages only with ALLOW_LOCAL_RESEARCH_FETCH=1', async () => {
    vi.stubGlobal('fetch', async (url) => htmlRes('<html><body><p>Local page at ' + url + '</p></body></html>'));
    const res = await readResearchPage('http://127.0.0.1:8787/article', { ALLOW_LOCAL_RESEARCH_FETCH: '1' });
    expect(res.ok).toBe(true);
    expect(res.text).toContain('Local page at http://127.0.0.1:8787/article');
    const blocked = await readResearchPage('http://127.0.0.1:8787/article', {});
    expect(blocked.ok).toBe(false);
  });
});

// --- usage limit ------------------------------------------------------------

describe('claimResearchRun (5 runs per user per 24h)', () => {
  it('allows 5 runs, denies the 6th and reports when the oldest expires', async () => {
    const { db, env } = seededDb();
    const base = 1_000_000_000;
    for (let i = 0; i < RUN_LIMIT; i++) {
      const res = await claimResearchRun(env, 'u1', base + i * 1000);
      expect(res.allowed).toBe(true);
    }
    expect(usageCount(db)).toBe(RUN_LIMIT);
    const denied = await claimResearchRun(env, 'u1', base + 10_000);
    expect(denied.allowed).toBe(false);
    expect(denied.resetAt).toBe(base + USAGE_WINDOW_MS);
    expect(denied.retryAfterSec).toBeGreaterThan(0);
    expect(usageCount(db)).toBe(RUN_LIMIT);

    // 1ms after the oldest run falls out of the 24h window: allowed again.
    const later = await claimResearchRun(env, 'u1', base + USAGE_WINDOW_MS + 1);
    expect(later.allowed).toBe(true);
    // Expired rows were pruned.
    expect(usageCount(db)).toBe(RUN_LIMIT);
  });

  it('ignores old runs, prunes them, and keeps users separate', async () => {
    const { db, env } = seededDb();
    const nowMs = Date.now();
    const old = nowMs - USAGE_WINDOW_MS - 5000;
    const insert = db.prepare('INSERT INTO chat_research_usage (id, user_id, created_at) VALUES (?, ?, ?)');
    for (let i = 0; i < RUN_LIMIT; i++) insert.run('old' + i, 'u1', old + i);
    const res = await claimResearchRun(env, 'u1', nowMs);
    expect(res.allowed).toBe(true);
    expect(usageCount(db, 'u1')).toBe(1);
    expect(usageCount(db, 'u2')).toBe(0);
    for (let i = 0; i < RUN_LIMIT; i++) {
      expect((await claimResearchRun(env, 'u2', nowMs)).allowed).toBe(true);
    }
    expect((await claimResearchRun(env, 'u2', nowMs)).allowed).toBe(false);
  });

  it('formatWaitTime renders hours/minutes/seconds', () => {
    expect(formatWaitTime(1000)).toBe('1s');
    expect(formatWaitTime(60_000)).toBe('1m');
    expect(formatWaitTime(3 * 3600_000 + 12 * 60_000)).toBe('3h 12m');
    expect(formatWaitTime(2 * 3600_000)).toBe('2h');
  });
});

// --- HTTP endpoint ----------------------------------------------------------

describe('POST /api/research — auth, validation, limit', () => {
  it('requires an authenticated user (401) and logs nothing', async () => {
    const { db, env } = await authed();
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const res = await handleResearch(req('POST', '/api/research', null, { question: 'hi' }), env);
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe('Log in to use Deep research.');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(usageCount(db)).toBe(0);

    const badToken = await handleResearch(req('POST', '/api/research', 'nope', { question: 'hi' }), env);
    expect(badToken.status).toBe(401);
  });

  it('rejects bad bodies/methods without consuming the limit', async () => {
    const { db, env } = await authed();
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    expect((await handleResearch(req('GET', '/api/research', 'tok-u1'), env)).status).toBe(405);
    expect((await handleResearch(req('POST', '/api/research', 'tok-u1', 'not json'), env)).status).toBe(400);
    expect((await handleResearch(req('POST', '/api/research', 'tok-u1', { question: '  ' }), env)).status).toBe(400);
    expect((await handleResearch(req('POST', '/api/research', 'tok-u1', { question: 'x'.repeat(MAX_QUESTION_CHARS + 1) }), env)).status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(usageCount(db)).toBe(0);
  });

  it('returns 500 JSON when the gateway is not configured', async () => {
    const { db, env } = await authed();
    env.GATEWAY_TOKEN = '';
    const res = await handleResearch(req('POST', '/api/research', 'tok-u1', { question: 'hi' }), env);
    expect(res.status).toBe(500);
    expect(usageCount(db)).toBe(0);
  });

  it('returns 429 with reset info when the 24h limit is reached', async () => {
    const { db, env } = await authed();
    const insert = db.prepare('INSERT INTO chat_research_usage (id, user_id, created_at) VALUES (?, ?, ?)');
    const nowMs = Date.now();
    for (let i = 0; i < RUN_LIMIT; i++) insert.run('r' + i, 'u1', nowMs - (RUN_LIMIT - i) * 60_000);
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const res = await handleResearch(req('POST', '/api/research', 'tok-u1', { question: 'hi' }), env);
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.error).toContain('Deep research limit reached');
    expect(body.error).toContain('Try again in');
    expect(typeof body.resetAt).toBe('number');
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(usageCount(db, 'u1')).toBe(RUN_LIMIT);
    // Another user is unaffected.
    installFetchMock({});
    const other = await handleResearch(req('POST', '/api/research', 'tok-u2', { question: 'Other user' }), env);
    expect(other.status).toBe(200);
    await other.text();
    expect(usageCount(db, 'u2')).toBe(1);
  });
});

describe('POST /api/research — pipeline', () => {
  it('streams plan → search → read → sources → token → done and saves the turn', async () => {
    const { db, env } = await authed();
    db.exec(`INSERT INTO chat_conversations (id, user_id, title, model, pinned, token_count, created_at, updated_at)
             VALUES ('c1', 'u1', 'New Chat', 'fast', 0, 0, 1, 1)`);
    const report = '## Summary\n\nAlpha and beta [1][2].\n\n## Sources\n[1] Page One - https://a.test/one';
    const { calls } = installFetchMock({
      searchResults: [
        { url: 'https://a.test/one', title: 'Page One' },
        { url: 'https://b.test/two', title: 'Page Two' },
        { url: 'https://a.test/one', title: 'Duplicate' },
      ],
      pages: {
        'https://a.test/one': htmlRes('<html><body><nav>menu</nav><h1>Alpha</h1><p>First fact.</p><script>track()</script></body></html>'),
        'https://b.test/two': htmlRes('<html><head><title>x</title></head><body><p>Second fact.</p></body></html>'),
      },
      report,
    });
    const res = await handleResearch(
      req('POST', '/api/research', 'tok-u1', { question: 'What is alpha?', conversationId: 'c1', history: [{ role: 'user', content: 'earlier' }] }),
      env
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/event-stream');
    const events = parseEvents(await res.text());
    const types = events.map((e) => e.type);

    expect(types[0]).toBe('plan');
    expect(events[0].queries).toEqual(['alpha query', 'beta query', 'gamma query']);
    expect(types[1]).toBe('search');
    expect(events[1]).toEqual({ type: 'search', queries: 3, sources: 2 });
    const readEvents = events.filter((e) => e.type === 'read');
    expect(readEvents).toHaveLength(2);
    expect(readEvents.map((e) => e.url).sort()).toEqual(['https://a.test/one', 'https://b.test/two']);
    expect(readEvents.every((e) => e.ok === true && e.chars > 0)).toBe(true);
    const sourcesEvent = events.find((e) => e.type === 'sources');
    expect(sourcesEvent.sources).toEqual([
      { title: 'Page One', url: 'https://a.test/one' },
      { title: 'Page Two', url: 'https://b.test/two' },
    ]);
    const tokenEvents = events.filter((e) => e.type === 'token');
    expect(tokenEvents.length).toBeGreaterThanOrEqual(1);
    expect(tokenEvents.map((e) => e.delta).join('')).toBe(report);
    expect(types[types.length - 1]).toBe('done');
    // Ordering: plan/search before reads, reads before sources, sources before tokens.
    const firstRead = types.indexOf('read');
    const sourcesIdx = types.indexOf('sources');
    const firstToken = types.indexOf('token');
    expect(types.indexOf('search')).toBeLessThan(firstRead);
    expect(firstRead).toBeLessThan(sourcesIdx);
    expect(sourcesIdx).toBeLessThan(firstToken);
    expect(firstToken).toBeLessThan(types.indexOf('done'));
    expect(types).not.toContain('error');

    // Gateway calls: fast plan (non-stream), smart report (stream).
    expect(calls.gateway).toHaveLength(2);
    expect(calls.gateway[0].model).toBe(PLAN_MODEL);
    expect(calls.gateway[0].stream).toBe(false);
    expect(calls.gateway[1].model).toBe(REPORT_MODEL);
    expect(calls.gateway[1].stream).toBe(true);
    expect(calls.gateway[1].messages.some((m) => m.role === 'user' && m.content === 'earlier')).toBe(true);
    const userMsg = calls.gateway[1].messages[calls.gateway[1].messages.length - 1].content;
    expect(userMsg).toContain('[1] Page One\nURL: https://a.test/one\nAlpha\nFirst fact.');
    expect(userMsg).toContain('[2] Page Two');
    expect(userMsg).not.toContain('track()');
    expect(userMsg).not.toContain('menu');
    // The question itself is only in the synthesis user message.
    expect(userMsg).toContain('Question: What is alpha?');

    // Persisted like a normal reply: user question + assistant report.
    const rows = db.prepare('SELECT role, content FROM chat_messages WHERE conversation_id = ? ORDER BY created_at, id').all('c1');
    expect(rows.map((r) => r.role)).toEqual(['user', 'assistant']);
    expect(rows[0].content).toBe('What is alpha?');
    expect(rows[1].content).toBe(report);
    const convo = db.prepare('SELECT title FROM chat_conversations WHERE id = ?').get('c1');
    expect(convo.title).toContain('What is alpha?');
    expect(usageCount(db)).toBe(1);
  });

  it('falls back to the question when the planner returns invalid JSON', async () => {
    const { env } = await authed();
    const { calls } = installFetchMock({ plan: 'I cannot produce JSON right now, sorry!' });
    const res = await handleResearch(req('POST', '/api/research', 'tok-u1', { question: 'How do tides work?' }), env);
    const events = parseEvents(await res.text());
    expect(events[0]).toEqual({ type: 'plan', queries: ['How do tides work?'] });
    expect(calls.search).toHaveLength(1);
    expect(calls.search[0]).toContain('How%20do%20tides%20work');
    expect(events[events.length - 1].type).toBe('done');
  });

  it('caps sources at 12 and reads at most 6 pages', async () => {
    const { env } = await authed();
    const queries = ['q1', 'q2', 'q3', 'q4', 'q5'];
    const allLinks = [];
    for (let q = 0; q < 3; q++) {
      for (let i = 0; i < 5; i++) {
        const url = `https://s${q * 5 + i}.test/page`;
        allLinks.push({ q, url, title: 'Source ' + (q * 5 + i) });
      }
    }
    const { calls } = installFetchMock({
      plan: JSON.stringify(queries),
      searchResults: (query) => {
        const q = Number(query.replace('q', '')) || 1;
        const idx = (q - 1) * 5;
        return allLinks.slice(idx, idx + 5).map((l) => ({ url: l.url, title: l.title }));
      },
    });
    const res = await handleResearch(req('POST', '/api/research', 'tok-u1', { question: 'Many sources' }), env);
    const events = parseEvents(await res.text());
    const searchEvent = events.find((e) => e.type === 'search');
    expect(searchEvent.sources).toBe(MAX_SOURCES);
    const sourcesEvent = events.find((e) => e.type === 'sources');
    expect(sourcesEvent.sources).toHaveLength(MAX_SOURCES);
    expect(new Set(sourcesEvent.sources.map((s) => s.url)).size).toBe(MAX_SOURCES);
    const reads = events.filter((e) => e.type === 'read');
    expect(reads).toHaveLength(MAX_READ_PAGES);
    expect(reads.map((e) => e.url)).toEqual(allLinks.slice(0, MAX_READ_PAGES).map((l) => l.url));
    expect(calls.pages).toHaveLength(MAX_READ_PAGES);
    // Only the 6 read pages are injected, numbered by their source index.
    const synthesis = calls.gateway.find((g) => g.model === REPORT_MODEL);
    const userMsg = synthesis.messages[synthesis.messages.length - 1].content;
    expect(userMsg).toContain('[1] Source 0');
    expect(userMsg).toContain('[6] Source 5');
    expect(userMsg).not.toContain('[7]');
    expect(events[events.length - 1].type).toBe('done');
  });

  it('reports partial reads (<2 pages) to the model', async () => {
    const { env } = await authed();
    const { calls } = installFetchMock({
      searchResults: [
        { url: 'https://ok.test/a', title: 'Works' },
        { url: 'https://bad.test/b', title: 'Broken' },
      ],
      pages: {
        'https://ok.test/a': htmlRes('<html><body><p>Readable.</p></body></html>'),
        'https://bad.test/b': htmlRes('server error', 500),
      },
    });
    const res = await handleResearch(req('POST', '/api/research', 'tok-u1', { question: 'Partial?' }), env);
    const events = parseEvents(await res.text());
    const reads = events.filter((e) => e.type === 'read');
    expect(reads.find((r) => r.url === 'https://ok.test/a').ok).toBe(true);
    expect(reads.find((r) => r.url === 'https://bad.test/b').ok).toBe(false);
    const users = calls.gateway.find((g) => g.model === REPORT_MODEL).messages;
    const last = users[users.length - 1].content;
    expect(last).toContain('only 1 of 2 source pages could be read');
    expect(last).toContain('[1] Works');
    expect(last).not.toContain('[2] Broken');
    expect(events[events.length - 1].type).toBe('done');
  });

  it('still synthesizes (and says so) when no sources are found', async () => {
    const { env } = await authed();
    const { calls } = installFetchMock({ searchResults: [], report: '## Summary\n\nNo sources found.' });
    const res = await handleResearch(req('POST', '/api/research', 'tok-u1', { question: 'Nothing?' }), env);
    const events = parseEvents(await res.text());
    expect(events.find((e) => e.type === 'search').sources).toBe(0);
    expect(events.filter((e) => e.type === 'read')).toHaveLength(0);
    expect(events.find((e) => e.type === 'sources').sources).toEqual([]);
    const synth = calls.gateway.find((g) => g.model === REPORT_MODEL);
    const last = synth.messages[synth.messages.length - 1].content;
    expect(last).toContain('No source extracts are available');
    expect(last).toContain('only 0 of 0 source pages could be read');
    expect(events.filter((e) => e.type === 'token').map((e) => e.delta).join('')).toBe('## Summary\n\nNo sources found.');
    expect(events[events.length - 1].type).toBe('done');
  });

  it('emits an error event when synthesis fails (usage still counted)', async () => {
    const { db, env } = await authed();
    installFetchMock({ reportStatus: 500 });
    const res = await handleResearch(req('POST', '/api/research', 'tok-u1', { question: 'Will fail' }), env);
    expect(res.status).toBe(200);
    const events = parseEvents(await res.text());
    const errorEvent = events.find((e) => e.type === 'error');
    expect(errorEvent).toBeTruthy();
    expect(errorEvent.message).toContain('could not write the report');
    expect(events.some((e) => e.type === 'done')).toBe(false);
    expect(usageCount(db)).toBe(1);
  });

  it('stops at the 60s budget and emits a timeout error', async () => {
    const { env } = await authed();
    vi.useFakeTimers();
    vi.stubGlobal('fetch', (url, init) => new Promise((_, reject) => {
      const signal = init && init.signal;
      if (signal && signal.aborted) {
        const err = new Error('aborted'); err.name = 'AbortError'; reject(err); return;
      }
      if (signal) signal.addEventListener('abort', () => {
        const err = new Error('aborted'); err.name = 'AbortError'; reject(err);
      }, { once: true });
    }));
    const res = await handleResearch(req('POST', '/api/research', 'tok-u1', { question: 'Slow question' }), env);
    await vi.advanceTimersByTimeAsync(RESEARCH_BUDGET_MS + 50);
    const events = parseEvents(await res.text());
    expect(events.some((e) => e.type === 'error' && e.message.includes('took too long'))).toBe(true);
    expect(events.some((e) => e.type === 'done')).toBe(false);
  });

  it('never logs questions, page contents or URLs', async () => {
    const { env } = await authed();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    installFetchMock({
      searchResults: [{ url: 'https://secret-url.test/private-page', title: 'Secret Title' }],
      pages: {
        'https://secret-url.test/private-page': htmlRes('<html><body><p>SECRET_PAGE_BODY_MARKER</p></body></html>'),
      },
      report: '## Summary\n\nOK [1].',
    });
    const res = await handleResearch(req('POST', '/api/research', 'tok-u1', { question: 'SECRET_QUESTION_MARKER?' }), env);
    await res.text();
    const logged = [...logSpy.mock.calls, ...errSpy.mock.calls, ...warnSpy.mock.calls]
      .map((args) => args.map((a) => String(a)).join(' ')).join('\n');
    expect(logged).not.toContain('SECRET_QUESTION_MARKER');
    expect(logged).not.toContain('SECRET_PAGE_BODY_MARKER');
    expect(logged).not.toContain('secret-url.test');
    expect(logged).not.toContain('alpha query');
  });

  it('is wired through the Worker router with CORS for allowlisted origins', async () => {
    const { env } = await authed();
    installFetchMock({});
    const request = req('POST', '/api/research', 'tok-u1', { question: 'Routed?' });
    request.headers.set('Origin', 'https://chat.uft1.com');
    const res = await worker.fetch(request, env, { waitUntil() {} });
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://chat.uft1.com');
    const events = parseEvents(await res.text());
    expect(events[events.length - 1].type).toBe('done');

    const evil = req('POST', '/api/research', 'tok-u1', { question: 'Routed?' });
    evil.headers.set('Origin', 'https://evil.example');
    const res2 = await worker.fetch(evil, env, { waitUntil() {} });
    expect(res2.headers.get('Access-Control-Allow-Origin')).toBeNull();
    await res2.text();
  });
});

describe('readGatewayDeltas', () => {
  it('collects content deltas and tolerates keep-alives/split chunks', async () => {
    const enc = new TextEncoder();
    const parts = [
      ': keep-alive\n\n',
      'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"Hel',
      'lo "}}]}\n\ndata: {"choices":[{"delta":{"content":"[1]"}}]}\n\n',
      'data: [DONE]\n\n',
    ];
    const stream = new ReadableStream({
      start(c) { for (const p of parts) c.enqueue(enc.encode(p)); c.close(); },
    });
    let out = '';
    await readGatewayDeltas(stream, (delta) => { out += delta; });
    expect(out).toBe('Hello [1]');
  });

  it('throws on an error event in the stream', async () => {
    const enc = new TextEncoder();
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(enc.encode('data: {"error":{"message":"bad"}}\n\n'));
        c.close();
      },
    });
    await expect(readGatewayDeltas(stream, () => {})).rejects.toThrow();
  });
});
