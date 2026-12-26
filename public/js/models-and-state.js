    const STORAGE_KEY = 'quickgpt_conversations';
    const THEME_KEY = 'quickgpt_theme';
    const ACTIVE_CONVO_KEY = 'quickgpt_active_conversation';
    const API_CONFIG_KEY = 'quickgpt_api_config';
    const SIDEBAR_STATE_KEY = 'quickgpt_sidebar_collapsed';
    const DRAFTS_KEY = 'quickgpt_drafts';
    const MAX_CHARS = 2000;
    const APP_VERSION = '1.0.0-dev';
    const APP_PATCH = 'patch-2';

    // --- Model alias registry -----------------------------------------------
    // Aliases are resolved by llm-gateway. Fallback list: replaced by the live
    // list from GET /api/models (fired async after textarea focus).
    const MODELS = [
      { slug: 'fast',  label: 'Fast',  vision: false },
      { slug: 'smart', label: 'Smart', vision: true },
    ];
    const DEFAULT_MODEL = 'fast';
    function isKnownModel(slug) { return MODELS.some(m => m.slug === slug); }
    const isMobileDevice = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent || '');
    
    // Conversation management
    let conversations = {};
    let activeConversationId = null;
    let currentAbortController = null;
    let lastFailedUserMessage = null;
    let drafts = {};

    const userInput = document.getElementById('user-input');
    const chatBox = document.getElementById('chat-box');
    const chatWrapper = document.getElementById('chat-wrapper');
    const sendButton = document.getElementById('send-button');
    const stopButton = document.getElementById('stop-button');
    const clearChatBtn = document.getElementById('clear-chat-btn');
    const exportChatBtn = document.getElementById('export-chat-btn');
    const exportMenu = document.getElementById('export-menu');
    const scrollToBottomBtn = document.getElementById('scroll-to-bottom-btn');
    const themeToggle = document.getElementById('theme-toggle');
    const charCounter = document.getElementById('char-counter');
    const sidebar = document.getElementById('sidebar');
    const sidebarToggle = document.getElementById('sidebar-toggle');
    const sidebarToggleMobile = document.getElementById('sidebar-toggle-mobile');
    const sidebarBackdrop = document.getElementById('sidebar-backdrop');
    const conversationList = document.getElementById('conversation-list');
    const conversationSearch = document.getElementById('conversation-search');
    const newConversationBtn = document.getElementById('new-conversation-btn');
    const settingsBtn = document.getElementById('settings-btn');
    const settingsModal = document.getElementById('settings-modal');
    const settingsClose = document.getElementById('settings-close');
    const modelSelect = document.getElementById('model-select');
    const headerModelSelect = document.getElementById('header-model-selector');
    const exportAllBtn = document.getElementById('export-all-btn');
    const importDataBtn = document.getElementById('import-data-btn');
    const importFileInput = document.getElementById('import-file-input');
    const clearAllDataBtn = document.getElementById('clear-all-data-btn');
    const importConversationsBtn = document.getElementById('import-conversations-btn');

    let versionToastShown = false;
    let deferredPrompt = null;
    let keyboardOffsetTimer = null;
    let inputOffsetTimer = null;
    let activeSpeechUtterance = null;
    let activeSpeechButton = null;
    let isInputHiddenForReading = false;
    const CHAT_WRAPPER_HIDDEN_PADDING = 'calc(20px + env(safe-area-inset-bottom, 0px))';

    function updateKeyboardOffset() {
      if (!window.visualViewport) return;
      const viewport = window.visualViewport;
      const keyboardHeight = Math.max(
        0,
        window.innerHeight - viewport.height - viewport.offsetTop
      );
      document.documentElement.style.setProperty('--keyboard-offset', `${keyboardHeight}px`);
    }

    function scheduleKeyboardOffsetUpdate() {
      if (keyboardOffsetTimer) return;
      keyboardOffsetTimer = setTimeout(() => {
        keyboardOffsetTimer = null;
        updateKeyboardOffset();
      }, 100);
    }

    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', scheduleKeyboardOffsetUpdate);
      window.visualViewport.addEventListener('scroll', scheduleKeyboardOffsetUpdate);
      scheduleKeyboardOffsetUpdate();
    }

    function updateInputOffset() {
      if (!inputContainer) return;
      const height = inputContainer.offsetHeight || 0;
      document.documentElement.style.setProperty('--input-offset', `${height}px`);
      updateChatWrapperPadding();
    }

    function scheduleInputOffsetUpdate() {
      if (inputOffsetTimer) return;
      inputOffsetTimer = setTimeout(() => {
        inputOffsetTimer = null;
        updateInputOffset();
      }, 60);
    }

    window.addEventListener('resize', scheduleInputOffsetUpdate);
    userInput.addEventListener('input', scheduleInputOffsetUpdate);
    scheduleInputOffsetUpdate();

    function updateChatWrapperPadding() {
      if (!chatWrapper) return;
      if (isInputHiddenForReading) {
        chatWrapper.style.paddingBottom = CHAT_WRAPPER_HIDDEN_PADDING;
        return;
      }
      chatWrapper.style.paddingBottom = '';
    }

    function resizeInput() {
      if (!userInput) return;
      userInput.style.height = 'auto';
      userInput.style.height = Math.min(userInput.scrollHeight, 200) + 'px';
      scheduleInputOffsetUpdate();
    }

    function loadDrafts() {
      try {
        const stored = localStorage.getItem(DRAFTS_KEY);
        if (stored) drafts = JSON.parse(stored);
      } catch (e) {
        console.error('Failed to load drafts:', e);
      }
    }

    function saveDrafts() {
      try {
        localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts));
      } catch (e) {
        console.error('Failed to save drafts:', e);
      }
    }

    function setDraftForActiveConversation(text) {
      if (!activeConversationId) return;
      drafts[activeConversationId] = text;
      saveDrafts();
    }

    function getDraftForConversation(conversationId) {
      return drafts[conversationId] || '';
    }

    function applyDraftToInput(conversationId) {
      const draft = getDraftForConversation(conversationId);
      userInput.value = draft;
      updateCharCounter();
      resizeInput();
    }
    // Chat configuration
    let apiConfig = {
      model: DEFAULT_MODEL,
      systemPrompt: ''
    };

    function loadApiConfig() {
      try {
        const stored = localStorage.getItem(API_CONFIG_KEY);
        if (stored) {
          const parsed = JSON.parse(stored) || {};
          if (typeof parsed.model === 'string') apiConfig.model = parsed.model;
          if (typeof parsed.systemPrompt === 'string') apiConfig.systemPrompt = parsed.systemPrompt;
        }
      } catch (e) {
        console.error('Failed to load API config:', e);
      }
    }

    function saveApiConfig() {
      try {
        localStorage.setItem(API_CONFIG_KEY, JSON.stringify(apiConfig));
      } catch (e) {
        console.error('Failed to save API config:', e);
      }
    }

    const systemPromptTextarea = document.getElementById('system-prompt');

    // Build a model <select> from the registry.
    function populateModelSelect(selectEl) {
      if (!selectEl) return;
      const previous = selectEl.value;
      selectEl.innerHTML = '';
      MODELS.forEach(m => selectEl.appendChild(new Option(m.label, m.slug)));
      if (previous && isKnownModel(previous)) selectEl.value = previous;
    }

    function populateAllModelSelects() {
      populateModelSelect(modelSelect);
      populateModelSelect(headerModelSelect);
    }

    // Live alias list: rebuild the dropdown from GET /api/models (fired async
    // after textarea focus, never blocking first paint).
    async function fetchModels() {
      try {
        const res = await fetch('/api/models', { method: 'GET' });
        if (!res.ok) return;
        const data = await res.json();
        if (data && Array.isArray(data.models) && data.models.length) {
          const prev = apiConfig.model;
          MODELS.length = 0;
          data.models.forEach(m => {
            if (m && (m.slug === 'fast' || m.slug === 'smart')) {
              MODELS.push({
                slug: m.slug,
                label: m.label || m.slug,
                vision: typeof m.vision === 'boolean' ? m.vision : m.slug === 'smart',
              });
            }
          });
          if (!MODELS.length) return;
          populateAllModelSelects();
          if (isKnownModel(prev)) apiConfig.model = prev;
          else if (data.defaultModel && isKnownModel(data.defaultModel)) apiConfig.model = data.defaultModel;
          else if (!isKnownModel(apiConfig.model)) apiConfig.model = MODELS[0].slug;
          updateApiUI();
        }
      } catch (e) {
        // Leave the fallback list in place; a failure surfaces as a friendly error.
      }
    }

    function updateApiUI() {
      modelSelect.value = apiConfig.model;
      if (systemPromptTextarea) systemPromptTextarea.value = apiConfig.systemPrompt || '';
      if (headerModelSelect) headerModelSelect.value = apiConfig.model;
    }
