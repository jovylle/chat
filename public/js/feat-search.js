    // Conversation search (item 1.5): filters the sidebar by title and message
    // text, shows a highlighted snippet of the matching message, and opens the
    // conversation scrolled to that message. Pure logic is exposed on
    // window.ChatSearch so it can be unit-tested under Node.
    (function () {
      function normalizeQuery(raw) {
        return String(raw == null ? '' : raw).trim().toLowerCase();
      }

      function highlightParts(text, query) {
        const value = String(text == null ? '' : text);
        const q = normalizeQuery(query);
        if (!q) return [{ text: value, match: false }];
        const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(escaped, 'gi');
        const parts = [];
        let last = 0;
        let m;
        while ((m = re.exec(value)) !== null) {
          if (m.index > last) parts.push({ text: value.slice(last, m.index), match: false });
          parts.push({ text: value.slice(m.index, m.index + m[0].length), match: true });
          last = m.index + m[0].length;
        }
        if (last < value.length) parts.push({ text: value.slice(last), match: false });
        return parts.length ? parts : [{ text: value, match: false }];
      }

      function buildSnippet(text, query, before = 42, after = 110) {
        const q = normalizeQuery(query);
        if (!q) return null;
        const flat = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
        const idx = flat.toLowerCase().indexOf(q);
        if (idx < 0) return null;
        let start = Math.max(0, idx - before);
        let end = Math.min(flat.length, idx + q.length + after);
        if (start > 0) {
          const nextSpace = flat.indexOf(' ', start);
          if (nextSpace !== -1 && nextSpace < idx) start = nextSpace + 1;
        }
        if (end < flat.length) {
          const prevSpace = flat.lastIndexOf(' ', end);
          if (prevSpace > idx + q.length) end = prevSpace;
        }
        return (start > 0 ? '…' : '') + flat.slice(start, end) + (end < flat.length ? '…' : '');
      }

      function searchConversations(store, rawQuery) {
        const q = normalizeQuery(rawQuery);
        const items = Object.keys(store || {}).map((id) => ({ id, convo: store[id] || {} }));
        items.sort((a, b) => {
          const ap = a.convo.pinned ? 1 : 0;
          const bp = b.convo.pinned ? 1 : 0;
          if (ap !== bp) return bp - ap;
          return (b.convo.updated || 0) - (a.convo.updated || 0);
        });
        if (!q) {
          return items.map((it) => ({ ...it, titleMatch: false, messageIndex: -1, snippet: null }));
        }
        const results = [];
        for (const it of items) {
          const title = String(it.convo.title || '');
          const titleMatch = title.toLowerCase().includes(q);
          const messages = Array.isArray(it.convo.messages) ? it.convo.messages : [];
          let messageIndex = -1;
          let snippet = null;
          for (let i = 0; i < messages.length; i++) {
            const content = String((messages[i] && messages[i].content) || '');
            if (content.toLowerCase().includes(q)) {
              messageIndex = i;
              snippet = buildSnippet(content, q);
              break;
            }
          }
          if (titleMatch || messageIndex !== -1) {
            results.push({ ...it, titleMatch, messageIndex, snippet });
          }
        }
        return results;
      }

      const ChatSearch = { normalizeQuery, highlightParts, buildSnippet, searchConversations };

      if (typeof window === 'undefined' || typeof document === 'undefined') {
        globalThis.ChatSearch = ChatSearch;
        return;
      }

      window.ChatSearch = ChatSearch;

      const searchInput = document.getElementById('conversation-search');
      const listEl = document.getElementById('conversation-list');

      function highlightHtml(text, query) {
        return ChatSearch.highlightParts(text, query)
          .map((part) => part.match
            ? '<mark class="search-hit">' + escapeHtml(part.text) + '</mark>'
            : escapeHtml(part.text))
          .join('');
      }

      async function openResult(id, messageIndex) {
        await switchConversation(id);
        if (messageIndex == null || messageIndex < 0) return;
        const msgEl = chatBox.querySelectorAll('.message')[messageIndex];
        if (!msgEl) return;
        msgEl.scrollIntoView({ block: 'center', behavior: 'auto' });
        msgEl.classList.remove('search-target-flash');
        void msgEl.offsetWidth;
        msgEl.classList.add('search-target-flash');
        setTimeout(() => msgEl.classList.remove('search-target-flash'), 1800);
      }

      function renderList() {
        if (!listEl) return;
        const query = searchInput ? searchInput.value : '';
        const results = ChatSearch.searchConversations(conversations, query);
        listEl.innerHTML = '';
        if (!results.length) {
          if (ChatSearch.normalizeQuery(query)) {
            const empty = document.createElement('div');
            empty.className = 'conversation-empty';
            empty.textContent = 'No conversations found';
            listEl.appendChild(empty);
          }
          return;
        }
        results.forEach(({ id, convo, messageIndex, snippet }) => {
          const item = document.createElement('div');
          item.className = 'conversation-item' + (id === activeConversationId ? ' active' : '');
          item.dataset.id = id;
          item.onclick = (e) => {
            if (e.target.closest('.conversation-delete') || e.target.closest('.conversation-pin') || e.target.closest('.conversation-rename')) return;
            openResult(id, messageIndex);
          };
          const snippetHtml = snippet
            ? `<div class="conversation-snippet">${highlightHtml(snippet, query)}</div>`
            : '';
          item.innerHTML = `
            <div class="conversation-title">${highlightHtml(convo.title || 'New Chat', query)}</div>
            ${snippetHtml}
            <div class="conversation-meta">
              <span class="conversation-date">${formatDate(convo.updated)}</span>
              <span class="conversation-tokens" title="Estimated tokens">⚡${convo.tokenCount || 0}</span>
              <span class="conversation-actions">
                <button class="conversation-pin ${convo.pinned ? 'active' : ''}" onclick="event.stopPropagation(); togglePinConversation('${id}')" title="Pin"><i class="fa-solid fa-thumbtack"></i></button>
                <button class="conversation-rename" onclick="event.stopPropagation(); renameConversation('${id}')" title="Rename"><i class="fa-solid fa-pen"></i></button>
                <button class="conversation-delete" onclick="event.stopPropagation(); deleteConversation('${id}')" title="Delete">🗑️</button>
              </span>
            </div>
          `;
          listEl.appendChild(item);
        });
      }

      function openConversationSearch() {
        if (sidebar.classList.contains('collapsed')) toggleSidebar();
        searchInput.focus();
        searchInput.select();
      }

      window.FeatSearch = { renderList, openConversationSearch };
      window.openConversationSearch = openConversationSearch;

      let debounceTimer = null;
      function applyNow() {
        clearTimeout(debounceTimer);
        debounceTimer = null;
        renderConversationList();
      }

      if (searchInput) {
        searchInput.addEventListener('input', () => {
          clearTimeout(debounceTimer);
          debounceTimer = setTimeout(applyNow, 150);
        });
        searchInput.addEventListener('keydown', (e) => {
          if (e.key !== 'Escape') return;
          e.preventDefault();
          e.stopPropagation();
          if (searchInput.value) {
            searchInput.value = '';
            applyNow();
          } else {
            searchInput.blur();
          }
        });
      }

      // Apply snippet rendering to the list already painted during init.
      renderConversationList();
    })();
