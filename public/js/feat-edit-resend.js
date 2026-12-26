// Edit & resend a sent user message (item 1.1). Truncates the thread after
// the edited message, saves the new text like a normal message, and streams a
// fresh assistant reply. Pure helpers are exported for Node unit tests.
(function () {
  'use strict';

  // Index in convo.messages of the userOrdinal-th user message, or -1 when the
  // DOM message was never saved (e.g. a send that failed).
  function findEditTarget(messages, userOrdinal) {
    const list = Array.isArray(messages) ? messages : [];
    let seen = 0;
    for (let i = 0; i < list.length; i++) {
      if (list[i] && list[i].role === 'user') {
        if (seen === userOrdinal) return i;
        seen++;
      }
    }
    return -1;
  }

  // Remaining history before the edited message (everything after it is cut).
  function planEdit(messages, userOrdinal) {
    const list = Array.isArray(messages) ? messages : [];
    const index = findEditTarget(list, userOrdinal);
    return { index, history: index >= 0 ? list.slice(0, index) : list };
  }

  // Esc cancels, Cmd/Ctrl+Enter saves; plain Enter inserts a newline.
  function editKeyAction(e) {
    if (!e || e.isComposing) return null;
    if (e.key === 'Escape') return 'cancel';
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) return 'save';
    return null;
  }

  globalThis.FeatEditResend = { findEditTarget, planEdit, editKeyAction };

  if (typeof document === 'undefined') return;
  const chatBox = document.getElementById('chat-box');
  if (!chatBox) return;
  const inputEl = document.getElementById('user-input');
  const IS_MAC = /Mac|iPhone|iPad|iPod/i.test((navigator.platform || '') + ' ' + (navigator.userAgent || ''));

  let active = null;

  function isStreaming() {
    return document.body.classList.contains('chat-loading') ||
      (document.getElementById('send-button')?.getAttribute('aria-busy') === 'true');
  }

  function syncEditButtons() {
    const busy = isStreaming();
    chatBox.querySelectorAll('.edit-btn').forEach((btn) => { btn.disabled = busy; });
  }

  function startEdit(button) {
    if (isStreaming()) return;
    const userMsgEl = button.closest('.user-message');
    if (!userMsgEl || !chatBox.contains(userMsgEl)) return;
    if (userMsgEl.dataset.editing === 'true') return;
    if (active) active.cancel();

    const inner = userMsgEl.querySelector('.user-message-inner');
    const textEl = userMsgEl.querySelector('.user-message-text');
    if (!inner || !textEl) return;
    const originalNodes = Array.from(inner.childNodes);

    userMsgEl.dataset.editing = 'true';
    userMsgEl.classList.add('editing');

    const form = document.createElement('div');
    form.className = 'edit-message-form';

    const textarea = document.createElement('textarea');
    textarea.className = 'edit-message-textarea';
    textarea.value = textEl.textContent || '';
    textarea.setAttribute('aria-label', 'Edit message');
    if (typeof MAX_CHARS === 'number') textarea.maxLength = MAX_CHARS;

    const actions = document.createElement('div');
    actions.className = 'edit-message-actions';

    const hint = document.createElement('span');
    hint.className = 'edit-message-hint';
    hint.textContent = IS_MAC ? 'Esc to cancel · ⌘ + Enter to send' : 'Esc to cancel · Ctrl + Enter to send';

    const buttons = document.createElement('div');
    buttons.className = 'edit-message-buttons';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'edit-cancel-btn';
    cancelBtn.textContent = 'Cancel';

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'edit-save-btn';
    saveBtn.textContent = 'Save & Send';

    buttons.append(cancelBtn, saveBtn);
    actions.append(hint, buttons);
    form.append(textarea, actions);
    inner.classList.add('editing');
    inner.replaceChildren(form);

    const state = { cancel() {} };

    const resize = () => {
      textarea.style.height = 'auto';
      textarea.style.height = Math.min(textarea.scrollHeight, 260) + 'px';
    };
    const syncSave = () => { saveBtn.disabled = !textarea.value.trim(); };

    const cancel = () => {
      if (active !== state) return;
      active = null;
      userMsgEl.dataset.editing = 'false';
      userMsgEl.classList.remove('editing');
      inner.classList.remove('editing');
      inner.replaceChildren(...originalNodes);
      const restoredBtn = userMsgEl.querySelector('.edit-btn');
      if (restoredBtn && !restoredBtn.disabled) restoredBtn.focus();
    };
    state.cancel = cancel;

    const save = () => {
      if (active !== state || isStreaming()) return;
      const newText = textarea.value.trim();
      if (!newText) { textarea.focus(); return; }
      active = null;
      userMsgEl.dataset.editing = 'false';
      userMsgEl.classList.remove('editing');
      applyEdit(userMsgEl, newText);
    };

    saveBtn.addEventListener('click', save);
    cancelBtn.addEventListener('click', cancel);
    textarea.addEventListener('input', () => { resize(); syncSave(); });
    textarea.addEventListener('keydown', (e) => {
      const action = editKeyAction(e);
      if (!action) return;
      e.preventDefault();
      e.stopPropagation();
      if (action === 'cancel') cancel();
      else save();
    });

    active = state;
    syncSave();
    resize();
    textarea.focus();
    textarea.selectionStart = textarea.selectionEnd = textarea.value.length;
  }

  function applyEdit(userMsgEl, newText) {
    const domMessages = Array.from(chatBox.querySelectorAll('.message'));
    const domIdx = domMessages.indexOf(userMsgEl);
    if (domIdx < 0) return;
    const userOrdinal = domMessages
      .slice(0, domIdx)
      .filter((el) => el.classList.contains('user-message')).length;

    const convo = (typeof activeConversationId !== 'undefined' && activeConversationId)
      ? conversations[activeConversationId] : null;
    let editIndex = null;
    if (convo && Array.isArray(convo.messages)) {
      const plan = planEdit(convo.messages, userOrdinal);
      convo.messages = plan.history;
      if (plan.index === 0) convo.title = generateTitle(newText);
      convo.updated = Date.now();
      saveAllConversations();
      if (plan.index >= 0) editIndex = plan.index;
      if (plan.index === 0) renderConversationList();
    }

    // Cut the DOM from the edited message onward (it and everything after it).
    domMessages.slice(domIdx).forEach((el) => el.remove());
    const placeholder = document.getElementById('placeholder-wrap');
    if (placeholder) placeholder.remove();

    addUserMessage(newText, false); // saved with the reply, like a normal send
    const loadingMessageId = addLoadingMessage();
    setSendLoading(true);
    doFetch(newText, loadingMessageId, editIndex);
  }

  chatBox.addEventListener('click', (e) => {
    const btn = e.target.closest ? e.target.closest('.edit-btn') : null;
    if (!btn || !chatBox.contains(btn) || btn.disabled) return;
    e.preventDefault();
    startEdit(btn);
  });

  new MutationObserver(syncEditButtons)
    .observe(document.body, { attributes: true, attributeFilter: ['class'] });
  new MutationObserver(syncEditButtons)
    .observe(chatBox, { childList: true });
  syncEditButtons();

  globalThis.FeatEditResend.startEdit = startEdit;
})();
