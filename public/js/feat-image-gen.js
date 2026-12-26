// Item 3.3 — image generation. Typing `/image <prompt>` (or the composer's
// image-sparkle button) skips /api/chat and calls POST /api/images/generate
// instead. The generated image is saved into the conversation as an assistant
// message: `content` is `![generated image](url)` markdown and `images` carries
// the local metadata (attachment id + prompt, or a small thumbnail data URL
// when the server has no R2 storage), mirroring feat-attachments.js.
// Pure helpers are exported on globalThis.FeatImageGen for Node unit tests.
(function () {
  'use strict';

  const MAX_PROMPT_CHARS = 1000;
  const DAILY_LIMIT = 20;
  const COMMAND_RE = /^\/image(?:\s+([\s\S]*))?$/i;
  const IMAGE_MARKDOWN_RE = /^!\[generated image\]\(([^)\s]+)\)$/;
  const THUMB_SIDE = 512;

  function parseImageCommand(raw) {
    const text = typeof raw === 'string' ? raw.trim() : '';
    const m = COMMAND_RE.exec(text);
    if (!m) return null;
    return { prompt: (m[1] || '').trim() };
  }

  function validateImagePrompt(prompt) {
    const p = typeof prompt === 'string' ? prompt.trim() : '';
    if (!p) return 'Add a prompt after /image, e.g. /image a red fox in snow.';
    if (p.length > MAX_PROMPT_CHARS) {
      return 'Prompt is too long (max ' + MAX_PROMPT_CHARS + ' characters).';
    }
    return null;
  }

  function buildImageMarkdown(url) {
    return '![generated image](' + url + ')';
  }

  // "in 2h 15m" style countdown for a 429 resetAt timestamp (ms).
  function formatResetTime(resetAt, nowMs) {
    const now = typeof nowMs === 'number' ? nowMs : Date.now();
    const ms = Number(resetAt) - now;
    if (!Number.isFinite(ms) || ms <= 0) return 'soon';
    if (ms < 60000) return 'in less than a minute';
    const totalMin = Math.ceil(ms / 60000);
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    if (h > 0 && m > 0) return 'in ' + h + 'h ' + m + 'm';
    if (h > 0) return 'in ' + h + 'h';
    return 'in ' + m + 'm';
  }

  function limitErrorMessage(data, nowMs) {
    const base = (data && data.error) ||
      ('Daily image limit reached (' + DAILY_LIMIT + ' per 24 hours).');
    const resetAt = Number(data && data.resetAt);
    if (Number.isFinite(resetAt) && resetAt > 0) {
      return base + ' Resets ' + formatResetTime(resetAt, nowMs) + '.';
    }
    return base;
  }

  function imageSrc(meta) {
    if (!meta || meta.kind !== 'image') return '';
    if (meta.id) return '/api/attachments/' + encodeURIComponent(meta.id);
    if (typeof meta.thumb === 'string' && meta.thumb.startsWith('data:image/')) return meta.thumb;
    return '';
  }

  function isGeneratedImageMessage(msg) {
    if (!msg || msg.role !== 'assistant') return false;
    if (Array.isArray(msg.images) && msg.images.length) return true;
    return typeof msg.content === 'string' && IMAGE_MARKDOWN_RE.test(msg.content.trim());
  }

  // Rebuild { meta, src } for a restored/synced assistant message, preferring
  // the local `images` metadata and falling back to the stored markdown URL
  // (plus the preceding /image user message for the prompt).
  function imageMetaForMessage(msg, prevMsg) {
    if (!msg || msg.role !== 'assistant') return null;
    const content = typeof msg.content === 'string' ? msg.content : '';
    const markdownMatch = IMAGE_MARKDOWN_RE.exec(content.trim());
    const stored = Array.isArray(msg.images) && msg.images.length ? msg.images[0] : null;
    if (!stored && !markdownMatch) return null;

    let prompt = stored && typeof stored.prompt === 'string' ? stored.prompt : '';
    if (!prompt && prevMsg && prevMsg.role === 'user' && typeof prevMsg.content === 'string') {
      const parsed = parseImageCommand(prevMsg.content);
      if (parsed) prompt = parsed.prompt;
    }
    const meta = {
      kind: 'image',
      name: (stored && stored.name) || 'generated-image.jpg',
      mime: (stored && stored.mime) || 'image/jpeg',
      prompt,
    };
    const url = markdownMatch ? markdownMatch[1] : '';
    let src = '';
    if (stored && stored.id) {
      meta.id = stored.id;
      src = imageSrc(meta);
    } else if (url && !url.startsWith('data:')) {
      src = url;
      const m = /^\/api\/attachments\/([^/?#]+)$/.exec(url);
      if (m) meta.id = decodeURIComponent(m[1]);
    } else if (stored && typeof stored.thumb === 'string' && stored.thumb.startsWith('data:image/')) {
      meta.thumb = stored.thumb;
      src = stored.thumb;
    } else if (url.startsWith('data:image/')) {
      meta.thumb = url;
      src = url;
    }
    if (!src) return null;
    return { meta, src };
  }

  // pullAll() replaces local conversations with server messages. Generated
  // image replies are persisted server-side when R2 is configured (so indexes
  // line up 1:1); keep the local copy of those replies because it carries the
  // newest regenerated image and the local `images` metadata.
  // shortcut: no-R2 local-only image turns are dropped on sync; prod has R2.
  function mergeSyncedMessages(prevConvo, serverMessages) {
    const local = prevConvo && Array.isArray(prevConvo.messages) ? prevConvo.messages : null;
    if (!local || !Array.isArray(serverMessages)) return serverMessages;
    const len = Math.min(local.length, serverMessages.length);
    for (let i = 0; i < len; i++) {
      const l = local[i];
      const s = serverMessages[i];
      if (l && s && l.role === 'assistant' && s.role === 'assistant' &&
          Array.isArray(l.images) && l.images.length &&
          typeof l.content === 'string' && IMAGE_MARKDOWN_RE.test(l.content.trim())) {
        serverMessages[i] = l;
      }
    }
    return serverMessages;
  }

  const pureApi = {
    parseImageCommand,
    validateImagePrompt,
    buildImageMarkdown,
    formatResetTime,
    limitErrorMessage,
    imageSrc,
    isGeneratedImageMessage,
    imageMetaForMessage,
    mergeSyncedMessages,
    MAX_PROMPT_CHARS,
    DAILY_LIMIT,
  };
  globalThis.FeatImageGen = pureApi;

  if (typeof document === 'undefined') return;

  const inputContainer = document.querySelector('.input-container');
  const wrapper = inputContainer ? inputContainer.querySelector('.input-wrapper') : null;
  const inputEl = document.getElementById('user-input');
  const box = document.getElementById('chat-box');
  if (!inputContainer || !wrapper || !inputEl || !box) return;

  function isLoggedIn() {
    try {
      return typeof authState !== 'undefined' && !!authState && !!authState.user;
    } catch (e) {
      return false;
    }
  }

  function isStreaming() {
    return document.body.classList.contains('chat-loading') ||
      document.getElementById('send-button')?.getAttribute('aria-busy') === 'true';
  }

  function currentConvo() {
    return (typeof activeConversationId !== 'undefined' && activeConversationId)
      ? conversations[activeConversationId] : null;
  }

  function setComposer(value) {
    inputEl.value = value;
    try {
      if (typeof updateCharCounter === 'function') updateCharCounter();
      if (typeof resizeInput === 'function') resizeInput();
      if (typeof setDraftForActiveConversation === 'function') setDraftForActiveConversation(value);
    } catch (e) { /* layout hints only */ }
  }

  function composeButton() {
    const value = inputEl.value.trim();
    if (!value) {
      setComposer('/image ');
      inputEl.focus();
      try { inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length); } catch (e) {}
      return;
    }
    if (!parseImageCommand(inputEl.value)) setComposer('/image ' + value);
    inputEl.focus();
    if (isStreaming()) return;
    if (typeof window.sendMessageHandler === 'function') window.sendMessageHandler();
  }

  // --- composer trigger button ---------------------------------------------
  const SPARKLE_ICON = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M19 3v4M17 5h4M5 17v4M3 19h4"/></svg>';
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.id = 'image-gen-trigger';
  trigger.title = 'Generate an image (/image prompt)';
  trigger.setAttribute('aria-label', 'Generate an image');
  trigger.innerHTML = SPARKLE_ICON;
  trigger.addEventListener('click', composeButton);
  const attachBtn = document.getElementById('attachment-btn');
  if (attachBtn && attachBtn.parentNode === inputContainer) {
    attachBtn.insertAdjacentElement('afterend', trigger);
  } else {
    inputContainer.insertBefore(trigger, inputContainer.querySelector('#send-button') || wrapper);
  }

  // Narrow screens: the composer row is crowded (paperclip + image trigger sit
  // inside the textarea's left padding), so use a shorter placeholder that
  // stays on one line. Restored when the viewport widens.
  const narrowQuery = typeof window.matchMedia === 'function'
    ? window.matchMedia('(max-width: 480px)') : null;
  const origPlaceholder = inputEl.placeholder;
  function syncPlaceholder() {
    const next = narrowQuery && narrowQuery.matches ? 'Message…' : origPlaceholder;
    if (inputEl.placeholder !== next) inputEl.placeholder = next;
  }
  if (narrowQuery) {
    syncPlaceholder();
    if (typeof narrowQuery.addEventListener === 'function') {
      narrowQuery.addEventListener('change', syncPlaceholder);
    }
  }

  // --- notices (guest / validation / errors) -------------------------------
  function clearNotices() {
    box.querySelectorAll('.image-gen-notice-bubble').forEach((el) => el.remove());
  }

  function showNotice(text, opts = {}) {
    clearNotices();
    const el = document.createElement('div');
    el.className = 'message ai-message image-gen-notice-bubble';
    const inner = document.createElement('div');
    inner.className = 'ai-message-content image-gen-notice';
    inner.setAttribute('role', opts.login ? 'status' : 'alert');
    const span = document.createElement('span');
    span.className = 'image-gen-notice-text';
    span.textContent = text;
    inner.appendChild(span);
    if (opts.login) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'image-gen-inline-btn image-gen-login';
      btn.textContent = 'Log in';
      btn.addEventListener('click', () => {
        if (typeof openAuthModal === 'function') openAuthModal();
      });
      inner.appendChild(btn);
    }
    el.appendChild(inner);
    const placeholderEl = typeof getPlaceholder === 'function' ? getPlaceholder() : null;
    if (placeholderEl) placeholderEl.style.display = 'none';
    box.appendChild(el);
    if (typeof scrollToBottom === 'function') scrollToBottom();
  }

  // --- skeleton + result rendering -----------------------------------------
  function skeletonHtml() {
    return '<div class="ai-message-content image-gen-content">' +
      '<div class="image-gen-skeleton" role="status" aria-live="polite" aria-label="Generating image">' +
        '<span class="image-gen-skeleton-shimmer"></span>' +
      '</div>' +
      '<div class="image-gen-status">Generating image…</div>' +
    '</div>';
  }

  function createSkeletonBubble() {
    const bubble = document.createElement('div');
    bubble.className = 'message ai-message image-gen-message';
    bubble.innerHTML = skeletonHtml();
    box.appendChild(bubble);
    if (typeof scrollToBottom === 'function') scrollToBottom();
    return bubble;
  }

  function makeThumbnail(dataUrl) {
    return new Promise((resolve) => {
      try {
        const img = new Image();
        img.onload = () => {
          try {
            const w = img.naturalWidth || img.width || THUMB_SIDE;
            const h = img.naturalHeight || img.height || THUMB_SIDE;
            const scale = Math.min(1, THUMB_SIDE / Math.max(w, h));
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(w * scale));
            canvas.height = Math.max(1, Math.round(h * scale));
            const ctx = canvas.getContext('2d');
            if (!ctx) { resolve(''); return; }
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            resolve(canvas.toDataURL('image/jpeg', 0.78));
          } catch (e) {
            resolve('');
          }
        };
        img.onerror = () => resolve('');
        img.src = dataUrl;
      } catch (e) {
        resolve('');
      }
    });
  }

  async function buildImageMeta(data, prompt) {
    const mime = data.contentType || 'image/jpeg';
    const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
    const meta = {
      kind: 'image',
      name: 'generated-image-' + Date.now().toString(36) + '.' + ext,
      mime,
      prompt,
    };
    if (data.id) {
      meta.id = data.id;
      const url = data.url || ('/api/attachments/' + encodeURIComponent(data.id));
      return { meta, src: url, markdownUrl: url };
    }
    const thumb = await makeThumbnail(data.dataUrl);
    meta.thumb = thumb && thumb.startsWith('data:image/') ? thumb : data.dataUrl;
    return { meta, src: data.dataUrl, markdownUrl: meta.thumb };
  }

  function renderImageResult(bubble, { meta, src, prompt, msg }) {
    bubble.classList.remove('image-gen-loading', 'image-gen-error');
    bubble.classList.add('image-gen-message');
    bubble.innerHTML = '';
    const content = document.createElement('div');
    content.className = 'ai-message-content image-gen-content';

    const wrap = document.createElement('div');
    wrap.className = 'image-gen-wrap';
    const img = document.createElement('img');
    img.className = 'image-gen-img';
    img.src = src;
    img.alt = prompt ? 'Generated image: ' + prompt : 'Generated image';
    img.loading = 'lazy';
    img.decoding = 'async';
    wrap.appendChild(img);
    content.appendChild(wrap);

    const actions = document.createElement('div');
    actions.className = 'image-gen-actions';
    const dl = document.createElement('a');
    dl.className = 'image-gen-action image-gen-download';
    dl.href = src;
    dl.download = meta.name || 'generated-image.jpg';
    dl.innerHTML = '<i class="fa-solid fa-download" aria-hidden="true"></i><span>Download</span>';
    actions.appendChild(dl);

    if (prompt) {
      const regen = document.createElement('button');
      regen.type = 'button';
      regen.className = 'image-gen-action image-gen-regenerate';
      regen.innerHTML = '<i class="fa-solid fa-arrow-rotate-right" aria-hidden="true"></i><span>Regenerate</span>';
      regen.addEventListener('click', () => {
        if (isStreaming() || bubble.classList.contains('image-gen-loading')) return;
        const stored = bubble._msg && Array.isArray(bubble._msg.images) ? bubble._msg : null;
        // Regenerate replaces the saved reply in place, so don't append a new
        // turn server-side (persist: false omits conversationId).
        runGeneration({ prompt, userText: '/image ' + prompt, bubble, msg: stored, persist: false });
      });
      actions.appendChild(regen);
    }
    content.appendChild(actions);
    bubble.appendChild(content);
    if (msg) bubble._msg = msg;
    if (typeof scrollToBottom === 'function') scrollToBottom();
  }

  function showInlineError(bubble, message, ctx) {
    bubble.classList.remove('image-gen-loading');
    bubble.classList.add('image-gen-error');
    bubble.innerHTML = '';
    const content = document.createElement('div');
    content.className = 'ai-message-content image-gen-content';
    const notice = document.createElement('div');
    notice.className = 'image-gen-notice image-gen-error-notice';
    notice.setAttribute('role', 'alert');
    notice.textContent = message;
    content.appendChild(notice);

    const actions = document.createElement('div');
    actions.className = 'image-gen-actions';
    if (ctx.status === 401) {
      if (typeof openAuthModal === 'function') {
        const login = document.createElement('button');
        login.type = 'button';
        login.className = 'image-gen-action image-gen-login';
        login.textContent = 'Log in';
        login.addEventListener('click', () => openAuthModal());
        actions.appendChild(login);
      }
    } else if (ctx.status !== 429) {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'image-gen-action image-gen-retry';
      retry.innerHTML = '<i class="fa-solid fa-arrow-rotate-right" aria-hidden="true"></i><span>Retry</span>';
      retry.addEventListener('click', () => {
        if (isStreaming()) return;
        runGeneration({
          prompt: ctx.prompt,
          userText: ctx.userText,
          bubble,
          msg: ctx.msg && Array.isArray(ctx.msg.images) ? ctx.msg : null,
          persist: ctx.persist,
        });
      });
      actions.appendChild(retry);
    }
    if (actions.childElementCount) content.appendChild(actions);
    bubble.appendChild(content);
    if (typeof scrollToBottom === 'function') scrollToBottom();
  }

  // --- conversation persistence --------------------------------------------
  function saveGeneratedTurn(bubble, userText, prompt, content, meta) {
    const convo = currentConvo();
    if (!convo || !Array.isArray(convo.messages)) return null;
    const assistantMsg = { role: 'assistant', content, images: [meta] };
    if (convo.messages.length === 0 && !convo.titleManual && typeof generateTitle === 'function') {
      convo.title = generateTitle(prompt);
    }
    convo.messages.push({ role: 'user', content: userText }, assistantMsg);
    convo.tokenCount = typeof calculateConversationTokens === 'function'
      ? calculateConversationTokens(convo.messages) : 0;
    convo.updated = Date.now();
    if (typeof saveAllConversations === 'function') saveAllConversations();
    if (typeof renderConversationList === 'function') renderConversationList();
    bubble._msg = assistantMsg;
    return assistantMsg;
  }

  function updateStoredImageMessage(msg, content, meta) {
    msg.content = content;
    msg.images = [meta];
    const convo = currentConvo();
    if (convo && Array.isArray(convo.messages) && convo.messages.indexOf(msg) >= 0) {
      convo.tokenCount = typeof calculateConversationTokens === 'function'
        ? calculateConversationTokens(convo.messages) : 0;
      convo.updated = Date.now();
    }
    if (typeof saveAllConversations === 'function') saveAllConversations();
    if (typeof renderConversationList === 'function') renderConversationList();
  }

  function errorMessageFor(status, body) {
    if (status === 429) return limitErrorMessage(body, Date.now());
    if (status === 401) return 'Log in to generate images.';
    if (status === 501) return (body && body.error) || 'Image generation is not configured yet.';
    return (body && body.error) || 'Image generation failed. Please try again.';
  }

  async function runGeneration({ prompt, userText, bubble, msg, persist = true }) {
    if (bubble.classList.contains('image-gen-loading')) return;
    bubble.classList.add('image-gen-loading');
    bubble.classList.remove('image-gen-error');
    bubble.innerHTML = skeletonHtml();
    if (typeof scrollToBottom === 'function') scrollToBottom();

    let data = null;
    let status = 0;
    let failure = '';
    try {
      const res = await fetch('/api/images/generate', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt,
          ...(persist && typeof activeConversationId !== 'undefined' && activeConversationId
            ? { conversationId: activeConversationId } : {}),
        }),
      });
      status = res.status;
      const body = await res.json().catch(() => ({}));
      if (!res.ok) failure = errorMessageFor(status, body);
      else data = body;
    } catch (e) {
      failure = 'Connection error. Please try again.';
    }
    if (!bubble.isConnected) return;

    if (failure) {
      showInlineError(bubble, failure, { prompt, userText, msg, status, persist });
      return;
    }
    if (!data || (!data.url && !data.dataUrl)) {
      showInlineError(bubble, 'Image generation failed. Please try again.', { prompt, userText, msg, status: 502, persist });
      return;
    }

    let built;
    try {
      built = await buildImageMeta(data, prompt);
    } catch (e) {
      built = null;
    }
    if (!bubble.isConnected) return;
    if (!built) {
      showInlineError(bubble, 'Image generation failed. Please try again.', { prompt, userText, msg, status: 500, persist });
      return;
    }

    const markdown = buildImageMarkdown(built.markdownUrl);
    let stored = msg && Array.isArray(msg.images) ? msg : null;
    if (stored) {
      updateStoredImageMessage(stored, markdown, built.meta);
    } else {
      stored = saveGeneratedTurn(bubble, userText, prompt, markdown, built.meta);
    }
    renderImageResult(bubble, { meta: built.meta, src: built.src, prompt, msg: stored });
  }

  // --- /image command intercept --------------------------------------------
  function handleImageCommand(parsed) {
    const prompt = parsed.prompt;
    const invalid = validateImagePrompt(prompt);
    if (invalid) {
      showNotice(invalid);
      return;
    }
    if (!isLoggedIn()) {
      showNotice('Log in to generate images.', { login: true });
      return;
    }
    if (isStreaming()) return;
    clearNotices();
    const userText = '/image ' + prompt;
    setComposer('');
    const placeholderEl = typeof getPlaceholder === 'function' ? getPlaceholder() : null;
    if (placeholderEl) placeholderEl.style.display = 'none';
    if (typeof addUserMessage === 'function') addUserMessage(userText, false);
    const bubble = createSkeletonBubble();
    runGeneration({ prompt, userText, bubble, msg: null });
  }

  const origSend = window.sendMessageHandler;
  if (typeof origSend === 'function') {
    window.sendMessageHandler = function () {
      const parsed = parseImageCommand(inputEl.value);
      if (!parsed) return origSend.apply(this, arguments);
      if (typeof stopSpeech === 'function') stopSpeech();
      handleImageCommand(parsed);
    };
  }

  // --- serialize conversation switches --------------------------------------
  // Session restore fires overlapping switchConversation calls (local cache,
  // then pullAll sync); because addAIMessage awaits loadMarked(), an older
  // call can append a bubble after a newer call cleared #chat-box, duplicating
  // restored messages. Queue the calls and drop superseded ids.
  const origSwitch = window.switchConversation;
  if (typeof origSwitch === 'function') {
    let switchChain = Promise.resolve();
    let latestSwitchId = null;
    window.switchConversation = function (id) {
      latestSwitchId = id;
      switchChain = switchChain.catch(() => {}).then(() => {
        if (latestSwitchId !== id) return;
        return origSwitch.apply(this, arguments);
      });
      return switchChain;
    };
  }

  // --- restore saved/synced image messages ---------------------------------
  const origAddAI = window.addAIMessage;
  if (typeof origAddAI === 'function') {
    window.addAIMessage = async function (content, save, msg) {
      let prevMsg = null;
      if (msg) {
        const convo = currentConvo();
        const idx = convo && Array.isArray(convo.messages) ? convo.messages.indexOf(msg) : -1;
        if (idx > 0) prevMsg = convo.messages[idx - 1];
      }
      await origAddAI.apply(this, arguments);
      if (!isGeneratedImageMessage(msg)) return;
      const info = imageMetaForMessage(msg, prevMsg);
      if (!info) return;
      const bubble = box.lastElementChild;
      if (!bubble || !bubble.classList.contains('ai-message')) return;
      bubble.classList.add('image-gen-message');
      bubble._msg = msg;
      renderImageResult(bubble, {
        meta: info.meta,
        src: info.src,
        prompt: info.meta.prompt || '',
        msg,
      });
    };
  }

  Object.assign(pureApi, {
    handleImageCommand,
    composeButton,
    runGeneration,
  });
})();
