    function sendMessageHandler() {
      stopSpeech();
      const placeholderEl = getPlaceholder();
      if (placeholderEl) placeholderEl.style.display = 'none';

      const userMessage = userInput.value.trim();
      if (!userMessage) return;
      if (userMessage.length > MAX_CHARS) {
        showToast('Message is too long. Max ' + MAX_CHARS + ' characters.', 'error');
        return;
      }

      addUserMessage(userMessage, false); // Don't save yet - will save in doFetch after success
      const loadingMessageId = addLoadingMessage();
      userInput.value = '';
      updateCharCounter();
      resizeInput();
      setDraftForActiveConversation('');
      setSendLoading(true);
      doFetch(userMessage, loadingMessageId);
    }

    function addUserMessage(message, save = true) {
      const messageDiv = document.createElement('div');
      messageDiv.className = 'message user-message';
      messageDiv.innerHTML = `
        <div class="user-message-inner">
          <span class="user-message-text">${escapeHtml(message)}</span>
          <span class="user-message-actions">
            <button type="button" class="icon-btn edit-btn" aria-label="Edit message">${ICON_TEMPLATES.edit}</button>
          </span>
        </div>
      `;
      chatBox.appendChild(messageDiv);
      const editBtn = messageDiv.querySelector('.edit-btn');
      if (editBtn) editBtn.addEventListener('click', () => startEditMessage(editBtn));
      if (save) {
        updateActiveConversation(message, null);
      }
      scrollToBottom();
    }

    function escapeHtml(text) {
      const div = document.createElement('div');
      div.textContent = text;
      return div.innerHTML;
    }

    function addLoadingMessage() {
      const messageId = 'loading-' + Date.now();
      const messageDiv = document.createElement('div');
      messageDiv.id = messageId;
      messageDiv.className = 'message ai-message loading-yet';
      messageDiv.innerHTML = '<span class="typing-dot"></span><span class="typing-dot"></span><span class="typing-dot"></span>';
      chatBox.appendChild(messageDiv);
      scrollToBottom();
      return messageId;
    }

    function deleteMessage(button) {
      const msgEl = button.closest('.message');
      if (!msgEl) return;
      const messages = Array.from(chatBox.querySelectorAll('.message'));
      const idx = messages.indexOf(msgEl);
      if (idx < 0) return;
      const isUser = msgEl.classList.contains('user-message');
      let otherEl = null;
      if (isUser && messages[idx + 1] && messages[idx + 1].classList.contains('ai-message')) {
        otherEl = messages[idx + 1];
      } else if (!isUser && messages[idx - 1] && messages[idx - 1].classList.contains('user-message')) {
        otherEl = messages[idx - 1];
      }
      
      // Remove from conversation
      if (activeConversationId && conversations[activeConversationId]) {
        const convo = conversations[activeConversationId];
        const pairIndex = isUser ? Math.floor(idx / 2) : Math.floor((idx - 1) / 2);
        convo.messages.splice(pairIndex * 2, 2);
        saveAllConversations();
      }
      
      // Remove from DOM
      msgEl.remove();
      if (otherEl) otherEl.remove();
      
      // Check if empty
      const hasMessages = activeConversationId && conversations[activeConversationId] && conversations[activeConversationId].messages.length > 0;
      if (!hasMessages) renderPlaceholder();
      updateScrollToBottomVisibility();
    }
    
    // Make deleteMessage globally accessible
    window.deleteMessage = deleteMessage;

     const ICON_TEMPLATES = {
       clock: '<i class="fa-regular fa-clock" aria-hidden="true"></i>',
       regenerate: '<i class="fa-solid fa-arrow-rotate-right" aria-hidden="true"></i>',
       copy: '<i class="fa-solid fa-clone" aria-hidden="true"></i>',
       speak: '<i class="fa-solid fa-volume-high" aria-hidden="true"></i>',
       edit: '<i class="fa-solid fa-pen-to-square" aria-hidden="true"></i>'
     };

    function stopSpeech() {
      if (activeSpeechUtterance) {
        speechSynthesis.cancel();
        activeSpeechUtterance = null;
      }
      if (activeSpeechButton) {
        activeSpeechButton.classList.remove('active');
        activeSpeechButton = null;
      }
    }

    function toggleSpeech(button, text) {
      if (!text) return;
      if (activeSpeechButton === button) {
        stopSpeech();
        return;
      }
      stopSpeech();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.rate = 1;
      utterance.onend = stopSpeech;
      utterance.onerror = stopSpeech;
      activeSpeechUtterance = utterance;
      activeSpeechButton = button;
      button.classList.add('active');
      speechSynthesis.speak(utterance);
    }

    function createQuickReplies() {
      const replies = [
        { label: 'Explain simpler', prompt: 'Explain that in simpler terms.' },
        { label: 'Give examples', prompt: 'Can you give a few examples?' },
        { label: 'Summarize', prompt: 'Summarize the key points briefly.' },
        { label: 'Continue', prompt: 'Please continue.' }
      ];
      const wrapper = document.createElement('div');
      wrapper.className = 'quick-replies';
      replies.forEach(({ label, prompt }) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'quick-reply';
        btn.textContent = label;
        btn.addEventListener('click', () => {
          userInput.value = prompt;
          updateCharCounter();
          resizeInput();
          setDraftForActiveConversation(prompt);
          sendMessageHandler();
        });
        wrapper.appendChild(btn);
      });
      return wrapper;
    }

    function startEditMessage(button) {
      const userMsgEl = button.closest('.user-message');
      if (!userMsgEl) return;
      const textEl = userMsgEl.querySelector('.user-message-text');
      const actionsEl = userMsgEl.querySelector('.user-message-actions');
      if (!textEl || !actionsEl) return;
      if (userMsgEl.dataset.editing === 'true') return;

      userMsgEl.dataset.editing = 'true';
      const originalText = textEl.textContent || '';

      const textarea = document.createElement('textarea');
      textarea.className = 'edit-message-textarea';
      textarea.value = originalText;

      textEl.replaceWith(textarea);
      actionsEl.innerHTML = `
        <button type="button" class="icon-btn save-edit-btn" aria-label="Save edit"><i class="fa-solid fa-check"></i></button>
        <button type="button" class="icon-btn cancel-edit-btn" aria-label="Cancel edit"><i class="fa-solid fa-xmark"></i></button>
      `;

      const saveBtn = actionsEl.querySelector('.save-edit-btn');
      const cancelBtn = actionsEl.querySelector('.cancel-edit-btn');

      const restoreView = (value) => {
        const span = document.createElement('span');
        span.className = 'user-message-text';
        span.textContent = value;
        textarea.replaceWith(span);
        actionsEl.innerHTML = `<button type="button" class="icon-btn edit-btn" aria-label="Edit message">${ICON_TEMPLATES.edit}</button>`;
        const editBtn = actionsEl.querySelector('.edit-btn');
        if (editBtn) editBtn.addEventListener('click', () => startEditMessage(editBtn));
        userMsgEl.dataset.editing = 'false';
      };

      const saveEdit = () => {
        const newText = textarea.value.trim();
        if (!newText) {
          restoreView(originalText);
          return;
        }
        applyEditedMessage(userMsgEl, newText);
        restoreView(newText);
      };

      if (saveBtn) saveBtn.addEventListener('click', saveEdit);
      if (cancelBtn) cancelBtn.addEventListener('click', () => restoreView(originalText));
      textarea.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) saveEdit();
        if (e.key === 'Escape') restoreView(originalText);
      });
      textarea.focus();
      textarea.selectionStart = textarea.selectionEnd = textarea.value.length;
    }

    function applyEditedMessage(userMsgEl, newText) {
      if (!activeConversationId || !conversations[activeConversationId]) return;
      const messages = Array.from(chatBox.querySelectorAll('.message'));
      const idx = messages.indexOf(userMsgEl);
      if (idx < 0) return;

      const convo = conversations[activeConversationId];
      convo.messages = convo.messages.slice(0, idx);
      if (idx === 0) {
        convo.title = generateTitle(newText);
      }
      saveAllConversations();

      messages.slice(idx).forEach(el => el.remove());
      addUserMessage(newText, false);
      const loadingMessageId = addLoadingMessage();
      setSendLoading(true);
      doFetch(newText, loadingMessageId);
    }

    function createAiMessageFooter(timestamp, showRegenerate = true, speechText = '', answeredBy = '') {
      const footer = document.createElement('div');
      footer.className = 'ai-message-footer';

      const timeSpan = document.createElement('span');
      timeSpan.className = 'ai-message-time';
      timeSpan.innerHTML = `${ICON_TEMPLATES.clock}<span>${timestamp}</span>`;
      if (answeredBy) {
        const providerSpan = document.createElement('span');
        providerSpan.className = 'ai-message-provider';
        providerSpan.textContent = 'via ' + answeredBy;
        timeSpan.appendChild(providerSpan);
      }

      const actions = document.createElement('span');
      actions.className = 'ai-message-actions';

      if (showRegenerate) {
        const regenBtn = document.createElement('button');
        regenBtn.type = 'button';
        regenBtn.className = 'icon-btn regenerate-btn';
        regenBtn.setAttribute('aria-label', 'Regenerate response');
        regenBtn.innerHTML = ICON_TEMPLATES.regenerate;
        regenBtn.addEventListener('click', () => regenerateResponse(regenBtn));
        actions.appendChild(regenBtn);
      }

      if (speechText && 'speechSynthesis' in window) {
        const speakBtn = document.createElement('button');
        speakBtn.type = 'button';
        speakBtn.className = 'icon-btn speak-btn';
        speakBtn.setAttribute('aria-label', 'Read aloud');
        speakBtn.innerHTML = ICON_TEMPLATES.speak;
        speakBtn.addEventListener('click', () => toggleSpeech(speakBtn, speechText));
        actions.appendChild(speakBtn);
      }

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'icon-btn copy-btn';
      copyBtn.setAttribute('aria-label', 'Copy response');
      copyBtn.innerHTML = ICON_TEMPLATES.copy;
      copyBtn.addEventListener('click', () => copyMessage(copyBtn));

      actions.appendChild(copyBtn);

      footer.appendChild(timeSpan);
      footer.appendChild(actions);
      return footer;
    }

    function installCodeCopyButtons(container = document) {
      if (window.CodeBlocks) return; // feat-code-blocks.js adds the code-block header instead
      container.querySelectorAll('pre').forEach(pre => {
        if (pre.dataset.hasCopyBtn) return;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'code-copy-btn';
        btn.setAttribute('aria-label', 'Copy code block');
        btn.innerHTML = '<i class="fa-solid fa-copy"></i>';
        btn.addEventListener('click', () => {
          const text = pre.innerText || pre.textContent;
          navigator.clipboard.writeText(text).then(() => {
            showToast('Code copied to clipboard!');
          }).catch(() => {
            showToast('Unable to copy code', 'error');
          });
        });
        pre.appendChild(btn);
        pre.dataset.hasCopyBtn = 'true';
      });
    }

    async function addAIMessage(content, save = true) {
      const messageDiv = document.createElement('div');
      messageDiv.className = 'message ai-message';
      
      const aiMessageContent = document.createElement('div');
      aiMessageContent.className = 'ai-message-content';
      const timestamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      const contentDiv = document.createElement('div');
      await loadMarked();
      contentDiv.innerHTML = marked.parse(content);
      aiMessageContent.appendChild(contentDiv);
      aiMessageContent.appendChild(createAiMessageFooter(timestamp, true, contentDiv.textContent || ''));
      aiMessageContent.appendChild(createQuickReplies());
      messageDiv.appendChild(aiMessageContent);
      chatBox.appendChild(messageDiv);

      if (typeof Prism !== 'undefined') {
        installCodeCopyButtons(contentDiv);
        contentDiv.querySelectorAll('pre code').forEach(el => Prism.highlightElement(el));
      }
      scrollToBottom();
    }

    async function replaceLoadingMessage(messageId, content, showRegenerate = true) {
      const loadingElement = document.getElementById(messageId);
      if (!loadingElement) return;
      loadingElement.classList.remove('loading-yet');
      loadingElement.classList.add('ai-message');

      const aiMessageContent = document.createElement('div');
      aiMessageContent.className = 'ai-message-content';
      const timestamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      const contentDiv = document.createElement('div');
      await loadMarked();
      contentDiv.innerHTML = marked.parse(content);
      aiMessageContent.appendChild(contentDiv);
      aiMessageContent.appendChild(createAiMessageFooter(timestamp, showRegenerate, contentDiv.textContent || ''));
      aiMessageContent.appendChild(createQuickReplies());
      loadingElement.appendChild(aiMessageContent);

      if (typeof Prism !== 'undefined') {
        contentDiv.querySelectorAll('pre code').forEach(el => Prism.highlightElement(el));
      }
      scrollToBottom();
    }
    function regenerateResponse(button) {
      const aiMsgEl = button.closest('.ai-message');
      if (!aiMsgEl) return;
      
      // Get all messages in the chat
      const messages = Array.from(chatBox.querySelectorAll('.message'));
      const idx = messages.indexOf(aiMsgEl);
      if (idx < 1) return;
      
      // Get the user message before this AI message
      const userMsgEl = messages[idx - 1];
      const textEl = userMsgEl.querySelector('.user-message-text');
      const userContent = (textEl ? textEl.textContent : userMsgEl.textContent).trim();
      
      // Remove the messages from the conversation
      if (activeConversationId && conversations[activeConversationId]) {
        const convo = conversations[activeConversationId];
        const pairIndex = Math.floor((idx - 1) / 2);
        convo.messages.splice(pairIndex * 2, 2);
        saveAllConversations();
      }
      
      // Remove from DOM
      userMsgEl.remove();
      aiMsgEl.remove();
      
      // Check if conversation is empty
      const hasMessages = activeConversationId && conversations[activeConversationId] && conversations[activeConversationId].messages.length > 0;
      if (!hasMessages) renderPlaceholder();
      
      // Regenerate the response
      addUserMessage(userContent, false);
      const loadingMessageId = addLoadingMessage();
      setSendLoading(true);
      doFetch(userContent, loadingMessageId);
    }
    
    // Make functions globally accessible for onclick handlers
    window.regenerateResponse = regenerateResponse;

    function copyMessage(button) {
      const messageContent = button.closest('.ai-message').querySelector('.ai-message-content > div:last-child');
      const textToCopy = messageContent ? (messageContent.textContent || messageContent.innerText) : '';
      copyToClipboard(textToCopy, button, '📋 Copy');
    }
    
    window.copyMessage = copyMessage;
    
    function copyToClipboard(text, button, resetLabel) {
      navigator.clipboard.writeText(text).then(() => {
        showToast('Message copied to clipboard!');
      button.innerHTML = '<i class="fa-solid fa-check"></i>';
      button.style.background = 'var(--success-color)';
      setTimeout(() => { button.innerHTML = resetLabel; button.style.background = ''; }, 2000);
      }).catch(() => showToast('Failed to copy message', 'error'));
    }

    function showToast(message, type = 'success', opts = {}) {
      const options = (typeof opts === 'string' || opts === null)
        ? { retryMessage: opts }
        : (opts || {});
      const { retryMessage = null, actionLabel, actionHandler, duration } = options;
      const hasActions = Boolean(retryMessage || (actionLabel && actionHandler));
      const toast = document.createElement('div');
      toast.className = 'toast toast-' + type + (hasActions ? ' toast-with-action' : '');
      toast.setAttribute('role', 'status');
      toast.appendChild(document.createTextNode(message));

      if (retryMessage) {
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'toast-retry';
        retryBtn.textContent = 'Retry';
        retryBtn.addEventListener('click', () => {
          toast.remove();
          if (lastFailedUserMessage) {
            addUserMessage(lastFailedUserMessage, false);
            const loadingMessageId = addLoadingMessage();
            setSendLoading(true);
            doFetch(lastFailedUserMessage, loadingMessageId);
          }
        });
        toast.appendChild(retryBtn);
      }

      if (actionLabel && typeof actionHandler === 'function') {
        const actionBtn = document.createElement('button');
        actionBtn.type = 'button';
        actionBtn.className = 'toast-action';
        actionBtn.textContent = actionLabel;
        actionBtn.addEventListener('click', () => {
          toast.remove();
          actionHandler();
        });
        toast.appendChild(actionBtn);
      }

      document.body.appendChild(toast);
      const autoRemoveDelay = duration ?? (hasActions ? 8000 : 3000);
      setTimeout(() => toast.remove(), autoRemoveDelay);
    }

    function showInstallPromptToast() {
      if (!deferredPrompt || !isMobileDevice) return;
      showToast('Install Chat Assistant Box for quick access', 'info', {
        actionLabel: 'Install',
        actionHandler: async () => {
          try {
            const promptEvent = deferredPrompt;
            deferredPrompt = null;
            promptEvent.prompt();
            const choiceResult = await promptEvent.userChoice;
            showToast(
              choiceResult.outcome === 'accepted'
                ? 'Thanks for installing Chat Assistant Box!'
                : 'Install dismissed',
              choiceResult.outcome === 'accepted' ? 'success' : 'error'
            );
          } catch (error) {
            console.error('Install prompt error:', error);
            showToast('Unable to open install prompt', 'error');
          }
        },
        duration: 5000
      });
    }

    window.addEventListener('beforeinstallprompt', (event) => {
      if (!isMobileDevice) return;
      event.preventDefault();
      deferredPrompt = event;
      showInstallPromptToast();
    });

    window.addEventListener('appinstalled', () => {
      deferredPrompt = null;
      showToast('Chat Assistant Box installed! Launch from your home screen anytime.', 'success');
    });

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker
        .register('/sw.js')
        .then(() => {
          console.log('Service worker registered.');
        })
        .catch((error) => {
          console.warn('Service worker registration failed:', error);
        });
    }

    function downloadExport(blob, filename) {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
    }

    function exportChat(format) {
      const messages = getActiveConversationHistory();
      if (!messages || messages.length === 0) {
        showToast('No messages to export', 'error');
        return;
      }
      const dateStr = new Date().toISOString().split('T')[0];
      const exportData = {
        timestamp: new Date().toISOString(),
        messages: messages,
        totalMessages: messages.length
      };
      const jsonData = JSON.stringify(exportData, null, 2);
      const textData = messages.map(m => (m.role === 'user' ? 'You' : 'AI') + ': ' + m.content).join('\n\n');
      const mdData = messages.map(m => (m.role === 'user' ? '**You:**' : '**AI:**') + '\n\n' + m.content).join('\n\n---\n\n');

      if (format === 'json' || format === 'all') downloadExport(new Blob([jsonData], { type: 'application/json' }), 'chat-assistant-box-chat-' + dateStr + '.json');
      if (format === 'txt' || format === 'all') downloadExport(new Blob([textData], { type: 'text/plain' }), 'chat-assistant-box-chat-' + dateStr + '.txt');
      if (format === 'md' || format === 'all') downloadExport(new Blob([mdData], { type: 'text/markdown' }), 'chat-assistant-box-chat-' + dateStr + '.md');
      showToast(format === 'all' ? 'Chat exported (JSON, TXT, Markdown)!' : 'Exported as ' + format.toUpperCase() + '!');
    }

    function updateCharCounter() {
      const length = userInput.value.length;
      if (charCounter) {
        charCounter.textContent = length + ' / ' + MAX_CHARS;
        charCounter.classList.toggle('warning', length > MAX_CHARS * 0.8);
        charCounter.classList.toggle('danger', length > MAX_CHARS * 0.95);
      }
      sendButton.disabled = sendButton.getAttribute('aria-busy') === 'true' || length > MAX_CHARS;
    }

    function renderPlaceholder() {
      const wrap = document.createElement('div');
      wrap.className = 'placeholder-message';
      wrap.id = 'placeholder-wrap';
      wrap.innerHTML = '<span>Start a conversation by typing a message...</span>' +
        '<div class="suggested-prompts" id="suggested-prompts">' +
        '<button type="button" class="suggested-prompt" data-prompt="Explain quantum computing in simple terms">Explain quantum computing</button>' +
        '<button type="button" class="suggested-prompt" data-prompt="Write a short haiku about coding">Write a haiku</button>' +
        '<button type="button" class="suggested-prompt" data-prompt="Help me debug: my function returns undefined">Debug this code</button>' +
        '<button type="button" class="suggested-prompt" data-prompt="Summarize the key points of a long article">Summarize an article</button>' +
        '</div>';
      chatBox.appendChild(wrap);
      wrap.querySelectorAll('.suggested-prompt').forEach(btn => {
        btn.addEventListener('click', () => {
          userInput.value = btn.dataset.prompt || '';
          userInput.focus();
          updateCharCounter();
          sendMessageHandler();
        });
      });
    }

    function clearChat() {
      // Create a new conversation
      const newId = createConversation();
      switchConversation(newId);
      saveAllConversations();
      userInput.value = '';
      userInput.focus();
      updateCharCounter();
      resizeInput();
      setDraftForActiveConversation('');
    }

    function scrollToBottom() {
      const wrapper = document.getElementById('chat-wrapper');
      if (wrapper) wrapper.scrollTo({ top: wrapper.scrollHeight, behavior: 'smooth' });
      updateScrollToBottomVisibility();
    }

    function updateScrollToBottomVisibility() {
      const wrapper = document.getElementById('chat-wrapper');
      if (!wrapper || !scrollToBottomBtn) return;
      const threshold = 100;
      const nearBottom = wrapper.scrollHeight - wrapper.scrollTop - wrapper.clientHeight < threshold;
      const hasMessages = activeConversationId && conversations[activeConversationId] && conversations[activeConversationId].messages.length > 0;
      scrollToBottomBtn.classList.toggle('visible', !nearBottom && hasMessages);
      const shouldHideInput = inputContainer && !nearBottom && hasMessages;
      if (inputContainer && shouldHideInput !== isInputHiddenForReading) {
        isInputHiddenForReading = shouldHideInput;
        inputContainer.classList.toggle('hidden', shouldHideInput);
        updateInputOffset();
        updateChatWrapperPadding();
      }
    }
