    // Legacy functions removed - using conversation management now

    function applyTheme(theme) {
      const t = theme || 'dark';
      if (t === 'light') document.documentElement.setAttribute('data-theme', 'light');
      else document.documentElement.removeAttribute('data-theme');
      const metaTheme = document.getElementById('meta-theme-color');
      if (metaTheme) metaTheme.setAttribute('content', t === 'light' ? '#f5f5f5' : '#0f0f0f');
      try { localStorage.setItem(THEME_KEY, t); } catch (e) {}
      if (themeToggle) {
        themeToggle.innerHTML = (t === 'light') ? '<i class="fa-solid fa-sun"></i>' : '<i class="fa-solid fa-moon"></i>';
        themeToggle.setAttribute('aria-label', (t === 'light') ? 'Switch to dark mode' : 'Switch to light mode');
      }

      // Keep the model selection valid; only fall back to the default if the
      // stored alias is no longer in the registry.
      if (!isKnownModel(apiConfig.model)) {
        apiConfig.model = DEFAULT_MODEL;
        if (headerModelSelect) headerModelSelect.value = apiConfig.model;
        if (modelSelect) modelSelect.value = apiConfig.model;
        saveApiConfig();
      }
    }

    function toggleTheme() {
      const current = document.documentElement.getAttribute('data-theme');
      applyTheme(current === 'light' ? 'dark' : 'light');
    }

    sendButton.addEventListener('click', sendMessageHandler);
    stopButton.addEventListener('click', stopRequest);
    if (clearChatBtn) clearChatBtn.addEventListener('click', clearChat);
    if (themeToggle) themeToggle.addEventListener('click', toggleTheme);

    if (exportChatBtn && exportMenu) {
      exportChatBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        exportMenu.classList.toggle('visible');
        exportChatBtn.setAttribute('aria-expanded', exportMenu.classList.contains('visible') ? 'true' : 'false');
      });
      exportMenu.addEventListener('click', (e) => e.stopPropagation());
      exportMenu.querySelectorAll('[data-format]').forEach(btn => {
        btn.addEventListener('click', () => {
          exportChat(btn.dataset.format);
          exportMenu.classList.remove('visible');
          exportChatBtn.setAttribute('aria-expanded', 'false');
        });
      });
    }
    document.addEventListener('click', () => {
      exportMenu?.classList.remove('visible');
      exportChatBtn?.setAttribute('aria-expanded', 'false');
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        exportMenu?.classList.remove('visible');
        exportChatBtn?.setAttribute('aria-expanded', 'false');
      }
    });

    chatWrapper.addEventListener('scroll', updateScrollToBottomVisibility);
    scrollToBottomBtn.addEventListener('click', () => { scrollToBottom(); scrollToBottomBtn.classList.remove('visible'); });

    userInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey) {
        const sendViaKeyboard = (e.ctrlKey || e.metaKey) || !isMobileDevice;
        if (sendViaKeyboard) {
          e.preventDefault();
          if (sendButton.getAttribute('aria-busy') !== 'true' && userInput.value.length <= MAX_CHARS) {
            sendMessageHandler();
          }
        }
      }
      if (e.key === 'Escape') {
        userInput.value = '';
        updateCharCounter();
        userInput.blur();
      }
    });
    userInput.addEventListener('input', function () {
      updateCharCounter();
      resizeInput();
      setDraftForActiveConversation(userInput.value);
    });

    userInput.addEventListener('paste', (e) => {
      const text = (e.clipboardData || window.clipboardData).getData('text/plain');
      if (!text) return;
      e.preventDefault();
      const start = userInput.selectionStart;
      const end = userInput.selectionEnd;
      const val = userInput.value;
      const newVal = val.slice(0, start) + text + val.slice(end);
      if (newVal.length <= MAX_CHARS) {
        userInput.value = newVal;
        userInput.selectionStart = userInput.selectionEnd = start + text.length;
      } else {
        userInput.value = newVal.slice(0, MAX_CHARS);
        userInput.selectionStart = userInput.selectionEnd = Math.min(start + text.length, MAX_CHARS);
      }
      updateCharCounter();
      resizeInput();
      setDraftForActiveConversation(userInput.value);
    });

    document.addEventListener('keydown', function (e) {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault();
        clearChat();
      }
    });

    document.getElementById('suggested-prompts').addEventListener('click', function (e) {
      const btn = e.target.closest('.suggested-prompt');
      if (!btn) return;
      userInput.value = btn.dataset.prompt || '';
      userInput.focus();
      updateCharCounter();
      sendMessageHandler();
    });

    // Sidebar toggle
    function toggleSidebar() {
      sidebar.classList.toggle('collapsed');
      sidebarBackdrop.classList.toggle('active');
      const isCollapsed = sidebar.classList.contains('collapsed');
      try {
        localStorage.setItem(SIDEBAR_STATE_KEY, isCollapsed ? 'true' : 'false');
      } catch (e) {
        console.error('Failed to save sidebar state:', e);
      }
    }
    
    // Close sidebar when clicking backdrop
    sidebarBackdrop.addEventListener('click', () => {
      if (!sidebar.classList.contains('collapsed')) {
        toggleSidebar();
      }
    });
    
    sidebarToggle.addEventListener('click', toggleSidebar);
    sidebarToggleMobile.addEventListener('click', toggleSidebar);
    
    // New conversation button
    newConversationBtn.addEventListener('click', clearChat);

    // Initialize
    populateAllModelSelects();
    loadApiConfig();

    if (!isKnownModel(apiConfig.model)) apiConfig.model = DEFAULT_MODEL;
    loadDrafts();
    
    // Restore sidebar state - default to collapsed on all screens
    try {
      const savedState = localStorage.getItem(SIDEBAR_STATE_KEY);
      if (savedState === 'true' || savedState === null) {
        // User previously collapsed it or first visit - start collapsed
        sidebar.classList.add('collapsed');
        sidebarBackdrop.classList.remove('active');
      } else if (savedState === 'false') {
        // User previously expanded it, keep it expanded
        sidebar.classList.remove('collapsed');
        sidebarBackdrop.classList.add('active');
      }
    } catch (e) {
      // Fallback: start collapsed
      sidebar.classList.add('collapsed');
      sidebarBackdrop.classList.remove('active');
    }
    
    userInput.focus();
    updateCharCounter();
    applyTheme(localStorage.getItem(THEME_KEY) || 'dark');
    // Reflect the stored model in every selector now that options exist.
    if (modelSelect) modelSelect.value = apiConfig.model;
    if (headerModelSelect) headerModelSelect.value = apiConfig.model;
    loadAllConversations();
    updateScrollToBottomVisibility();
    // Non-blocking: refresh the model alias list from the Worker.
    fetchModels();
    // Non-blocking: restore session (if any) and sync conversations. Runs after
    // the textarea is already focused/typeable, so it never blocks instant write.
    initAuth();
