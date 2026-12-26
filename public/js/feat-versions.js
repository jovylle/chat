// Response versions on regenerate (item 1.2). Every regenerate of an assistant
// turn is kept as a version on that stored message:
//   { role: 'assistant', content: <active text>, versions: [...], activeVersion: N }
// Messages without `versions` (old localStorage data) are treated as a single
// version. `content` always mirrors the active version, which is what history,
// export, token counts and server sync read.
//
// Server sync stores only `content` (worker/conversations.js has no versions
// column), so extra versions are LOCAL-ONLY: a JSON backup kept by exportAllData
// includes them, pullAll() re-attaches local versions when the server copy still
// matches one of them, and another device sees only the active reply.
//
// Pure helpers are exported on globalThis.FeatVersions for Node unit tests.
(function () {
  'use strict';

  function getVersions(msg) {
    if (!msg) return [];
    if (Array.isArray(msg.versions) && msg.versions.length) {
      return msg.versions.map((v) => (typeof v === 'string' ? v : ''));
    }
    return typeof msg.content === 'string' ? [msg.content] : [];
  }

  function clampIndex(index, length) {
    if (!Number.isInteger(index) || index < 0) return 0;
    return index >= length ? length - 1 : index;
  }

  function versionCount(msg) {
    return getVersions(msg).length;
  }

  function activeVersion(msg) {
    const versions = getVersions(msg);
    if (!versions.length) return 0;
    return clampIndex(msg.activeVersion, versions.length);
  }

  function activeContent(msg) {
    const versions = getVersions(msg);
    if (!versions.length) return msg && typeof msg.content === 'string' ? msg.content : '';
    return versions[activeVersion(msg)];
  }

  // Append a generated reply as the new active version (the first regenerate
  // seeds the list from the existing content). Returns the new active index.
  function addVersion(msg, content) {
    if (!msg || typeof content !== 'string') return -1;
    const versions = getVersions(msg);
    versions.push(content);
    msg.versions = versions;
    msg.activeVersion = versions.length - 1;
    msg.content = content;
    return msg.activeVersion;
  }

  // Make versions[index] active. Returns true only when the active one changed.
  function setActiveVersion(msg, index) {
    if (!msg || !Array.isArray(msg.versions) || msg.versions.length < 2) return false;
    const versions = getVersions(msg);
    const next = clampIndex(index, versions.length);
    const prev = activeVersion(msg);
    if (next === prev) return false;
    msg.activeVersion = next;
    msg.content = versions[next];
    return true;
  }

  // Replace the active version's text in place (used by Continue generating:
  // the appended text stays in the same message / version, not a new one).
  function replaceActiveContent(msg, content) {
    if (!msg || typeof content !== 'string') return false;
    if (Array.isArray(msg.versions) && msg.versions.length) {
      msg.versions[activeVersion(msg)] = content;
    }
    msg.content = content;
    return true;
  }

  // Request history for /api/chat: only role + content (never `versions`).
  function historyPayload(messages) {
    return (Array.isArray(messages) ? messages : []).map((m) => ({ role: m.role, content: m.content }));
  }

  // Plan a regenerate at messages[msgIndex]: history stops before the paired
  // user message, editIndex lets the Worker truncate the old turn server-side.
  function planRegenerate(messages, msgIndex) {
    const list = Array.isArray(messages) ? messages : [];
    const msg = list[msgIndex];
    if (!msg || msg.role !== 'assistant' || !Number.isInteger(msgIndex) || msgIndex < 1) return null;
    const userMsg = list[msgIndex - 1];
    if (!userMsg || userMsg.role !== 'user') return null;
    return {
      editIndex: msgIndex - 1,
      history: historyPayload(list.slice(0, msgIndex - 1)),
      laterCount: Math.max(0, list.length - msgIndex - 1),
    };
  }

  // pullAll() overwrites local conversations with server messages. Keep the
  // local-only versions when the server content still matches one of them;
  // if the reply changed elsewhere, the server copy wins and versions drop.
  function mergeServerMessage(local, serverMsg) {
    if (!local || !serverMsg) return serverMsg;
    if (local.role !== 'assistant' || serverMsg.role !== 'assistant') return serverMsg;
    if (!Array.isArray(local.versions) || local.versions.length < 2) return serverMsg;
    if (!local.versions.includes(serverMsg.content)) return serverMsg;
    const versions = local.versions.slice();
    const active = clampIndex(local.activeVersion, versions.length);
    serverMsg.versions = versions;
    serverMsg.activeVersion = active;
    serverMsg.content = versions[active];
    return serverMsg;
  }

  function mergeSyncedMessages(prevConvo, serverMessages) {
    const local = prevConvo && Array.isArray(prevConvo.messages) ? prevConvo.messages : null;
    if (!local || !Array.isArray(serverMessages) || local.length !== serverMessages.length) return serverMessages;
    for (let i = 0; i < serverMessages.length; i++) {
      if (local[i] && serverMessages[i] && local[i].role === serverMessages[i].role) {
        mergeServerMessage(local[i], serverMessages[i]);
      }
    }
    return serverMessages;
  }

  globalThis.FeatVersions = {
    getVersions,
    versionCount,
    activeVersion,
    activeContent,
    replaceActiveContent,
    addVersion,
    setActiveVersion,
    historyPayload,
    planRegenerate,
    mergeServerMessage,
    mergeSyncedMessages,
  };

  if (typeof document === 'undefined') return;
  const chatBox = document.getElementById('chat-box');
  if (!chatBox) return;

  const originalRegenerate = typeof window.regenerateResponse === 'function' ? window.regenerateResponse : null;
  let pendingRegen = null;
  let regenSeq = 0;

  function isStreaming() {
    return document.body.classList.contains('chat-loading') ||
      document.getElementById('send-button')?.getAttribute('aria-busy') === 'true';
  }

  function buildSwitcher(msg) {
    const versions = getVersions(msg);
    const active = activeVersion(msg);

    const wrap = document.createElement('span');
    wrap.className = 'version-switcher';
    wrap.setAttribute('role', 'group');
    wrap.setAttribute('aria-label', 'Response versions');

    const prev = document.createElement('button');
    prev.type = 'button';
    prev.className = 'version-btn version-prev';
    prev.setAttribute('aria-label', 'Previous version');
    prev.textContent = '‹';
    prev.disabled = active <= 0;

    const label = document.createElement('span');
    label.className = 'version-label';
    label.textContent = (active + 1) + '/' + versions.length;

    const next = document.createElement('button');
    next.type = 'button';
    next.className = 'version-btn version-next';
    next.setAttribute('aria-label', 'Next version');
    next.textContent = '›';
    next.disabled = active >= versions.length - 1;

    wrap.append(prev, label, next);
    return wrap;
  }

  // Let feature scripts (feedback thumbs, Continue) decorate the same footer.
  function syncExtras(aiMsgEl) {
    if (window.FeatFeedback && window.FeatFeedback.sync) window.FeatFeedback.sync(aiMsgEl);
    if (window.FeatContinue && window.FeatContinue.sync) window.FeatContinue.sync(aiMsgEl);
    if (window.FeatWebSearch && window.FeatWebSearch.sync) window.FeatWebSearch.sync(aiMsgEl);
  }

  // Attach a stored assistant message to its DOM bubble and show the switcher
  // when the message has more than one version.
  function decorate(aiMsgEl, msg) {
    if (!aiMsgEl) return;
    if (msg) aiMsgEl._msg = msg;
    else msg = aiMsgEl._msg;
    const actions = aiMsgEl.querySelector('.ai-message-actions');
    if (actions) {
      const existing = actions.querySelector('.version-switcher');
      if (existing) existing.remove();
      if (msg && getVersions(msg).length >= 2) {
        actions.insertBefore(buildSwitcher(msg), actions.firstChild);
      }
    }
    syncExtras(aiMsgEl);
  }

  async function renderActiveVersion(aiMsgEl, msg) {
    await loadMarked();
    const contentDiv = document.createElement('div');
    contentDiv.innerHTML = marked.parse(activeContent(msg));
    const inner = document.createElement('div');
    inner.className = 'ai-message-content';
    inner.appendChild(contentDiv);
    const timestamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    inner.appendChild(createAiMessageFooter(timestamp, true, contentDiv.textContent || ''));
    inner.appendChild(createQuickReplies());
    aiMsgEl.replaceChildren(inner);
    decorate(aiMsgEl, msg);
    if (typeof Prism !== 'undefined') {
      contentDiv.querySelectorAll('pre code').forEach((el) => Prism.highlightElement(el));
    }
  }

  function currentConvo() {
    return (typeof activeConversationId !== 'undefined' && activeConversationId)
      ? conversations[activeConversationId] : null;
  }

  // Called from updateActiveConversation after a reply is saved. A pending
  // regenerate turns the reply into a new version of its existing turn instead
  // of appending a new user/assistant pair. Returns true when consumed.
  function commitRegen(convoId, content, meta) {
    const p = pendingRegen;
    if (!p || p.convoId !== convoId || typeof content !== 'string' || !content) return false;
    pendingRegen = null;
    const convo = conversations[convoId];
    if (!convo || !Array.isArray(convo.messages)) return false;
    const idx = convo.messages.indexOf(p.msg);
    if (idx < 0) return false;
    addVersion(p.msg, content);
    if (meta && window.FeatContinue) window.FeatContinue.applyMeta(p.msg, meta);
    if (meta && window.FeatWebSearch) window.FeatWebSearch.applyMeta(p.msg, meta);
    // Regenerating an earlier reply drops the later turns (and their versions),
    // matching the server's editIndex truncation.
    if (convo.messages.length > idx + 1) convo.messages.length = idx + 1;
    p.laterEls.forEach((el) => el.remove());
    const bubble = chatBox.lastElementChild;
    if (bubble) {
      bubble._msg = p.msg;
      decorate(bubble, p.msg);
    }
    return true;
  }

  // Called from updateActiveConversation after a normal (new) turn is pushed,
  // linking the freshly finalized bubble to its stored message object.
  function onTurnSaved(convoId) {
    if (!convoId || convoId !== activeConversationId) return;
    const convo = conversations[convoId];
    if (!convo || !Array.isArray(convo.messages)) return;
    const last = convo.messages[convo.messages.length - 1];
    if (!last || last.role !== 'assistant') return;
    const bubble = chatBox.lastElementChild;
    if (bubble && bubble.classList && bubble.classList.contains('ai-message')) {
      bubble._msg = last;
      syncExtras(bubble);
    }
  }

  async function regenerateVersioned(button) {
    if (isStreaming()) return;
    const aiMsgEl = button.closest('.ai-message');
    if (!aiMsgEl) return;
    const convo = currentConvo();
    const msg = aiMsgEl._msg;
    const msgIndex = convo && msg ? convo.messages.indexOf(msg) : -1;
    const plan = planRegenerate(convo && convo.messages, msgIndex);
    const userMsgEl = aiMsgEl.previousElementSibling;
    if (!plan || !userMsgEl || !userMsgEl.classList.contains('user-message')) {
      if (originalRegenerate) originalRegenerate.call(window, button);
      return;
    }
    const textEl = userMsgEl.querySelector('.user-message-text');
    const userContent = (textEl ? textEl.textContent : userMsgEl.textContent).trim();
    if (!userContent) return;

    // Hide later turns while generating: dropped on success, restored on failure.
    const domMessages = Array.from(chatBox.querySelectorAll('.message'));
    const domIdx = domMessages.indexOf(aiMsgEl);
    const laterEls = domIdx >= 0 ? domMessages.slice(domIdx + 1) : [];
    laterEls.forEach((el) => el.classList.add('version-hidden'));
    aiMsgEl.remove();

    const loadingMessageId = addLoadingMessage();
    setSendLoading(true);
    const seq = ++regenSeq;
    pendingRegen = {
      seq,
      convoId: activeConversationId,
      msg,
      loadingMessageId,
      userMsgEl,
      laterEls,
    };

    await doFetch(userContent, loadingMessageId, plan.editIndex, plan.history);

    const p = pendingRegen;
    if (p && p.seq === seq) {
      // No reply was saved (error/stop before text): put the old reply back.
      pendingRegen = null;
      if (activeConversationId === p.convoId && chatBox.contains(p.userMsgEl)) {
        const errEl = document.getElementById(loadingMessageId);
        const restored = document.createElement('div');
        restored.className = 'message ai-message';
        p.userMsgEl.insertAdjacentElement('afterend', restored);
        if (errEl && errEl.parentNode === chatBox) errEl.remove();
        p.laterEls.forEach((el) => el.classList.remove('version-hidden'));
        await renderActiveVersion(restored, p.msg);
      }
    }
  }

  chatBox.addEventListener('click', (e) => {
    const btn = e.target.closest ? e.target.closest('.version-btn') : null;
    if (!btn || !chatBox.contains(btn) || btn.disabled) return;
    e.preventDefault();
    if (isStreaming()) return;
    const aiMsgEl = btn.closest('.ai-message');
    const msg = aiMsgEl && aiMsgEl._msg;
    if (!msg) return;
    const delta = btn.classList.contains('version-prev') ? -1 : 1;
    if (!setActiveVersion(msg, activeVersion(msg) + delta)) return;
    const convo = currentConvo();
    if (convo) {
      convo.tokenCount = calculateConversationTokens(convo.messages);
      renderConversationList();
    }
    saveAllConversations();
    renderActiveVersion(aiMsgEl, msg);
  });

  Object.assign(globalThis.FeatVersions, { decorate, commitRegen, onTurnSaved });
  window.regenerateResponse = regenerateVersioned;
})();
