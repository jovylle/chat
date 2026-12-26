// Stop & Continue generating (item 1.11). A reply the user stopped or that was
// cut off by the token limit (finish_reason: 'length') gets a Continue button
// in its footer. Continue sends the partial reply as the last assistant
// history item, streams the new text into the same bubble, and appends it to
// the same stored message (the active version for versioned replies).
//
// Pure helpers are exported on globalThis.FeatContinue for Node unit tests.
(function () {
  'use strict';

  const CONTINUE_PROMPT = 'Continue from where you left off, do not repeat';

  // Record how a reply ended on the message object. `stopped` marks a user
  // abort with partial text; finishReason 'length' marks token truncation.
  function applyMeta(msg, meta) {
    if (!msg || !meta) return msg;
    if (meta.stopped) msg.stopped = true; else delete msg.stopped;
    if (meta.finishReason && meta.finishReason !== 'stop') msg.finishReason = meta.finishReason;
    else delete msg.finishReason;
    return msg;
  }

  function canContinue(msg) {
    if (!msg || msg.role !== 'assistant' || typeof msg.content !== 'string') return false;
    if (!msg.content.trim()) return false;
    return msg.stopped === true || msg.finishReason === 'length';
  }

  // Continuation request: thread up to and including the partial reply so it
  // is the last assistant history item before the continue instruction.
  function buildContinueRequest(messages, msgIndex, base) {
    const list = Array.isArray(messages) ? messages : [];
    const history = list.slice(0, msgIndex + 1).map((m) => ({ role: m.role, content: m.content }));
    return { ...(base || {}), message: CONTINUE_PROMPT, history };
  }

  globalThis.FeatContinue = { CONTINUE_PROMPT, applyMeta, canContinue, buildContinueRequest };

  if (typeof document === 'undefined') return;
  const chatBox = document.getElementById('chat-box');
  if (!chatBox) return;

  let continuing = false;

  function isStreaming() {
    return document.body.classList.contains('chat-loading') ||
      document.getElementById('send-button')?.getAttribute('aria-busy') === 'true';
  }

  function activeConvo() {
    return (typeof activeConversationId !== 'undefined' && activeConversationId)
      ? conversations[activeConversationId] : null;
  }

  function sync(aiMsgEl) {
    if (!aiMsgEl) return;
    const actions = aiMsgEl.querySelector('.ai-message-actions');
    if (!actions) return;
    const existing = actions.querySelector('.continue-btn');
    if (!canContinue(aiMsgEl._msg)) {
      if (existing) existing.remove();
      return;
    }
    if (existing) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'icon-btn continue-btn';
    btn.title = 'Continue generating';
    btn.setAttribute('aria-label', 'Continue generating');
    btn.innerHTML = '<i class="fa-solid fa-forward" aria-hidden="true"></i><span>Continue</span>';
    actions.appendChild(btn);
  }

  function refreshFooter(aiMsgEl, msg) {
    const old = aiMsgEl.querySelector('.ai-message-footer');
    if (!old || typeof createAiMessageFooter !== 'function') return;
    const timeText = old.querySelector('.ai-message-time > span:not(.ai-message-provider)')?.textContent ||
      new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const provider = old.querySelector('.ai-message-provider')?.textContent.replace(/^via\s+/, '') || '';
    const fresh = createAiMessageFooter(timeText, true, msg.content || '', provider);
    old.replaceWith(fresh);
    if (window.FeatVersions) window.FeatVersions.decorate(aiMsgEl, msg);
  }

  async function continueReply(aiMsgEl, msg) {
    if (continuing || isStreaming()) return;
    const convo = activeConvo();
    if (!convo || !Array.isArray(convo.messages)) return;
    const msgIndex = convo.messages.indexOf(msg);
    if (msgIndex < 0 || !canContinue(msg)) return;
    if (typeof loadMarked !== 'function' || typeof setSendLoading !== 'function' ||
        typeof parseOpenAIStreamEvent !== 'function') return;

    const wrap = aiMsgEl.querySelector('.ai-message-content');
    const contentDiv = wrap ? wrap.firstElementChild : null;
    if (!contentDiv) return;

    const partial = msg.content || '';
    const requestBody = buildContinueRequest(convo.messages, msgIndex, {
      model: apiConfig.model,
      systemPrompt: apiConfig.systemPrompt,
      conversationId: activeConversationId,
      // Logged-in users: the Worker appends the new text to the saved reply.
      appendIndex: msgIndex,
    });

    continuing = true;
    currentAbortController = new AbortController();
    setSendLoading(true);

    let addition = '';
    let streamError = null;
    let aborted = false;
    let finishReason = null;
    let renderTimer = null;
    const renderNow = () => { contentDiv.innerHTML = marked.parse(partial + addition); scrollToBottom(); };
    const scheduleRender = () => {
      if (renderTimer) return;
      renderTimer = setTimeout(() => { renderTimer = null; renderNow(); }, 60);
    };

    try {
      const response = await fetch('/api/chat', {
        method: 'POST',
        body: JSON.stringify(requestBody),
        headers: { 'Content-Type': 'application/json' },
        signal: currentAbortController.signal,
      });
      if (!response.ok || !response.body) {
        const data = await response.json().catch(() => ({}));
        streamError = data.error || 'Request failed';
      } else {
        await loadMarked();
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let streaming = true;
        while (streaming) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buffer.indexOf('\n\n')) !== -1) {
            const rawEvent = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            for (const rawLine of rawEvent.split('\n')) {
              const line = rawLine.trim();
              if (!line.startsWith('data:')) continue;
              const data = line.slice(5).trim();
              if (!data) continue;
              if (data === '[DONE]') { streaming = false; break; }
              let parsed;
              try { parsed = parseOpenAIStreamEvent(data); } catch { parsed = null; }
              if (parsed && parsed.error) { streamError = parsed.error; streaming = false; break; }
              if (parsed && parsed.finishReason) finishReason = parsed.finishReason;
              if (parsed && parsed.delta) { addition += parsed.delta; scheduleRender(); }
            }
            if (!streaming) break;
          }
        }
      }
    } catch (error) {
      if (error && error.name === 'AbortError') aborted = true;
      else streamError = streamError || 'Connection error during streaming.';
    }

    if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }
    continuing = false;

    if (addition) {
      const combined = partial + addition;
      if (window.FeatVersions && typeof window.FeatVersions.replaceActiveContent === 'function') {
        window.FeatVersions.replaceActiveContent(msg, combined);
      } else {
        msg.content = combined;
      }
      applyMeta(msg, { stopped: aborted, finishReason });
      convo.tokenCount = calculateConversationTokens(convo.messages);
      convo.updated = Date.now();
      saveAllConversations();
      renderConversationList();

      contentDiv.innerHTML = marked.parse(msg.content || combined);
      if (typeof Prism !== 'undefined') {
        contentDiv.querySelectorAll('pre code').forEach((el) => Prism.highlightElement(el));
      }
      installCodeCopyButtons(contentDiv);
      refreshFooter(aiMsgEl, msg);
    } else {
      sync(aiMsgEl);
    }
    if (streamError && !aborted) showToast(streamError, 'error');

    setSendLoading(false);
    scrollToBottom();
  }

  chatBox.addEventListener('click', (e) => {
    const btn = e.target.closest ? e.target.closest('.continue-btn') : null;
    if (!btn || !chatBox.contains(btn)) return;
    e.preventDefault();
    const aiMsgEl = btn.closest('.ai-message');
    if (aiMsgEl && aiMsgEl._msg) continueReply(aiMsgEl, aiMsgEl._msg);
  });

  Object.assign(globalThis.FeatContinue, { sync });
})();
