    // Settings Modal
    function openSettings() {
      updateApiUI();
      settingsModal.classList.add('active');
      document.body.style.overflow = 'hidden';
    }

    function closeSettings() {
      settingsModal.classList.remove('active');
      document.body.style.overflow = '';
    }

    settingsBtn.addEventListener('click', openSettings);
    settingsClose.addEventListener('click', closeSettings);
    settingsModal.addEventListener('click', (e) => {
      if (e.target === settingsModal) closeSettings();
    });

    // Model selector
    modelSelect.addEventListener('change', () => {
      apiConfig.model = modelSelect.value;
      if (headerModelSelect) headerModelSelect.value = modelSelect.value;
      saveApiConfig();
    });
    
    // Header model selector
    if (headerModelSelect) {
      headerModelSelect.addEventListener('change', () => {
        apiConfig.model = headerModelSelect.value;
        modelSelect.value = headerModelSelect.value;
        saveApiConfig();
      });
    }

    // System prompt textarea
    if (systemPromptTextarea) {
      systemPromptTextarea.addEventListener('blur', () => {
        apiConfig.systemPrompt = systemPromptTextarea.value.trim();
        saveApiConfig();
      });
    }

    // Export/Import Data
    function exportAllData() {
      const data = {
        version: '2.0',
        exportDate: new Date().toISOString(),
        conversations: conversations,
        // Folders are local-only (folderId on conversations, folders list here).
        folders: window.FeatFolders ? window.FeatFolders.getFolders() : undefined,
        apiConfig: { ...apiConfig },
        theme: localStorage.getItem(THEME_KEY)
      };
      
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `chat-assistant-box-backup-${Date.now()}.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast('Data exported successfully!', 'success');
    }

    function importData(file) {
      const reader = new FileReader();
      reader.onload = (e) => {
        try {
          const data = JSON.parse(e.target.result);
          
          if (!data.conversations) {
            showToast('Invalid backup file', 'error');
            return;
          }

          // Smart merge: keep conversations that don't exist in import
          const importedConvos = data.conversations;
          const existingIds = Object.keys(conversations);
          const importedIds = Object.keys(importedConvos);
          
          // Find unique conversations in current data
          const uniqueExisting = existingIds.filter(id => !importedIds.includes(id));
          
          // Merge: imported + unique existing
          const merged = { ...importedConvos };
          uniqueExisting.forEach(id => {
            merged[id] = conversations[id];
          });
          
          // Backups from before folders have no data.folders; mergeFolders keeps
          // existing local folders and updates names on matching ids.
          if (window.FeatFolders) window.FeatFolders.importFolders(data.folders);
          conversations = merged;
          saveAllConversations();
          
          // Switch to first imported conversation or create new
          const firstImportedId = importedIds[0];
          if (firstImportedId && conversations[firstImportedId]) {
            switchConversation(firstImportedId);
          } else if (Object.keys(conversations).length === 0) {
            const newId = createConversation();
            switchConversation(newId);
          }
          
          renderConversationList();
          
          const importCount = importedIds.length;
          const keptCount = uniqueExisting.length;
          showToast(`Imported ${importCount} conversations, kept ${keptCount} unique existing ones`, 'success');
          closeSettings();
        } catch (e) {
          console.error('Import error:', e);
          showToast('Failed to import data: ' + e.message, 'error');
        }
      };
      reader.readAsText(file);
    }

    if (exportAllBtn) exportAllBtn.addEventListener('click', exportAllData);
    
    if (importDataBtn) {
      importDataBtn.addEventListener('click', () => {
        importFileInput?.click();
      });
    }
    
    if (importConversationsBtn) {
      importConversationsBtn.addEventListener('click', () => {
        importFileInput?.click();
        exportMenu?.classList.remove('open');
      });
    }

    if (importFileInput) {
      importFileInput.addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (file) {
          importData(file);
          e.target.value = ''; // Reset input
        }
      });
    }
    
    if (clearAllDataBtn) {
      clearAllDataBtn.addEventListener('click', () => {
      if (!confirm('⚠️ Delete ALL conversations and settings? This cannot be undone.')) return;
      
      localStorage.clear();
      conversations = {};
      apiConfig = { model: DEFAULT_MODEL, systemPrompt: '' };
      const newId = createConversation();
      switchConversation(newId);
      showToast('All data cleared', 'success');
      closeSettings();
      location.reload();
    });
  }

    // Token estimation (rough approximation: 1 token ≈ 4 characters)
    function estimateTokens(text) {
      return Math.ceil(text.length / 4);
    }

    function calculateConversationTokens(messages) {
      let total = 0;
      messages.forEach(msg => {
        total += estimateTokens(msg.content);
      });
      return total;
    }

    function generateId() {
      return 'conv_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
    }

    function generateTitle(firstMessage) {
      // Generate title from first 40 characters of first user message
      const title = firstMessage.substring(0, 40).trim();
      return title.length < firstMessage.length ? title + '...' : title;
    }

    function formatDate(timestamp) {
      const date = new Date(timestamp);
      const now = new Date();
      const diffMs = now - date;
      const diffMins = Math.floor(diffMs / 60000);
      const diffHours = Math.floor(diffMs / 3600000);
      const diffDays = Math.floor(diffMs / 86400000);

      if (diffMins < 1) return 'Just now';
      if (diffMins < 60) return `${diffMins}m ago`;
      if (diffHours < 24) return `${diffHours}h ago`;
      if (diffDays < 7) return `${diffDays}d ago`;
      return date.toLocaleDateString();
    }

    function createConversation() {
      const id = generateId();
      conversations[id] = {
        id: id,
        title: 'New Chat',
        messages: [],
        created: Date.now(),
        updated: Date.now(),
        tokenCount: 0,
        pinned: false
      };
      ConversationStore.mirrorCreate(conversations[id]);
      return id;
    }

    async function switchConversation(conversationId) {
      if (!conversations[conversationId]) return;
      
      activeConversationId = conversationId;
      localStorage.setItem(activeConvoKey(), conversationId);
      
      // Clear current chat
      chatBox.innerHTML = '';
      
      // Load conversation messages
      const convo = conversations[conversationId];
      for (const msg of convo.messages) {
        if (msg.role === 'user') {
          addUserMessage(msg.content, false);
          if (window.FeatAttachments) window.FeatAttachments.applyStoredMessage(chatBox.lastElementChild, msg);
        } else if (msg.role === 'assistant') {
          await addAIMessage(msg.content, false, msg);
        }
      }
      
      // On mobile, respect the user's sidebar preference
      // (Don't auto-collapse, let them control it with the burger menu)
      
      // Render placeholder if empty
      if (convo.messages.length === 0) {
        renderPlaceholder();
      }

      applyDraftToInput(conversationId);
      
      // Update UI
      renderConversationList();
      scrollToBottom();
    }

    function deleteConversation(conversationId) {
      if (!confirm('Delete this conversation? This cannot be undone.')) return;
      
      delete conversations[conversationId];
      ConversationStore.mirrorDelete(conversationId);
      if (drafts[conversationId]) {
        delete drafts[conversationId];
        saveDrafts();
      }
      
      // If deleted conversation was active, switch to another or create new
      if (activeConversationId === conversationId) {
        const otherIds = Object.keys(conversations);
        if (otherIds.length > 0) {
          switchConversation(otherIds[0]);
        } else {
          const newId = createConversation();
          switchConversation(newId);
        }
      }
      
      saveAllConversations();
      renderConversationList();
    }

    function renameConversation(conversationId) {
      const convo = conversations[conversationId];
      if (!convo) return;
      const newTitle = prompt('Rename conversation', convo.title);
      if (!newTitle) return;
      convo.title = newTitle.trim().slice(0, 60) || convo.title;
      convo.titleManual = true;
      convo.updated = Date.now();
      ConversationStore.mirrorPatch(conversationId, { title: convo.title });
      saveAllConversations();
      renderConversationList();
    }

    function togglePinConversation(conversationId) {
      const convo = conversations[conversationId];
      if (!convo) return;
      convo.pinned = !convo.pinned;
      convo.updated = Date.now();
      ConversationStore.mirrorPatch(conversationId, { pinned: convo.pinned });
      saveAllConversations();
      renderConversationList();
    }

    // Conversation storage is namespaced per identity: guest uses the base key;
    // a logged-in user gets their own cache (STORAGE_KEY::<userId>). This keeps
    // guest chats intact across login/logout and makes the local store a
    // per-user offline cache (server is source of truth when logged in).
    function convStorageKey() {
      return (typeof authState !== 'undefined' && authState.user)
        ? STORAGE_KEY + '::' + authState.user.id : STORAGE_KEY;
    }
    function activeConvoKey() {
      return (typeof authState !== 'undefined' && authState.user)
        ? ACTIVE_CONVO_KEY + '::' + authState.user.id : ACTIVE_CONVO_KEY;
    }

    function saveAllConversations() {
      try {
        localStorage.setItem(convStorageKey(), JSON.stringify(conversations));
      } catch (e) {
        console.error('Failed to save conversations:', e);
      }
    }

    function loadAllConversations() {
      try {
        const stored = localStorage.getItem(convStorageKey());
        if (stored) {
          conversations = JSON.parse(stored);
          Object.values(conversations).forEach(convo => {
            if (typeof convo.pinned !== 'boolean') convo.pinned = false;
          });

          // Load active conversation
          const activeId = localStorage.getItem(activeConvoKey());
          if (activeId && conversations[activeId]) {
            activeConversationId = activeId;
          } else if (Object.keys(conversations).length > 0) {
            activeConversationId = Object.keys(conversations)[0];
          }
        }
        
        // Create first conversation if none exist. Suppressed during login
        // reload — pullAll() populates from the server (and creates one only if
        // the account has none), avoiding a stray empty "New Chat" per login.
        if (!suppressAutoCreate && Object.keys(conversations).length === 0) {
          const id = createConversation();
          activeConversationId = id;
        }
        
        // Switch to active conversation
        if (activeConversationId) {
          switchConversation(activeConversationId);
        }
      } catch (e) {
        console.error('Failed to load conversations:', e);
        // Create new conversation on error
        const id = createConversation();
        activeConversationId = id;
        switchConversation(id);
      }
    }

    function renderConversationList() {
      if (window.FeatSearch && window.FeatSearch.renderList) return window.FeatSearch.renderList();
      conversationList.innerHTML = '';
      
      // Sort by updated time (most recent first)
      const sortedIds = Object.keys(conversations).sort((a, b) => {
        const aPinned = conversations[a].pinned ? 1 : 0;
        const bPinned = conversations[b].pinned ? 1 : 0;
        if (aPinned !== bPinned) return bPinned - aPinned;
        return conversations[b].updated - conversations[a].updated;
      });

      const term = (conversationSearch?.value || '').trim().toLowerCase();
      const filteredIds = term
        ? sortedIds.filter(id => {
            const convo = conversations[id];
            const titleMatch = (convo.title || '').toLowerCase().includes(term);
            const messageMatch = convo.messages?.some(msg =>
              (msg.content || '').toLowerCase().includes(term)
            );
            return titleMatch || messageMatch;
          })
        : sortedIds;
      
      filteredIds.forEach(id => {
        const convo = conversations[id];
        const item = document.createElement('div');
        item.className = 'conversation-item' + (id === activeConversationId ? ' active' : '');
        item.onclick = (e) => {
          if (!e.target.closest('.conversation-delete') && !e.target.closest('.conversation-pin') && !e.target.closest('.conversation-rename')) {
            switchConversation(id);
          }
        };
        
        item.innerHTML = `
          <div class="conversation-title">${escapeHtml(convo.title)}</div>
          <div class="conversation-meta">
            <span class="conversation-date">${formatDate(convo.updated)}</span>
            <span class="conversation-tokens" title="Estimated tokens">⚡${convo.tokenCount}</span>
            <span class="conversation-actions">
              <button class="conversation-pin ${convo.pinned ? 'active' : ''}" onclick="event.stopPropagation(); togglePinConversation('${id}')" title="Pin"><i class="fa-solid fa-thumbtack"></i></button>
              <button class="conversation-rename" onclick="event.stopPropagation(); renameConversation('${id}')" title="Rename"><i class="fa-solid fa-pen"></i></button>
              <button class="conversation-delete" onclick="event.stopPropagation(); deleteConversation('${id}')" title="Delete">🗑️</button>
            </span>
          </div>
        `;
        
        conversationList.appendChild(item);
      });
    }

    function updateActiveConversation(userMessage, aiMessage, meta) {
      if (!activeConversationId) return;
      
      const convo = conversations[activeConversationId];
      
      // Update title from first user message (before adding messages)
      if (convo.messages.length === 0 && userMessage && !convo.titleManual) {
        convo.title = generateTitle(userMessage);
      }
      
      // Add messages (a regenerated turn is committed as a version instead)
      const regenerated = window.FeatVersions && window.FeatVersions.commitRegen(activeConversationId, aiMessage, meta);
      if (!regenerated) {
        if (userMessage) {
          const userEntry = { role: 'user', content: userMessage };
          if (window.FeatAttachments) window.FeatAttachments.decorateSavedMessage(userEntry, userMessage);
          convo.messages.push(userEntry);
        }
        if (aiMessage) {
          const assistantMsg = { role: 'assistant', content: aiMessage };
          if (meta && window.FeatContinue) window.FeatContinue.applyMeta(assistantMsg, meta);
          if (meta && window.FeatWebSearch) window.FeatWebSearch.applyMeta(assistantMsg, meta);
          convo.messages.push(assistantMsg);
        }
        if (window.FeatVersions) window.FeatVersions.onTurnSaved(activeConversationId);
      }
      
      // Update token count
      convo.tokenCount = calculateConversationTokens(convo.messages);
      
      // Update timestamp
      convo.updated = Date.now();
      
      // Save
      saveAllConversations();
      renderConversationList();
      if (aiMessage && window.FeatAutoTitles && typeof window.FeatAutoTitles.onAssistantReply === 'function') {
        window.FeatAutoTitles.onAssistantReply(activeConversationId);
      }
    }

    function getActiveConversationHistory() {
      if (!activeConversationId || !conversations[activeConversationId]) {
        return [];
      }
      return conversations[activeConversationId].messages;
    }

    function getPlaceholder() {
      return document.getElementById('placeholder-wrap') || document.querySelector('.placeholder-message');
    }

    // --- Accounts + server sync (Phases 2–3) --------------------------------
    // All of this runs AFTER the instant-focus init below; nothing here blocks
    // first paint or input. Guest mode is fully functional with no account.
    const authState = { user: null };
    let suppressAutoCreate = false;

    const accountBtn = document.getElementById('account-btn');
    const accountUsername = document.getElementById('account-username');
    const authModal = document.getElementById('auth-modal');
    const authClose = document.getElementById('auth-close');
    const authForms = document.getElementById('auth-forms');
    const authAccount = document.getElementById('auth-account');
    const authAccountName = document.getElementById('auth-account-name');
    const authTabLogin = document.getElementById('auth-tab-login');
    const authTabRegister = document.getElementById('auth-tab-register');
    const authForm = document.getElementById('auth-form');
    const authUsername = document.getElementById('auth-username');
    const authPassword = document.getElementById('auth-password');
    const authEmail = document.getElementById('auth-email');
    const authSubmit = document.getElementById('auth-submit');
    const authGuest = document.getElementById('auth-guest');
    const authLogout = document.getElementById('auth-logout');
    let authMode = 'login';

    async function api(method, path, body) {
      try {
        const opts = { method, headers: {}, credentials: 'same-origin' };
        if (body !== undefined) {
          opts.headers['Content-Type'] = 'application/json';
          opts.body = JSON.stringify(body);
        }
        const res = await fetch(path, opts);
        const data = await res.json().catch(() => ({}));
        return { ok: res.ok, status: res.status, data };
      } catch (e) {
        return { ok: false, status: 0, data: {} };
      }
    }

    function updateAccountButton() {
      if (accountUsername) accountUsername.textContent = authState.user ? authState.user.username : '';
    }
    function updateAuthModalView() {
      const inn = !!authState.user;
      if (authForms) authForms.style.display = inn ? 'none' : 'block';
      if (authAccount) authAccount.style.display = inn ? 'block' : 'none';
      if (inn && authAccountName) authAccountName.textContent = authState.user.username;
    }
    function setAuthMode(mode) {
      authMode = mode;
      authTabLogin.classList.toggle('active', mode === 'login');
      authTabRegister.classList.toggle('active', mode === 'register');
      authEmail.style.display = mode === 'register' ? 'block' : 'none';
      authSubmit.textContent = mode === 'register' ? 'Register' : 'Log in';
      authPassword.setAttribute('autocomplete', mode === 'register' ? 'new-password' : 'current-password');
    }
    function openAuthModal() {
      updateAuthModalView();
      authModal.classList.add('active');
      document.body.style.overflow = 'hidden';
      if (!authState.user) setTimeout(() => authUsername.focus(), 50);
    }
    function closeAuthModal() {
      authModal.classList.remove('active');
      document.body.style.overflow = '';
    }

    // Reset the in-memory store and reload from the current identity's cache.
    function reloadConversations() {
      conversations = {};
      activeConversationId = null;
      chatBox.innerHTML = '';
      loadAllConversations();
    }

    // Offer to import guest chats into the account (once per user).
    async function maybeOfferImport() {
      if (!authState.user) return;
      const offeredKey = 'quickgpt_import_offered::' + authState.user.id;
      if (localStorage.getItem(offeredKey)) return;
      localStorage.setItem(offeredKey, '1');
      let guest = {};
      try { guest = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}'); } catch {}
      const withMessages = Object.values(guest).filter(c => c && Array.isArray(c.messages) && c.messages.length);
      if (!withMessages.length) return;
      if (!confirm(`Import your ${withMessages.length} local chat${withMessages.length > 1 ? 's' : ''} into your account?`)) return;
      const { ok, data } = await api('POST', '/api/sync/import', { version: '2.0', conversations: guest });
      if (ok) showToast(`Imported ${data.imported} chat${data.imported === 1 ? '' : 's'}`, 'success');
      else showToast('Import failed.', 'error');
    }

    // Thin facade routing conversation writes to the server when logged in.
    // Local remains the offline cache; the server is source of truth.
    const ConversationStore = {
      mirrorCreate(convo) {
        if (!authState.user || !convo) return;
        api('POST', '/api/conversations', { id: convo.id, title: convo.title, model: convo.model || apiConfig.model });
      },
      mirrorPatch(id, fields) {
        if (!authState.user) return;
        api('PATCH', '/api/conversations/' + encodeURIComponent(id), fields);
      },
      mirrorDelete(id) {
        if (!authState.user) return;
        api('DELETE', '/api/conversations/' + encodeURIComponent(id));
      },
      async pullAll() {
        if (!authState.user) return;
        const list = await api('GET', '/api/conversations');
        if (!list.ok || !Array.isArray(list.data.conversations)) return;
        for (const meta of list.data.conversations) {
          const full = await api('GET', '/api/conversations/' + encodeURIComponent(meta.id));
          if (full.ok && full.data.conversation) {
            const c = full.data.conversation;
            const messages = c.messages || [];
            if (window.FeatVersions) window.FeatVersions.mergeSyncedMessages(conversations[c.id], messages);
            if (window.FeatAttachments) window.FeatAttachments.mergeSyncedMessages(conversations[c.id], messages);
            if (window.FeatWebSearch) window.FeatWebSearch.mergeSyncedMessages(conversations[c.id], messages);
            if (window.FeatImageGen) window.FeatImageGen.mergeSyncedMessages(conversations[c.id], messages);
            const local = conversations[c.id];
            conversations[c.id] = {
              id: c.id,
              title: c.title || 'New Chat',
              messages: messages,
              created: c.created,
              updated: c.updated,
              tokenCount: c.tokenCount || 0,
              pinned: !!c.pinned,
              // folderId and projectId are local-only: the server has no column
              // and ignores unknown fields, so keep the local cache's assignments.
              ...(local && local.folderId ? { folderId: local.folderId } : {}),
              ...(local && local.projectId ? { projectId: local.projectId } : {}),
            };
          }
        }
        saveAllConversations();
        if (activeConversationId && conversations[activeConversationId]) {
          await switchConversation(activeConversationId);
        } else {
          const ids = Object.keys(conversations);
          if (ids.length) await switchConversation(ids[0]);
        }
        renderConversationList();
      },
    };

    async function onAuthed(user, opts = {}) {
      authState.user = user;
      updateAccountButton();
      updateAuthModalView();
      if (window.FeatMemory) await window.FeatMemory.onAuth(user);
      if (window.FeatProjects) await window.FeatProjects.onAuth(user);
      closeAuthModal();
      suppressAutoCreate = true;
      reloadConversations();
      if (opts.promptImport) await maybeOfferImport();
      await ConversationStore.pullAll();
      suppressAutoCreate = false;
      // Account with no conversations yet → start a fresh one.
      if (Object.keys(conversations).length === 0) {
        const id = createConversation();
        activeConversationId = id;
        await switchConversation(id);
      }
    }

    async function submitAuth(e) {
      if (e) e.preventDefault();
      const username = authUsername.value.trim();
      const password = authPassword.value;
      const email = authEmail.value.trim();
      if (!username || !password) { showToast('Enter a username and password.', 'error'); return; }
      authSubmit.disabled = true;
      const path = authMode === 'register' ? '/api/auth/register' : '/api/auth/login';
      const body = authMode === 'register'
        ? { username, password, email: email || undefined }
        : { username, password };
      const { ok, data } = await api('POST', path, body);
      authSubmit.disabled = false;
      if (!ok) { showToast(data.error || 'Authentication failed.', 'error'); return; }
      authPassword.value = '';
      await onAuthed(data.user, { promptImport: true });
      showToast('Signed in as ' + data.user.username, 'success');
    }

    async function doLogout() {
      await api('POST', '/api/auth/logout');
      authState.user = null;
      updateAccountButton();
      updateAuthModalView();
      if (window.FeatMemory) window.FeatMemory.onLogout();
      if (window.FeatProjects) window.FeatProjects.onLogout();
      closeAuthModal();
      reloadConversations();
      showToast('Logged out', 'success');
    }

    // Non-blocking session restore: fired after focus; never gates first paint.
    async function initAuth() {
      const { ok, data } = await api('GET', '/api/auth/me');
      if (ok && data.user) await onAuthed(data.user, { promptImport: false });
    }

    if (accountBtn) accountBtn.addEventListener('click', openAuthModal);
    if (authClose) authClose.addEventListener('click', closeAuthModal);
    if (authModal) authModal.addEventListener('click', (e) => { if (e.target === authModal) closeAuthModal(); });
    if (authTabLogin) authTabLogin.addEventListener('click', () => setAuthMode('login'));
    if (authTabRegister) authTabRegister.addEventListener('click', () => setAuthMode('register'));
    if (authForm) authForm.addEventListener('submit', submitAuth);
    if (authGuest) authGuest.addEventListener('click', closeAuthModal);
    if (authLogout) authLogout.addEventListener('click', doLogout);
