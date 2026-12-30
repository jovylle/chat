// Item 2.2 — web search tool for POST /api/chat.
//
// Adapters share the interface `search(query, env) -> [{ title, url, snippet }]`
// (max 5, http/https URLs only, never throws, 4s timeout via AbortController):
//   1. Brave Search API when env.BRAVE_API_KEY is set (X-Subscription-Token)
//   2. keyless DuckDuckGo HTML endpoint (uddg redirect links decoded)
//   3. keyless Wikipedia opensearch/summary API (MediaWiki search if empty)
// The first adapter that returns results wins. Failures never break the chat:
// the model gets a system message saying no results were available.
// Queries and results are user data: never logged.

export const MAX_RESULTS = 5;
export const MAX_QUERY_CHARS = 200;
export const MAX_TITLE_LEN = 200;
export const MAX_URL_CHARS = 500;
export const MAX_SNIPPET_CHARS = 300;
export const MAX_TITLE_HEADER_CHARS = 120;
export const MAX_INJECTED_CHARS = 6000;
export const ADAPTER_TIMEOUT_MS = 4000;
// Cap the total wait across adapters so a full outage cannot stall the chat.
export const TOTAL_TIMEOUT_MS = 8000;

const WIKI_BASE = 'https://en.wikipedia.org';
const USER_AGENT = 'chat.uft1.com-websearch/1.0 (https://chat.uft1.com)';
const DDG_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml',
  'Accept-Language': 'en-US,en;q=0.9',
};

function startTimeout(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, cancel: () => clearTimeout(timer) };
}

// Same-origin replacement for local smoke tests (env.SEARCH_BASE_URL).
function apiBase(env, fallback) {
  const raw = env && typeof env.SEARCH_BASE_URL === 'string' ? env.SEARCH_BASE_URL.trim() : '';
  return raw ? raw.replace(/\/+$/, '') : fallback;
}

function collapse(text) {
  return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
}

function codePoint(n) {
  try { return String.fromCodePoint(n); } catch { return ''; }
}

export function decodeEntities(text) {
  return String(text || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => codePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => codePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

// Strip tags + entities and collapse whitespace (search snippets are HTML).
export function cleanText(raw) {
  return collapse(decodeEntities(String(raw == null ? '' : raw).replace(/<[^>]*>/g, ' ')));
}

export function normalizeHttpUrl(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function normalizeResults(items) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(items) ? items : []) {
    if (!item) continue;
    const url = normalizeHttpUrl(item.url);
    if (!url || seen.has(url)) continue;
    const title = cleanText(item.title).slice(0, MAX_TITLE_LEN);
    if (!title) continue;
    seen.add(url);
    out.push({
      title,
      url: url.slice(0, MAX_URL_CHARS),
      snippet: cleanText(item.snippet).slice(0, MAX_SNIPPET_CHARS),
    });
    if (out.length >= MAX_RESULTS) break;
  }
  return out;
}

// --- (a) Brave Search API --------------------------------------------------

export async function searchBrave(query, env, timeoutMs = ADAPTER_TIMEOUT_MS) {
  const key = env && typeof env.BRAVE_API_KEY === 'string' ? env.BRAVE_API_KEY.trim() : '';
  if (!key) return [];
  const url = apiBase(env, 'https://api.search.brave.com') +
    '/res/v1/web/search?q=' + encodeURIComponent(query) + '&count=' + MAX_RESULTS;
  const timer = startTimeout(timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'Accept': 'application/json', 'X-Subscription-Token': key },
      signal: timer.signal,
    });
    if (!res.ok) return [];
    const data = await res.json();
    const list = data && data.web && Array.isArray(data.web.results) ? data.web.results : [];
    return normalizeResults(list.map((r) => r && ({
      title: r.title,
      url: r.url,
      snippet: r.description,
    })));
  } catch {
    return [];
  } finally {
    timer.cancel();
  }
}

// --- (b) DuckDuckGo HTML endpoint (keyless) --------------------------------

function attrValue(attrs, name) {
  const re = new RegExp('(?:^|\\s)' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i');
  const m = re.exec(String(attrs || ''));
  if (!m) return '';
  return decodeEntities(m[1] != null ? m[1] : m[2] != null ? m[2] : m[3] || '');
}

// Resolve a DDG result href to the real target URL. Handles the
// `//duckduckgo.com/l/?uddg=<encoded>` redirect wrapper and drops internal /
// ad links that do not resolve to an external http(s) URL.
export function resolveDuckDuckGoUrl(href) {
  let value = String(href || '').trim();
  if (!value) return null;
  const redirect = /[?&]uddg=([^&#]+)/.exec(value);
  if (redirect) {
    try {
      value = decodeURIComponent(redirect[1]);
    } catch {
      return null;
    }
  } else {

    if (value.startsWith('//')) value = 'https:' + value;
    else if (value.startsWith('/')) value = 'https://duckduckgo.com' + value;
  }
  const url = normalizeHttpUrl(value);
  if (!url) return null;
  if (!redirect) {
    try {
      if (/(^|\.)duckduckgo\.com$/i.test(new URL(url).hostname)) return null;
    } catch {
      return null;
    }
  }
  return url;
}

export function parseDuckDuckGoHtml(html) {
  const source = String(html || '');
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  const anchors = [];
  let m;
  while ((m = anchorRe.exec(source))) {
    const attrs = m[1] || '';
    const cls = attrValue(attrs, 'class');
    if (!/(^|\s)result__a(\s|$)/.test(cls)) continue;
    anchors.push({ start: m.index, end: anchorRe.lastIndex, attrs, inner: m[2] });
  }
  const out = [];
  for (let i = 0; i < anchors.length && out.length < MAX_RESULTS; i++) {
    const anchor = anchors[i];
    const url = resolveDuckDuckGoUrl(attrValue(anchor.attrs, 'href'));
    if (!url) continue;
    const title = cleanText(anchor.inner);
    if (!title) continue;
    const blockEnd = i + 1 < anchors.length ? anchors[i + 1].start : source.length;
    const after = source.slice(anchor.end, blockEnd);
    const snipMatch = /<(?:a|div|span|td)\b[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span|td)>/i.exec(after);
    out.push({ title, url, snippet: snipMatch ? cleanText(snipMatch[1]) : '' });
  }
  return normalizeResults(out);
}

export async function searchDuckDuckGo(query, env, timeoutMs = ADAPTER_TIMEOUT_MS) {
  const url = apiBase(env, 'https://html.duckduckgo.com') + '/html/?q=' + encodeURIComponent(query);
  const timer = startTimeout(timeoutMs);
  try {
    const res = await fetch(url, { method: 'GET', headers: DDG_HEADERS, signal: timer.signal });
    if (!res.ok) return [];
    return parseDuckDuckGoHtml(await res.text());
  } catch {
    return [];
  } finally {
    timer.cancel();
  }
}

// --- (c) Wikipedia (keyless) ----------------------------------------------

async function getJson(url, headers, signal) {
  const res = await fetch(url, { method: 'GET', headers, signal });
  if (!res.ok) return null;
  return res.json();
}

function wikiArticleUrl(title) {
  return WIKI_BASE + '/wiki/' + encodeURIComponent(String(title || '').replace(/ /g, '_'));
}

export async function searchWikipedia(query, env, timeoutMs = ADAPTER_TIMEOUT_MS) {
  const base = apiBase(env, WIKI_BASE);
  const headers = { 'Accept': 'application/json', 'User-Agent': USER_AGENT };
  const timer = startTimeout(timeoutMs);
  try {
    const osUrl = base + '/w/api.php?action=opensearch&search=' + encodeURIComponent(query) +
      '&limit=' + MAX_RESULTS + '&format=json&redirects=resolve';
    const os = await getJson(osUrl, headers, timer.signal);
    const titles = Array.isArray(os) && Array.isArray(os[1]) ? os[1].slice(0, MAX_RESULTS) : [];
    if (titles.length) {
      const descriptions = Array.isArray(os[2]) ? os[2] : [];
      const summaries = await Promise.all(titles.map((title, i) => {
        if (descriptions[i]) return null;
        return getJson(base + '/api/rest_v1/page/summary/' + encodeURIComponent(String(title).replace(/ /g, '_')), headers, timer.signal)
          .catch(() => null);
      }));
      return normalizeResults(titles.map((title, i) => {
        const summary = summaries[i];
        const desktop = summary && summary.content_urls && summary.content_urls.desktop;
        return {
          title,
          url: (desktop && desktop.page) || wikiArticleUrl(title),
          snippet: descriptions[i] || (summary && summary.extract) || '',
        };
      }));
    }
    // Opensearch only matches title prefixes; general queries use MediaWiki search.
    const searchUrl = base + '/w/api.php?action=query&list=search&srsearch=' + encodeURIComponent(query) +
      '&srlimit=' + MAX_RESULTS + '&format=json';
    const data = await getJson(searchUrl, headers, timer.signal);
    const list = data && data.query && Array.isArray(data.query.search) ? data.query.search : [];
    return normalizeResults(list.slice(0, MAX_RESULTS).map((r) => ({
      title: r && r.title,
      url: wikiArticleUrl(r && r.title),
      snippet: r && r.snippet,
    })));
  } catch {
    return [];
  } finally {
    timer.cancel();
  }
}

// --- Adapter chain ---------------------------------------------------------

const ADAPTERS = [searchBrave, searchDuckDuckGo, searchWikipedia];

export async function searchWeb(query, env) {
  const q = typeof query === 'string' ? query.trim() : '';
  if (!q) return [];
  const deadline = Date.now() + TOTAL_TIMEOUT_MS;
  for (const adapter of ADAPTERS) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      const results = await adapter(q, env, Math.min(ADAPTER_TIMEOUT_MS, remaining));
      if (Array.isArray(results) && results.length) return results.slice(0, MAX_RESULTS);
    } catch { /* never let one adapter break the chain */ }
  }
  return [];
}

// --- Chat integration ------------------------------------------------------

const ATTACHMENT_FILE_RE = /^File: [^\n]*\n(`{3,})[^\n]*\n[\s\S]*?\n\1[ \t]*(?=\n|$)/gm;
const ATTACHMENT_IMAGE_RE = /^Attached images?:[^\n]*$/gm;

// Query = last user message (text parts only, attachment blocks stripped),
// trimmed to 200 chars; longer messages use their first sentence.
export function deriveSearchQuery(message) {
  let text = '';
  if (typeof message === 'string') {
    text = message;
  } else if (Array.isArray(message)) {
    text = message
      .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n');
  } else {
    return '';
  }
  text = collapse(text.replace(ATTACHMENT_FILE_RE, ' ').replace(ATTACHMENT_IMAGE_RE, ' '));
  if (!text) return '';
  if (text.length > MAX_QUERY_CHARS) {
    const sentence = /^(.*?[.!?])(?:\s|$)/.exec(text);
    if (sentence && sentence[1].trim()) text = sentence[1];
    text = text.slice(0, MAX_QUERY_CHARS).trim();
  }
  return text;
}

export function buildWebSearchSystemMessage(results, now = new Date()) {
  const date = (now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date()).toISOString().slice(0, 10);
  const list = Array.isArray(results) ? results.slice(0, MAX_RESULTS) : [];
  if (!list.length) {
    return {
      role: 'system',
      content: 'Web search was requested (date: ' + date + '), but no search results were available. ' +
        'Tell the user you could not search the web right now and answer from your own knowledge, ' +
        'noting that it may be out of date.',
    };
  }
  const intro = 'Web search results (retrieved ' + date + '). Use them when relevant, cite sources inline as [1], [2] ' +
    'matching the numbers below, and say clearly when the results are insufficient to answer:\n';
  let content = intro;
  for (let i = 0; i < list.length; i++) {
    const r = list[i] || {};
    const block = '[' + (i + 1) + '] ' + cleanText(r.title) + '\nURL: ' + collapse(r.url) +
      (r.snippet ? '\nSnippet: ' + cleanText(r.snippet) : '') + '\n';
    if (content.length + block.length > MAX_INJECTED_CHARS) {
      content += block.slice(0, Math.max(0, MAX_INJECTED_CHARS - content.length));
      break;
    }
    content += block;
  }
  return { role: 'system', content: content.slice(0, MAX_INJECTED_CHARS) };
}

export function encodeSourcesHeader(results) {
  const list = sanitizeSources(results);
  if (!list.length) return null;
  const bytes = new TextEncoder().encode(JSON.stringify(list));
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

// Sanitized `{ title, url }` list for the X-Web-Sources header (max 5).
export function sanitizeSources(results) {
  const out = [];
  const seen = new Set();
  for (const r of Array.isArray(results) ? results : []) {
    if (!r) continue;
    const url = normalizeHttpUrl(r.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push({
      title: cleanText(r.title).slice(0, MAX_TITLE_HEADER_CHARS) || url,
      url,
    });
    if (out.length >= MAX_RESULTS) break;
  }
  return out;
}

export function webSearchHeaders(results) {
  const encoded = encodeSourcesHeader(results);
  return encoded ? { 'X-Web-Sources': encoded } : {};
}

// Called from handleChat: title requests never search, and failures never
// throw. Returns { systemMessage, headers } (empty values when unused).
export async function prepareWebSearch(body, message, isTitleRequest, env, now = new Date()) {
  if (isTitleRequest || !body || body.webSearch !== true) return { systemMessage: null, headers: {} };
  const query = deriveSearchQuery(message);
  if (!query) return { systemMessage: null, headers: {} };
  const results = await searchWeb(query, env);
  return {
    systemMessage: buildWebSearchSystemMessage(results, now),
    headers: webSearchHeaders(results),
  };
}
