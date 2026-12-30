// Web search toggle + Sources row (item 2.2).
// The globe button in the composer sets `webSearch: true` on /api/chat; the
// Worker searches and returns the cited sources in the X-Web-Sources header
// (base64 JSON). Sources live on the local assistant message only (`sources`)
// and render as domain chips under the reply. Pure helpers are exposed on
// globalThis.FeatWebSearch for Node unit tests.
(function () {
  'use strict';

  const STORAGE_KEY = 'quickgpt_web_search_enabled';
  const HEADER_NAME = 'X-Web-Sources';
  const MAX_SOURCES = 5;
  // Stored message sources can go up to 12 (Deep research replies); web search
  // itself stays capped at MAX_SOURCES.
  const MESSAGE_SOURCES_MAX = 12;
  const MAX_TITLE_CHARS = 120;

  function normalizeHttpUrl(raw) {
    if (typeof raw !== 'string') return null;
    const value = raw.trim();
    if (!value) return null;
    try {
      const url = new URL(value);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
      return url.href;
    } catch (e) {
      return null;
    }
  }

  function domainOf(url) {
    try {
      return new URL(url).hostname.replace(/^www\./i, '');
    } catch (e) {
      return '';
    }
  }

  // Accepts stored/decoded sources: keeps http/https only, dedupes by URL,
  // caps at `max` items (default 5, at most 12) and 120 chars per title.
  function sanitizeSources(list, max = MAX_SOURCES) {
    if (!Array.isArray(list)) return [];
    const n = Number(max);
    const limit = Number.isFinite(n) ? Math.max(1, Math.min(MESSAGE_SOURCES_MAX, Math.floor(n))) : MAX_SOURCES;
    const out = [];
    const seen = new Set();
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const url = normalizeHttpUrl(item.url);
      if (!url || seen.has(url)) continue;
      const title = typeof item.title === 'string'
        ? item.title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_CHARS)
        : '';
      seen.add(url);
      out.push({ title: title || domainOf(url) || url, url });
      if (out.length >= limit) break;
    }
    return out;
  }

  function decodeSourcesHeader(value) {
    if (typeof value !== 'string' || !value.trim()) return [];
    try {
      const binary = atob(value.trim());
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const parsed = JSON.parse(new TextDecoder().decode(bytes));
      return sanitizeSources(parsed);
    } catch (e) {
      return [];
    }
  }

  // The `webSearch` field for POST /api/chat: only present when the toggle is on.
  function chatPayload(enabled) {
    return enabled ? { webSearch: true } : {};
  }

  // Store sources on the saved assistant message (meta.sources), clearing old ones.
  function applyMeta(msg, meta) {
    if (!msg) return msg;
    const limit = meta && Number.isInteger(meta.maxSources) ? meta.maxSources : MAX_SOURCES;
    const sources = meta && Array.isArray(meta.sources) ? sanitizeSources(meta.sources, limit) : [];
    if (sources.length) msg.sources = sources;
    else delete msg.sources;
    return msg;
  }

  // pullAll() replaces local messages with the server copy (which has no
  // sources): keep local sources when the assistant content still matches.
  function mergeSyncedMessages(prevConvo, serverMessages) {
    const local = prevConvo && Array.isArray(prevConvo.messages) ? prevConvo.messages : null;
    if (!local || !Array.isArray(serverMessages) || local.length !== serverMessages.length) return serverMessages;
    for (let i = 0; i < serverMessages.length; i++) {
      const l = local[i];
      const s = serverMessages[i];
      if (l && s && l.role === 'assistant' && s.role === 'assistant' &&
          typeof l.content === 'string' && l.content === s.content &&
          Array.isArray(l.sources) && l.sources.length) {
        s.sources = sanitizeSources(l.sources, MESSAGE_SOURCES_MAX);
      }
    }
    return serverMessages;
  }

  globalThis.FeatWebSearch = {
    STORAGE_KEY,
    HEADER_NAME,
    MAX_SOURCES,
    MESSAGE_SOURCES_MAX,
    MAX_TITLE_CHARS,
    sanitizeSources,
    decodeSourcesHeader,
    domainOf,
    chatPayload,
    applyMeta,
    mergeSyncedMessages,
  };

  if (typeof document === 'undefined') return;

  const GLOBE_ICON =
    '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<circle cx="12" cy="12" r="10"/>' +
      '<line x1="2" y1="12" x2="22" y2="12"/>' +
      '<path d="M12 2a15.3 15.3 0 0 0-4 10 15.3 15.3 0 0 0 4 10 15.3 15.3 0 0 0 4-10 15.3 15.3 0 0 0-4-10z"/>' +
    '</svg>';

  let enabled = false;
  try {
    enabled = localStorage.getItem(STORAGE_KEY) === '1';
  } catch (e) {
    enabled = false;
  }

  function saveEnabled() {
    try {
      localStorage.setItem(STORAGE_KEY, enabled ? '1' : '0');
    } catch (e) { /* storage blocked: keep in-memory state */ }
  }

  const container = document.querySelector('.input-container');
  if (container && document.getElementById('user-input')) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'web-search-btn';
    btn.className = 'web-search-btn';
    btn.title = 'Search the web';
    btn.setAttribute('aria-label', 'Search the web');

    function paint() {
      btn.classList.toggle('active', enabled);
      btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
      btn.title = 'Search the web';
    }

    btn.innerHTML = GLOBE_ICON;
    paint();
    btn.addEventListener('click', () => {
      enabled = !enabled;
      saveEnabled();
      paint();
      // Keep the textarea focused so typing continues after toggling.
      const input = document.getElementById('user-input');
      if (input) input.focus();
    });
    const sendBtn = document.getElementById('send-button');
    if (sendBtn && sendBtn.parentNode === container) container.insertBefore(btn, sendBtn);
    else container.appendChild(btn);
  }

  function getChatPayload() {
    return chatPayload(enabled);
  }

  function readSources(response) {
    try {
      return decodeSourcesHeader(response && response.headers ? response.headers.get(HEADER_NAME) : null);
    } catch (e) {
      return [];
    }
  }

  // Render (or clear) the Sources row under an assistant reply from `_msg`.
  function sync(aiMsgEl) {
    if (!aiMsgEl || !aiMsgEl.classList || !aiMsgEl.classList.contains('ai-message')) return;
    const wrap = aiMsgEl.querySelector('.ai-message-content');
    if (!wrap) return;
    const old = wrap.querySelector('.web-sources');
    if (old) old.remove();
    const msg = aiMsgEl._msg;
    const sources = msg && Array.isArray(msg.sources) ? sanitizeSources(msg.sources, MESSAGE_SOURCES_MAX) : [];
    if (!sources.length) return;

    const row = document.createElement('div');
    row.className = 'web-sources';
    row.setAttribute('aria-label', 'Sources');
    const label = document.createElement('span');
    label.className = 'web-sources-label';
    label.textContent = 'Sources';
    row.appendChild(label);
    sources.forEach((src, i) => {
      const chip = document.createElement('a');
      chip.className = 'web-source-chip';
      chip.href = src.url;
      chip.target = '_blank';
      chip.rel = 'noopener noreferrer';
      chip.title = src.title || src.url;
      const num = document.createElement('span');
      num.className = 'web-source-num';
      num.textContent = String(i + 1);
      const dom = document.createElement('span');
      dom.className = 'web-source-domain';
      dom.textContent = domainOf(src.url) || src.url;
      chip.append(num, dom);
      row.appendChild(chip);
    });
    const footer = wrap.querySelector('.ai-message-footer');
    if (footer) wrap.insertBefore(row, footer);
    else wrap.appendChild(row);
  }

  Object.assign(globalThis.FeatWebSearch, { getChatPayload, readSources, sync });
})();
