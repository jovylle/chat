// Deep research (item 3.5): `/research <question>` in the composer.
// Guests get a log-in notice. Logged-in users get an assistant bubble with a
// live progress checklist (Planning, Searching n queries, Reading k pages,
// Writing report) fed by the SSE stream from POST /api/research; the
// checklist collapses once report tokens arrive and the Markdown report
// streams in below. The finished reply is saved through the app's normal
// updateActiveConversation path with `sources` (up to 12), so the usual
// Sources row renders and persists. Pure helpers live on
// globalThis.FeatDeepResearch for Node unit tests.
(function () {
  'use strict';

  const MAX_RESEARCH_SOURCES = 12;
  const MAX_READ_PAGES = 6;
  const MAX_TITLE_CHARS = 120;
  const STEP_KEYS = ['plan', 'search', 'read', 'write'];
  const RESEARCH_ICON =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>' +
    '</svg>';

  // --- pure helpers ---------------------------------------------------------

  // `/research <question>` (case-insensitive, leading whitespace ok).
  function parseResearchCommand(text) {
    const raw = typeof text === 'string' ? text.trimStart() : '';
    const match = /^\/research(?=\s|$)([\s\S]*)$/i.exec(raw);
    if (!match) return { matched: false, question: '' };
    return { matched: true, question: match[1].replace(/\s+/g, ' ').trim() };
  }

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

  // Up to 12 http(s) sources, deduped by URL, titles collapsed + capped.
  function sanitizeSources(list) {
    if (!Array.isArray(list)) return [];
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
      if (out.length >= MAX_RESEARCH_SOURCES) break;
    }
    return out;
  }

  // Split an SSE buffer into complete event data strings + the leftover tail.
  // Handles `\r\n` and multi-line `data:` frames; comments/event lines are
  // ignored.
  function parseSseChunk(buffer) {
    const text = String(buffer == null ? '' : buffer).replace(/\r\n/g, '\n');
    const frames = [];
    let rest = text;
    let idx;
    while ((idx = rest.indexOf('\n\n')) !== -1) {
      const block = rest.slice(0, idx);
      rest = rest.slice(idx + 2);
      const dataLines = [];
      for (const line of block.split('\n')) {
        const trimmed = line.trim();
        if (trimmed.startsWith('data:')) dataLines.push(trimmed.slice(5).trim());
      }
      if (dataLines.length) frames.push(dataLines.join('\n'));
    }
    return { frames, rest };
  }

  function num(value) {
    return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  }

  // Parse one `data:` payload into a known research event, or null.
  function parseResearchEvent(frame) {
    if (typeof frame !== 'string' || !frame) return null;
    let data;
    try { data = JSON.parse(frame); } catch (e) { return null; }
    if (!data || typeof data !== 'object' || typeof data.type !== 'string') return null;
    switch (data.type) {
      case 'plan':
        return {
          type: 'plan',
          queries: Array.isArray(data.queries)
            ? data.queries.filter((q) => typeof q === 'string' && q.trim()).map((q) => q.trim()).slice(0, 5)
            : [],
        };
      case 'search':
        return { type: 'search', queries: num(data.queries), sources: num(data.sources) };
      case 'read':
        return {
          type: 'read',
          url: typeof data.url === 'string' ? data.url : '',
          ok: data.ok === true,
          chars: num(data.chars),
        };
      case 'token':
        return { type: 'token', delta: typeof data.delta === 'string' ? data.delta : '' };
      case 'sources':
        return { type: 'sources', sources: sanitizeSources(data.sources) };
      case 'done':
        return { type: 'done' };
      case 'error':
        return {
          type: 'error',
          message: typeof data.message === 'string' && data.message ? data.message : 'Deep research failed.',
        };
      default:
        return null;
    }
  }

  function createInitialState() {
    return {
      queries: null,
      search: null,
      reads: { done: 0, ok: 0, failed: 0, total: 0 },
      writing: false,
      done: false,
      error: null,
    };
  }

  // Reducer: apply one stream event to the progress state.
  function applyResearchEvent(state, event) {
    const base = state || createInitialState();
    const next = {
      queries: base.queries,
      search: base.search,
      reads: { ...(base.reads || { done: 0, ok: 0, failed: 0, total: 0 }) },
      writing: !!base.writing,
      done: !!base.done,
      error: base.error || null,
    };
    if (!event || typeof event !== 'object') return next;
    switch (event.type) {
      case 'plan':
        next.queries = Array.isArray(event.queries)
          ? event.queries.filter((q) => typeof q === 'string' && q.trim())
          : [];
        break;
      case 'search': {
        const queries = Number.isFinite(event.queries)
          ? Math.max(0, Math.floor(event.queries))
          : (next.queries ? next.queries.length : 0);
        const sources = Number.isFinite(event.sources)
          ? Math.min(MAX_RESEARCH_SOURCES, Math.max(0, Math.floor(event.sources)))
          : 0;
        next.search = { queries, sources };
        next.reads.total = Math.min(MAX_READ_PAGES, sources);
        break;
      }
      case 'read':
        next.reads.done += 1;
        if (event.ok) next.reads.ok += 1;
        else next.reads.failed += 1;
        if (next.reads.done > next.reads.total) next.reads.total = next.reads.done;
        break;
      case 'token':
        if (typeof event.delta === 'string' && event.delta) next.writing = true;
        break;
      case 'done':
        next.done = true;
        next.writing = false;
        break;
      case 'error':
        next.error = typeof event.message === 'string' && event.message
          ? event.message
          : 'Deep research failed.';
        next.writing = false;
        break;
      default:
        break;
    }
    return next;
  }

  // Derive the checklist labels/statuses and the collapsed summary from state.
  function progressView(state) {
    const s = state || createInitialState();
    const reads = s.reads || { done: 0, ok: 0, failed: 0, total: 0 };
    const planKnown = Array.isArray(s.queries);
    const queryCount = planKnown ? s.queries.length : 0;
    const search = s.search || null;
    const sourceCount = search ? search.sources : 0;
    const readTotal = Math.max(reads.total || 0, reads.done || 0);
    const pageWord = (n) => (n === 1 ? 'page' : 'pages');
    const queryWord = (n) => (n === 1 ? 'query' : 'queries');
    const steps = [];

    // Planning
    let planStatus = 'active';
    if (planKnown) planStatus = 'done';
    else if (s.error) planStatus = 'failed';
    steps.push({ key: 'plan', status: planStatus, label: 'Planning' });

    // Searching n queries
    let searchStatus = 'pending';
    let searchLabel = 'Searching';
    if (planKnown) {
      const n = search ? (search.queries || queryCount) : queryCount;
      searchLabel = 'Searching ' + n + ' ' + queryWord(n);
      searchStatus = search ? 'done' : 'active';
      if (s.error && !search) searchStatus = 'failed';
    }
    steps.push({ key: 'search', status: searchStatus, label: searchLabel });

    // Reading k pages
    let readStatus = 'pending';
    let readLabel = 'Reading pages';
    if (search) {
      if (sourceCount === 0) {
        readStatus = 'skipped';
        readLabel = 'Reading pages';
      } else if (reads.done < readTotal) {
        readStatus = s.error ? 'failed' : 'active';
        readLabel = reads.done > 0
          ? 'Reading ' + reads.done + ' of ' + readTotal + ' ' + pageWord(readTotal)
          : 'Reading ' + readTotal + ' ' + pageWord(readTotal);
      } else {
        readStatus = 'done';
        readLabel = 'Reading ' + reads.ok + ' of ' + readTotal + ' ' + pageWord(readTotal);
      }
    }
    steps.push({ key: 'read', status: readStatus, label: readLabel });

    // Writing report
    let writeStatus = 'pending';
    if (s.done) writeStatus = 'done';
    else if (s.writing) writeStatus = s.error ? 'failed' : 'active';
    else if (s.error && search && (sourceCount === 0 || reads.done >= readTotal)) writeStatus = 'failed';
    steps.push({ key: 'write', status: writeStatus, label: 'Writing report' });

    const parts = [];
    if (planKnown) parts.push(queryCount + ' ' + queryWord(queryCount));
    if (search) parts.push(sourceCount + (sourceCount === 1 ? ' source' : ' sources'));
    if (readTotal) parts.push(reads.ok + ' of ' + readTotal + ' pages read');
    return {
      summary: 'Deep research' + (parts.length ? ' · ' + parts.join(' · ') : ''),
      steps,
    };
  }

  const pure = {
    MAX_RESEARCH_SOURCES,
    MAX_READ_PAGES,
    MAX_TITLE_CHARS,
    parseResearchCommand,
    parseSseChunk,
    parseResearchEvent,
    sanitizeSources,
    domainOf,
    createInitialState,
    applyResearchEvent,
    progressView,
  };

  globalThis.FeatDeepResearch = { ...pure };

  if (typeof document === 'undefined') return;

  // --- DOM / browser only ---------------------------------------------------

  function isLoggedIn() {
    return typeof authState !== 'undefined' && !!authState && !!authState.user;
  }

  function showLoginNotice() {
    if (typeof showToast !== 'function') return;
    showToast('Log in to use Deep research.', 'error', {
      actionLabel: 'Log in',
      actionHandler: () => {
        const btn = document.getElementById('account-btn');
        if (btn) btn.click();
      },
      duration: 8000,
    });
  }

  function isBusy() {
    return document.body.classList.contains('chat-loading') ||
      document.getElementById('send-button')?.getAttribute('aria-busy') === 'true';
  }

  function statusMessage(status, data) {
    const server = data && typeof data.error === 'string' ? data.error : '';
    if (status === 401) return server || 'Log in to use Deep research.';
    if (status === 429) return server || 'Deep research limit reached. Please try again later.';
    if (status === 400) return server || 'Invalid research request.';
    return server || 'Deep research failed. Please try again.';
  }

  function historyForRequest() {
    let messages = [];
    if (typeof getActiveConversationHistory === 'function') {
      messages = getActiveConversationHistory() || [];
    }
    return messages
      .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
      .slice(-4)
      .map((m) => ({ role: m.role, content: m.content }));
  }

  // Called at the top of sendMessageHandler. Returns true when the input was
  // a /research command (handled here instead of POST /api/chat).
  function tryHandleSend() {
    const input = document.getElementById('user-input');
    if (!input) return false;
    const parsed = parseResearchCommand(input.value);
    if (!parsed.matched) return false;
    if (!parsed.question) {
      showToast('Type a question after /research, e.g. /research best hiking trails near Manila.', 'error');
      return true;
    }
    if (!isLoggedIn()) {
      showLoginNotice();
      return true; // keep the typed command so it can be sent after logging in
    }
    if (isBusy()) return true;
    startResearch(parsed.question);
    return true;
  }

  function startResearch(question) {
    const input = document.getElementById('user-input');
    const history = historyForRequest();
    const conversationId = typeof activeConversationId !== 'undefined' ? activeConversationId : null;
    const placeholder = typeof getPlaceholder === 'function' ? getPlaceholder() : null;
    if (placeholder) placeholder.style.display = 'none';
    addUserMessage(question, false);
    if (input) input.value = '';
    if (typeof updateCharCounter === 'function') updateCharCounter();
    if (typeof resizeInput === 'function') resizeInput();
    if (typeof setDraftForActiveConversation === 'function') setDraftForActiveConversation('');
    const loadingMessageId = addLoadingMessage();
    setSendLoading(true);
    runResearch({ question, history, conversationId, loadingMessageId });
  }

  function buildProgress() {
    const el = document.createElement('div');
    el.className = 'dr-progress';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    el.setAttribute('aria-label', 'Deep research progress');

    const summary = document.createElement('div');
    summary.className = 'dr-progress-summary';
    const icon = document.createElement('span');
    icon.className = 'dr-progress-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = RESEARCH_ICON;
    const summaryText = document.createElement('span');
    summaryText.className = 'dr-progress-summary-text';
    summary.append(icon, summaryText);

    const list = document.createElement('ol');
    list.className = 'dr-steps';
    const rows = {};
    STEP_KEYS.forEach((key) => {
      const li = document.createElement('li');
      li.className = 'dr-step dr-step-pending';
      li.dataset.step = key;
      const stepIcon = document.createElement('span');
      stepIcon.className = 'dr-step-icon';
      stepIcon.setAttribute('aria-hidden', 'true');
      const label = document.createElement('span');
      label.className = 'dr-step-label';
      li.append(stepIcon, label);
      list.appendChild(li);
      rows[key] = { li, icon: stepIcon, label };
    });
    el.append(summary, list);

    return {
      el,
      collapse() {
        el.classList.add('collapsed');
      },
      update(state) {
        const view = progressView(state);
        summaryText.textContent = view.summary;
        summaryText.title = view.summary;
        for (const step of view.steps) {
          const row = rows[step.key];
          if (!row) continue;
          row.li.className = 'dr-step dr-step-' + step.status;
          row.label.textContent = step.label;
          row.icon.textContent = step.status === 'done' ? '✓'
            : step.status === 'failed' ? '!'
              : step.status === 'skipped' ? '–' : '';
        }
      },
    };
  }

  function showBubbleNote(aiContent, message, className) {
    aiContent.innerHTML = '';
    const box = document.createElement('div');
    box.className = className || 'dr-note';
    box.setAttribute('role', 'alert');
    box.textContent = message;
    aiContent.appendChild(box);
  }

  async function runResearch({ question, history, conversationId, loadingMessageId }) {
    const loadingEl = document.getElementById(loadingMessageId);
    if (!loadingEl) return;
    loadingEl.classList.remove('loading-yet');
    loadingEl.classList.add('ai-message', 'dr-message');
    loadingEl.innerHTML = '';

    const aiContent = document.createElement('div');
    aiContent.className = 'ai-message-content';
    const progress = buildProgress();
    aiContent.appendChild(progress.el);
    loadingEl.appendChild(aiContent);

    let state = createInitialState();
    let fullText = '';
    let sources = [];
    let contentDiv = null;
    let renderTimer = null;
    let streamError = null;
    let networkError = null;
    let stopped = false;
    progress.update(state);

    const controller = new AbortController();
    currentAbortController = controller;

    const ensureContent = () => {
      if (contentDiv) return contentDiv;
      progress.collapse();
      contentDiv = document.createElement('div');
      contentDiv.className = 'dr-report';
      aiContent.appendChild(contentDiv);
      return contentDiv;
    };
    const renderNow = () => {
      if (!contentDiv) return;
      contentDiv.innerHTML = marked.parse(fullText);
      if (typeof scrollToBottom === 'function') scrollToBottom();
    };
    const scheduleRender = () => {
      if (renderTimer) return;
      renderTimer = setTimeout(() => { renderTimer = null; renderNow(); }, 60);
    };
    const handleEvent = (event) => {
      if (!event) return;
      state = applyResearchEvent(state, event);
      progress.update(state);
      if (event.type === 'sources') {
        sources = event.sources;
      } else if (event.type === 'token') {
        if (!event.delta) return;
        ensureContent();
        fullText += event.delta;
        scheduleRender();
      } else if (event.type === 'error') {
        streamError = event.message;
      }
    };

    try {
      const response = await fetch('/api/research', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question, history, conversationId }),
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        const data = await response.json().catch(() => ({}));
        networkError = statusMessage(response.status, data);
      } else {
        await loadMarked();
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let reading = true;
        while (reading) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const parsed = parseSseChunk(buffer);
          buffer = parsed.rest;
          for (const frame of parsed.frames) {
            handleEvent(parseResearchEvent(frame));
            if (streamError) { reading = false; break; }
          }
        }
        if (streamError) {
          try { await reader.cancel(); } catch (e) { /* closed */ }
        } else {
          // Flush a trailing frame that arrived without its blank-line end.
          const tail = parseSseChunk(buffer + '\n\n');
          for (const frame of tail.frames) handleEvent(parseResearchEvent(frame));
        }
      }
    } catch (error) {
      if (error && error.name === 'AbortError') stopped = true;
      else networkError = 'Connection error. Please try again.';
    }

    if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }

    if (!fullText) {
      if (stopped) {
        showBubbleNote(aiContent, 'Research stopped.', 'dr-note');
      } else {
        const message = networkError || streamError || 'Deep research returned no report. Please try again.';
        showBubbleNote(aiContent, message, 'dr-note dr-note-error');
        if (typeof showToast === 'function') showToast(message, 'error');
      }
    } else {
      renderNow();
      const timestamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      aiContent.appendChild(createAiMessageFooter(timestamp, true, contentDiv.textContent || ''));
      aiContent.appendChild(createQuickReplies());
      if (typeof Prism !== 'undefined') {
        installCodeCopyButtons(contentDiv);
        contentDiv.querySelectorAll('pre code').forEach((el) => Prism.highlightElement(el));
      }
      updateActiveConversation(question, fullText, {
        sources,
        maxSources: MAX_RESEARCH_SOURCES,
        stopped: stopped || !!streamError,
      });
      if (streamError && typeof showToast === 'function') showToast(streamError, 'error');
    }

    setSendLoading(false);
    if (typeof updateCharCounter === 'function') updateCharCounter();
    if (typeof scrollToBottom === 'function') scrollToBottom();
  }

  Object.assign(globalThis.FeatDeepResearch, { tryHandleSend });
})();
