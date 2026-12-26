    const inputContainer = document.querySelector('.input-container');

    function setSendLoading(loading) {
      sendButton.disabled = loading;
      sendButton.style.opacity = loading ? 0.6 : 1;
      sendButton.style.display = loading ? 'none' : '';
      stopButton.style.display = loading ? '' : 'none';
      if (inputContainer) inputContainer.classList.toggle('sending', loading);
      document.body.classList.toggle('chat-loading', loading);
      if (!loading && window.FeatVoiceMode && window.FeatVoiceMode.onReplyDone) window.FeatVoiceMode.onReplyDone();
      if (loading) {
        sendButton.setAttribute('aria-busy', 'true');
      } else {
        sendButton.innerHTML = 'Send';
        sendButton.removeAttribute('aria-busy');
      }
    }

    // The Worker streams OpenAI-compatible SSE from llm-gateway unchanged.
    function parseOpenAIStreamEvent(data) {
      const parsed = JSON.parse(data);
      const choice = parsed?.choices?.[0];
      return {
        delta: choice?.delta?.content || '',
        error: parsed?.error?.message || parsed?.error || null,
        finishReason: choice?.finish_reason || null,
      };
    }

    async function doFetch(userMessage, loadingMessageId, editIndex = null, historyOverride = null) {
      currentAbortController = new AbortController();
      const rawHistory = historyOverride || getActiveConversationHistory();
      const history = window.FeatVersions ? window.FeatVersions.historyPayload(rawHistory) : rawHistory;
      const requestMessage = window.FeatAttachments ? window.FeatAttachments.requestMessage(userMessage) : userMessage;

      const requestBody = {
        message: requestMessage,
        history: history,
        model: apiConfig.model,
        systemPrompt: apiConfig.systemPrompt,
        // Logged-in users: the Worker persists this turn to the conversation.
        // Ignored server-side for guests (no persist hook).
        conversationId: activeConversationId,
        // Edited message: the Worker truncates the saved thread at this index first.
        ...(Number.isInteger(editIndex) && editIndex >= 0 ? { editIndex } : {}),
        // Saved memories (only when the Memory switch is on).
        ...(window.FeatMemory ? window.FeatMemory.getChatPayload() : {}),
        // Web search tool (only when the globe toggle is on).
        ...(window.FeatWebSearch ? window.FeatWebSearch.getChatPayload() : {}),
        // Project context for the active chat: logged-in users send only the
        // project id (Worker loads it with an ownership check); guests send the
        // validated projectContext (capped server-side at 150KB).
        ...(window.FeatProjects ? window.FeatProjects.getChatPayload(activeConversationId) : {})
      };

      try {
        const response = await fetch('/api/chat', {
          method: 'POST',
          body: JSON.stringify(requestBody),
          headers: { 'Content-Type': 'application/json' },
          signal: currentAbortController.signal
        });

        if (!response.ok || !response.body) {
          const data = await response.json().catch(() => ({}));
          await handleResponseResult({ ok: false, status: response.status, data }, userMessage, loadingMessageId);
          return;
        }

        await streamAssistantResponse({ response, userMessage, loadingMessageId, parseEvent: parseOpenAIStreamEvent });
      } catch (error) {
        handleRequestError(error, loadingMessageId);
      }
    }

    // Consume an SSE stream into the loading bubble, rendering tokens as they
    // arrive (throttled) and finalizing markdown + highlighting on completion.
    async function streamAssistantResponse({ response, userMessage, loadingMessageId, parseEvent }) {
      await loadMarked();
      const loadingElement = document.getElementById(loadingMessageId);
      if (!loadingElement) return;

      loadingElement.classList.remove('loading-yet');
      loadingElement.classList.add('ai-message');
      loadingElement.innerHTML = '';
      const aiMessageContent = document.createElement('div');
      aiMessageContent.className = 'ai-message-content';
      const contentDiv = document.createElement('div');
      aiMessageContent.appendChild(contentDiv);
      loadingElement.appendChild(aiMessageContent);
      const answeredBy = response.headers.get('X-Gateway-Provider') || '';

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let fullText = '';
      let streamError = null;
      let aborted = false;
      let finishReason = null;
      let renderTimer = null;

      const renderNow = () => { contentDiv.innerHTML = marked.parse(fullText); scrollToBottom(); };
      const scheduleRender = () => {
        if (renderTimer) return;
        renderTimer = setTimeout(() => { renderTimer = null; renderNow(); }, 60);
      };

      try {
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
              try { parsed = parseEvent(data); } catch { parsed = null; }
              if (parsed && parsed.error) { streamError = parsed.error; streaming = false; break; }
              if (parsed && parsed.finishReason) finishReason = parsed.finishReason;
              if (parsed && parsed.delta) { fullText += parsed.delta; scheduleRender(); }
            }
            if (!streaming) break;
          }
        }
      } catch (error) {
        if (error && error.name === 'AbortError') aborted = true;
        else streamError = streamError || 'Connection error during streaming.';
      }

      if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }

      if (!fullText && aborted) {
        contentDiv.innerHTML = marked.parse('*Generation stopped.*');
        finalizeAiBubble(aiMessageContent, contentDiv, false, answeredBy);
      } else if (!fullText && streamError) {
        contentDiv.innerHTML = marked.parse('**Error:** ' + streamError);
        finalizeAiBubble(aiMessageContent, contentDiv, false, answeredBy);
        showToast(streamError, 'error');
      } else if (!fullText) {
        contentDiv.innerHTML = marked.parse('**Error:** No response from the AI.');
        finalizeAiBubble(aiMessageContent, contentDiv, false, answeredBy);
        showToast('No response from the AI.', 'error');
      } else {
        renderNow();
        finalizeAiBubble(aiMessageContent, contentDiv, true, answeredBy);
        const sources = window.FeatWebSearch ? window.FeatWebSearch.readSources(response) : [];
        updateActiveConversation(userMessage, fullText, { stopped: aborted, finishReason, sources });
        lastFailedUserMessage = null;
        if (streamError) showToast(streamError, 'error'); // partial response + late error
      }

      setSendLoading(false);
      updateCharCounter();
      scrollToBottom();
    }

    function finalizeAiBubble(aiMessageContent, contentDiv, showRegenerate, answeredBy = '') {
      const timestamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      aiMessageContent.appendChild(createAiMessageFooter(timestamp, showRegenerate, contentDiv.textContent || '', answeredBy));
      aiMessageContent.appendChild(createQuickReplies());
      if (typeof Prism !== 'undefined') {
        installCodeCopyButtons(contentDiv);
        contentDiv.querySelectorAll('pre code').forEach(el => Prism.highlightElement(el));
      }
    }

    async function handleResponseResult({ ok, status, data }, userMessage, loadingMessageId) {
      const errorMsg = data.error || (ok ? null : 'Request failed');
      const aiMessage = ok
        ? data.message
        : ('**Error:** ' + (errorMsg || 'Please try again.'));

      await replaceLoadingMessage(loadingMessageId, aiMessage);
      if (ok) {
        updateActiveConversation(userMessage, data.message);
        lastFailedUserMessage = null;
      } else {
        if (status === 429) lastFailedUserMessage = userMessage;
        showToast(errorMsg || 'Something went wrong.', 'error', status === 429 ? userMessage : null);
      }
      setSendLoading(false);
      updateCharCounter();
      scrollToBottom();
    }

    async function handleRequestError(error, loadingMessageId) {
      if (error.name === 'AbortError') {
        await replaceLoadingMessage(loadingMessageId, '*Generation stopped.*');
      } else {
        console.error('An error occurred:', error);
        await replaceLoadingMessage(loadingMessageId, 'Sorry, having trouble connecting. Please check your connection and try again.');
        showToast('Connection error. Please try again.', 'error');
      }
      setSendLoading(false);
      updateCharCounter();
      scrollToBottom();
    }

    function stopRequest() {
      if (currentAbortController) currentAbortController.abort();
    }
