// Auto-generated conversation titles (item 1.10). After the first assistant
// reply completes, ask the fast model for a 3-6 word title through the existing
// /api/chat endpoint (purpose: 'title'). Never blocks the reply or the input,
// never overwrites a manual rename, and falls back silently to the existing
// title on any failure. Pure helpers are exposed on window.FeatAutoTitles so
// they can be unit-tested under Node.
(function () {
  const TITLE_MAX_WORDS = 6;
  const TITLE_MAX_CHARS = 60;
  const TITLE_TIMEOUT_MS = 8000;
  const TITLE_SYSTEM_PROMPT =
    'You write conversation titles. Reply with only a 3-6 word title for the ' +
    'conversation: no quotes, no trailing punctuation, no explanation.';

  // Strip quotes, markdown wrappers, a "Title:" label, trailing punctuation and
  // extra lines; clamp to 6 words / 60 chars.
  function cleanTitle(raw) {
    if (typeof raw !== 'string') return '';
    const line = raw
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) || '';
    let s = line;
    s = s.replace(/^#{1,6}\s+/, '');
    s = s.replace(/^title\s*[:\-–—]\s*/i, '');
    s = s.replace(/^(\*\*|__|\*|_|`|["'“”‘’«»])+\s*/, '');
    s = s.replace(/\s*(\*\*|__|\*|_|`)+$/, '');
    s = s.replace(/[\s.,;:!?…\-–—]+$/, '');
    s = s.replace(/^["'“”‘’«»]+|["'“”‘’«»]+$/g, '');
    s = s.replace(/[\s.,;:!?…\-–—]+$/, '');
    s = s.replace(/\s+/g, ' ').trim();
    if (!s || /^new chat$/i.test(s)) return '';
    const words = s.split(' ');
    if (words.length > TITLE_MAX_WORDS) s = words.slice(0, TITLE_MAX_WORDS).join(' ');
    if (s.length > TITLE_MAX_CHARS) {
      const cut = s.slice(0, TITLE_MAX_CHARS + 1).lastIndexOf(' ');
      s = (cut > 0 ? s.slice(0, cut) : s.slice(0, TITLE_MAX_CHARS))
        .replace(/[\s.,;:!?…\-–—]+$/, '');
    }
    return s;
  }

  function clip(text, max) {
    return String(text == null ? '' : text).replace(/\s+/g, ' ').trim().slice(0, max);
  }

  function buildTitleRequest(userMessage, assistantMessage) {
    return {
      message: 'User: ' + clip(userMessage, 500) + '\n\nAssistant: ' + clip(assistantMessage, 600),
      history: [],
      model: 'fast',
      systemPrompt: TITLE_SYSTEM_PROMPT,
      stream: false,
      purpose: 'title',
    };
  }

  function extractTitle(data) {
    const content = data?.choices?.[0]?.message?.content;
    return typeof content === 'string' ? cleanTitle(content) : '';
  }

  // Only the very first exchange, and only while the title is still the
  // default derived from the first message (a rename makes it differ).
  function isEligible(convo, defaultTitle) {
    if (!convo || convo.titleManual) return false;
    const msgs = Array.isArray(convo.messages) ? convo.messages : [];
    if (msgs.length !== 2) return false;
    if (msgs[0].role !== 'user' || msgs[1].role !== 'assistant') return false;
    return convo.title === defaultTitle;
  }

  globalThis.FeatAutoTitles = {
    TITLE_MAX_WORDS,
    TITLE_MAX_CHARS,
    TITLE_SYSTEM_PROMPT,
    cleanTitle,
    buildTitleRequest,
    extractTitle,
    isEligible,
    maybeGenerate,
    onAssistantReply: maybeGenerate,
  };

  if (typeof document === 'undefined') return;

  const inFlight = new Map();
  const animations = new Map();

  function injectStyles() {
    if (document.getElementById('feat-auto-titles-style')) return;
    const style = document.createElement('style');
    style.id = 'feat-auto-titles-style';
    style.textContent = [
      '.conversation-title.title-autogen { animation: at-title-in 0.28s ease; }',
      '.conversation-title.title-typing::after { content: ""; display: inline-block; width: 1px; height: 1em; margin-left: 2px; vertical-align: -0.15em; background: currentColor; opacity: 0.75; animation: at-caret 0.6s steps(2, start) infinite; }',
      '@keyframes at-title-in { from { opacity: 0.4; transform: translateY(2px); } to { opacity: 1; transform: none; } }',
      '@keyframes at-caret { to { visibility: hidden; } }',
      '@media (prefers-reduced-motion: reduce) { .conversation-title.title-autogen { animation: none; } .conversation-title.title-typing::after { animation: none; } }',
    ].join('\n');
    document.head.appendChild(style);
  }

  async function requestTitle(userMessage, assistantMessage) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), TITLE_TIMEOUT_MS) : null;
    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildTitleRequest(userMessage, assistantMessage)),
        signal: controller ? controller.signal : undefined,
      });
      if (!res.ok) return '';
      const data = await res.json().catch(() => null);
      return extractTitle(data);
    } catch (e) {
      return '';
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function findTitleEl(conversationId) {
    const listEl = document.getElementById('conversation-list');
    if (!listEl) return null;
    for (const item of listEl.querySelectorAll('.conversation-item')) {
      if (item.dataset && item.dataset.id === conversationId) {
        return item.querySelector('.conversation-title');
      }
    }
    return null;
  }

  // Short typewriter + fade on the sidebar title. Stops if the list re-renders
  // or the title changes mid-animation, so it never shows a stale title.
  function animateTitle(conversationId, title) {
    const el = findTitleEl(conversationId);
    if (!el) return;
    el.classList.remove('title-typing', 'title-autogen');
    void el.offsetWidth;
    el.classList.add('title-autogen');
    const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced || typeof requestAnimationFrame !== 'function') {
      el.textContent = title;
      return;
    }
    const chars = Array.from(title);
    const stepMs = Math.max(18, Math.min(32, Math.round(420 / Math.max(1, chars.length))));
    const token = {};
    animations.set(conversationId, token);
    let i = 0;
    el.textContent = '';
    el.classList.add('title-typing');
    const tick = () => {
      if (animations.get(conversationId) !== token) return;
      const convo = conversations[conversationId];
      if (!el.isConnected || !convo || convo.title !== title) {
        el.classList.remove('title-typing');
        animations.delete(conversationId);
        return;
      }
      i += 1;
      el.textContent = chars.slice(0, i).join('');
      if (i < chars.length) setTimeout(tick, stepMs);
      else {
        el.classList.remove('title-typing');
        animations.delete(conversationId);
      }
    };
    setTimeout(tick, stepMs);
  }

  function applyTitle(conversationId, title) {
    const convo = conversations[conversationId];
    if (!convo) return;
    convo.title = title;
    saveAllConversations();
    renderConversationList();
    if (typeof ConversationStore !== 'undefined' && ConversationStore.mirrorPatch) {
      ConversationStore.mirrorPatch(conversationId, { title });
    }
    animateTitle(conversationId, title);
  }

  async function maybeGenerate(conversationId) {
    const id = conversationId || activeConversationId;
    if (!id || inFlight.has(id)) return;
    const convo = conversations[id];
    const msgs = convo && Array.isArray(convo.messages) ? convo.messages : [];
    const defaultTitle = typeof generateTitle === 'function' && msgs[0]
      ? generateTitle(msgs[0].content)
      : null;
    if (!isEligible(convo, defaultTitle)) return;
    const previousTitle = convo.title;

    const request = requestTitle(msgs[0].content, msgs[1].content);
    inFlight.set(id, request);
    const title = await request;
    inFlight.delete(id);
    if (!title) return; // silent fallback to the existing title

    const current = conversations[id];
    if (!current || current.titleManual || current.title !== previousTitle) return;
    applyTitle(id, title);
  }

  function init() {
    if (document.getElementById('feat-auto-titles-style')) return;
    injectStyles();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
