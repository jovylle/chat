// Saved memory (item 2.3): short user facts/preferences sent with each chat.
// Add via the chat command "remember that ..." / "remember: ..." (with Undo
// toast) or the Settings > Memory panel (add, edit, delete, clear all, on/off).
// Guests stay in localStorage; logged-in users mirror to /api/memories and the
// server list wins on pull. Pure helpers are exported on globalThis.FeatMemory
// for Node unit tests.
(function () {
  'use strict';

  const MAX_MEMORIES = 50;
  const MAX_MEMORY_LEN = 300;

  // Anchored at the start: "I remember that day" is not a command.
  const REMEMBER_RE = /^\s*remember(?:\s+that\b|\s*:)\s*([\s\S]+)$/i;

  function normalizeMemoryText(text) {
    return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  }

  function parseRememberCommand(text) {
    if (typeof text !== 'string') return null;
    const match = REMEMBER_RE.exec(text);
    if (!match) return null;
    const fact = normalizeMemoryText(match[1]);
    return fact || null;
  }

  function makeId() {
    return 'mem_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
  }

  function validateMemoryText(text) {
    const value = normalizeMemoryText(text);
    if (!value) return { error: 'Memory cannot be empty.' };
    if (value.length > MAX_MEMORY_LEN) {
      return { error: 'Memory must be ' + MAX_MEMORY_LEN + ' characters or fewer.' };
    }
    return { value };
  }

  // Sanitize a stored/synced list: drop junk, dedupe case-insensitively, cap
  // length and count. Accepts objects ({id, text, ...}) or bare strings.
  function sanitizeMemories(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const item of list) {
      const isObj = item && typeof item === 'object';
      const text = normalizeMemoryText(isObj ? item.text : item).slice(0, MAX_MEMORY_LEN);
      if (!text) continue;
      const key = text.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const created = isObj && Number.isFinite(item.created_at) ? item.created_at : Date.now();
      out.push({
        id: isObj && typeof item.id === 'string' && item.id ? item.id : makeId(),
        text,
        created_at: created,
        updated_at: isObj && Number.isFinite(item.updated_at) ? item.updated_at : created,
      });
      if (out.length >= MAX_MEMORIES) break;
    }
    return out;
  }

  // Returns { list, memory, added, duplicate, error }. Never mutates `list`.
  function addMemory(list, rawText, now = Date.now()) {
    const items = Array.isArray(list) ? list : [];
    const { error, value } = validateMemoryText(rawText);
    if (error) return { list: items, memory: null, added: false, duplicate: false, error };
    const key = value.toLowerCase();
    const existing = items.find((m) => m && typeof m.text === 'string' && m.text.toLowerCase() === key);
    if (existing) return { list: items, memory: existing, added: false, duplicate: true, error: null };
    if (items.length >= MAX_MEMORIES) {
      return {
        list: items, memory: null, added: false, duplicate: false,
        error: 'Memory limit reached (' + MAX_MEMORIES + '). Delete one first.',
      };
    }
    const memory = { id: makeId(), text: value, created_at: now, updated_at: now };
    return { list: items.concat([memory]), memory, added: true, duplicate: false, error: null };
  }

  // Returns { list, memory, changed, error }. Duplicate text (another item)
  // and missing ids are errors; unchanged text is a no-op.
  function editMemory(list, id, rawText, now = Date.now()) {
    const items = Array.isArray(list) ? list : [];
    const target = items.find((m) => m && m.id === id);
    if (!target) return { list: items, memory: null, changed: false, error: 'Memory not found.' };
    const { error, value } = validateMemoryText(rawText);
    if (error) return { list: items, memory: null, changed: false, error };
    const key = value.toLowerCase();
    if (items.some((m) => m && m.id !== id && typeof m.text === 'string' && m.text.toLowerCase() === key)) {
      return { list: items, memory: null, changed: false, error: 'That memory already exists.' };
    }
    if (value === target.text) return { list: items, memory: target, changed: false, error: null };
    const updated = { ...target, text: value, updated_at: now };
    return {
      list: items.map((m) => (m && m.id === id ? updated : m)),
      memory: updated,
      changed: true,
      error: null,
    };
  }

  function removeMemory(list, id) {
    return (Array.isArray(list) ? list : []).filter((m) => !m || m.id !== id);
  }

  // The `memories` field for POST /api/chat: only present when the switch is on.
  function chatPayload(enabled, list) {
    if (!enabled) return {};
    return {
      memories: (Array.isArray(list) ? list : [])
        .map((m) => (m && typeof m.text === 'string' ? m.text : null))
        .filter(Boolean),
    };
  }

  function memoriesStorageKey(userId) {
    return userId ? 'quickgpt_memories::' + userId : 'quickgpt_memories';
  }

  globalThis.FeatMemory = {
    MAX_MEMORIES,
    MAX_MEMORY_LEN,
    normalizeMemoryText,
    parseRememberCommand,
    validateMemoryText,
    sanitizeMemories,
    addMemory,
    editMemory,
    removeMemory,
    chatPayload,
    memoriesStorageKey,
  };

  if (typeof document === 'undefined') return;
  const settingsContent = document.querySelector('#settings-modal .settings-content');
  if (!settingsContent) return;

  const ENABLED_KEY = 'quickgpt_memory_enabled';
  let memories = [];
  let enabled = true;
  let editingId = null;

  function currentUserId() {
    return (typeof authState !== 'undefined' && authState && authState.user) ? authState.user.id : null;
  }
  function isLoggedIn() {
    return !!currentUserId();
  }

  function loadLocal() {
    try {
      const raw = localStorage.getItem(memoriesStorageKey(currentUserId()));
      memories = sanitizeMemories(raw ? JSON.parse(raw) : []);
    } catch (e) {
      memories = [];
    }
  }

  function saveLocal() {
    try {
      localStorage.setItem(memoriesStorageKey(currentUserId()), JSON.stringify(memories));
    } catch (e) { /* storage full or blocked: keep in-memory list */ }
  }

  function loadEnabled() {
    try {
      enabled = localStorage.getItem(ENABLED_KEY) !== '0';
    } catch (e) {
      enabled = true;
    }
  }

  function saveEnabled() {
    try {
      localStorage.setItem(ENABLED_KEY, enabled ? '1' : '0');
    } catch (e) { /* ignore */ }
  }

  function buildSection() {
    const section = document.createElement('div');
    section.className = 'settings-section memory-section';
    section.id = 'memory-section';
    section.innerHTML =
      '<h3>🧠 Memory</h3>' +
      '<p>Things you ask the assistant to remember about you. Type <strong>remember that …</strong> in chat, or manage them here. Saved memories are sent with each new message.</p>' +
      '<label class="memory-toggle" for="memory-enabled-toggle">' +
        '<input type="checkbox" id="memory-enabled-toggle" role="switch">' +
        '<span class="memory-toggle-track" aria-hidden="true"></span>' +
        '<span class="memory-toggle-label">Use saved memory</span>' +
      '</label>' +
      '<form class="memory-add-form" id="memory-add-form">' +
        '<input type="text" id="memory-add-input" class="settings-input memory-input" maxlength="' + MAX_MEMORY_LEN + '" placeholder="e.g. Prefers short, direct answers" aria-label="Add a memory" autocomplete="off">' +
        '<button type="submit" class="settings-button memory-add-btn" id="memory-add-btn">Add</button>' +
      '</form>' +
      '<div class="settings-hint memory-hint" id="memory-hint"></div>' +
      '<ul class="memory-list" id="memory-list"></ul>' +
      '<div class="settings-button-group memory-footer">' +
        '<button type="button" class="settings-button secondary" id="memory-clear-btn">Clear all</button>' +
      '</div>';
    const anchor = Array.from(settingsContent.querySelectorAll('.settings-section'))
      .find((el) => /Data Management/.test((el.querySelector('h3') || {}).textContent || ''));
    if (anchor) settingsContent.insertBefore(section, anchor);
    else settingsContent.appendChild(section);
  }

  function render() {
    const toggle = document.getElementById('memory-enabled-toggle');
    if (toggle) toggle.checked = enabled;
    const list = document.getElementById('memory-list');
    if (!list) return;
    const hint = document.getElementById('memory-hint');
    const clearBtn = document.getElementById('memory-clear-btn');

    list.innerHTML = '';
    if (!memories.length) {
      const empty = document.createElement('li');
      empty.className = 'memory-empty';
      empty.textContent = 'No saved memories yet. Try typing "remember that ..." in the chat.';
      list.appendChild(empty);
    }
    memories.forEach((m) => {
      const li = document.createElement('li');
      li.className = 'memory-item' + (editingId === m.id ? ' editing' : '');
      li.dataset.id = m.id;
      if (editingId === m.id) {
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'settings-input memory-edit-input';
        input.maxLength = MAX_MEMORY_LEN;
        input.value = m.text;
        input.setAttribute('aria-label', 'Edit memory');
        const save = document.createElement('button');
        save.type = 'button';
        save.className = 'memory-btn memory-save-btn';
        save.dataset.action = 'save';
        save.textContent = 'Save';
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'memory-btn memory-cancel-btn';
        cancel.dataset.action = 'cancel';
        cancel.textContent = 'Cancel';
        li.append(input, save, cancel);
      } else {
        const text = document.createElement('span');
        text.className = 'memory-item-text';
        text.textContent = m.text;
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.className = 'memory-btn memory-edit-btn';
        edit.dataset.action = 'edit';
        edit.setAttribute('aria-label', 'Edit memory');
        edit.title = 'Edit';
        edit.textContent = 'Edit';
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'memory-btn memory-delete-btn';
        del.dataset.action = 'delete';
        del.setAttribute('aria-label', 'Delete memory');
        del.title = 'Delete';
        del.textContent = 'Delete';
        li.append(text, edit, del);
      }
      list.appendChild(li);
    });

    if (hint) {
      hint.textContent = enabled
        ? memories.length + ' / ' + MAX_MEMORIES + ' saved · each up to ' + MAX_MEMORY_LEN + ' characters'
        : 'Memory is off — saved memories are not sent with messages. ' + memories.length + ' / ' + MAX_MEMORIES + ' stored.';
    }
    if (clearBtn) clearBtn.disabled = memories.length === 0;
  }

  // --- persistence (local mirror + server for logged-in users) -------------
  function mirrorAdd(memory) {
    if (!isLoggedIn() || typeof api !== 'function') return;
    Promise.resolve(api('POST', '/api/memories', { text: memory.text })).then((res) => {
      if (!res || !res.ok || !res.data || !res.data.memory) return;
      const serverId = res.data.memory.id;
      if (!serverId || serverId === memory.id) return;
      const idx = memories.findIndex((m) => m.id === memory.id);
      if (idx >= 0) {
        memories[idx].id = serverId;
        saveLocal();
        render();
      } else {
        // Undone/deleted before the POST resolved: remove it server-side too.
        Promise.resolve(api('DELETE', '/api/memories/' + encodeURIComponent(serverId))).catch(() => {});
      }
    }).catch(() => {});
  }

  function persistAdd(memory) {
    saveLocal();
    mirrorAdd(memory);
  }

  function persistEdit(memory) {
    saveLocal();
    if (!isLoggedIn() || typeof api !== 'function') return;
    Promise.resolve(api('PATCH', '/api/memories/' + encodeURIComponent(memory.id), { text: memory.text })).catch(() => {});
  }

  function persistDelete(id) {
    saveLocal();
    if (!isLoggedIn() || typeof api !== 'function') return;
    Promise.resolve(api('DELETE', '/api/memories/' + encodeURIComponent(id))).catch(() => {});
  }

  // --- operations -----------------------------------------------------------
  function addFromInput(raw) {
    const result = addMemory(memories, raw, Date.now());
    if (result.error) { showToast(result.error, 'error'); return false; }
    if (result.duplicate) { showToast('That memory is already saved', 'info'); return false; }
    memories = result.list;
    persistAdd(result.memory);
    render();
    return true;
  }

  function saveEdit(id, raw) {
    const result = editMemory(memories, id, raw, Date.now());
    if (result.error) { showToast(result.error, 'error'); return false; }
    memories = result.list;
    if (result.changed) persistEdit(result.memory);
    editingId = null;
    render();
    return true;
  }

  function deleteById(id) {
    const before = memories.length;
    memories = removeMemory(memories, id);
    if (memories.length === before) return;
    if (editingId === id) editingId = null;
    persistDelete(id);
    render();
  }

  function clearAll() {
    if (!memories.length) return;
    if (typeof confirm === 'function' && !confirm('Clear all saved memories? This cannot be undone.')) return;
    const ids = memories.map((m) => m.id);
    memories = [];
    editingId = null;
    saveLocal();
    if (isLoggedIn() && typeof api === 'function') {
      ids.forEach((id) => {
        Promise.resolve(api('DELETE', '/api/memories/' + encodeURIComponent(id))).catch(() => {});
      });
    }
    render();
  }

  // Called by sendMessageHandler before a message is sent. Adds the fact for
  // "remember that ..." / "remember: ..." and offers Undo; the message itself
  // is still sent normally by the caller.
  function onSend(message) {
    const fact = parseRememberCommand(message);
    if (!fact) return;
    if (!enabled) {
      showToast('Memory is off — not saved', 'info');
      return;
    }
    const result = addMemory(memories, fact, Date.now());
    if (result.error) { showToast(result.error, 'error'); return; }
    if (result.duplicate) { showToast('Already in memory', 'info'); return; }
    memories = result.list;
    persistAdd(result.memory);
    render();
    const saved = result.memory;
    showToast('Memory saved', 'success', {
      actionLabel: 'Undo',
      actionHandler: () => deleteById(saved.id),
      duration: 6000,
    });
  }

  function getChatPayload() {
    return chatPayload(enabled, memories);
  }

  async function pullFromServer() {
    if (!isLoggedIn() || typeof api !== 'function') return;
    const userId = currentUserId();
    const res = await api('GET', '/api/memories');
    if (!res || !res.ok || !res.data || !Array.isArray(res.data.memories)) return;
    if (currentUserId() !== userId) return;
    memories = sanitizeMemories(res.data.memories);
    editingId = null;
    saveLocal();
    render();
  }

  // Auth hooks (called from storage-and-sync.js after login/session restore).
  async function onAuth() {
    editingId = null;
    loadLocal();
    render();
    await pullFromServer();
  }

  function onLogout() {
    editingId = null;
    loadLocal();
    render();
  }

  // --- wiring ---------------------------------------------------------------
  loadEnabled();
  loadLocal();
  buildSection();
  render();

  const toggleEl = document.getElementById('memory-enabled-toggle');
  if (toggleEl) {
    toggleEl.addEventListener('change', () => {
      enabled = !!toggleEl.checked;
      saveEnabled();
      render();
    });
  }

  const addForm = document.getElementById('memory-add-form');
  if (addForm) {
    addForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const input = document.getElementById('memory-add-input');
      if (!input) return;
      if (addFromInput(input.value)) input.value = '';
      input.focus();
    });
  }

  const listEl = document.getElementById('memory-list');
  if (listEl) {
    listEl.addEventListener('click', (e) => {
      const btn = e.target.closest ? e.target.closest('[data-action]') : null;
      if (!btn) return;
      const li = btn.closest('.memory-item');
      const id = li && li.dataset.id;
      if (!id) return;
      const action = btn.dataset.action;
      if (action === 'edit') {
        editingId = id;
        render();
        const input = listEl.querySelector('.memory-edit-input');
        if (input) {
          input.focus();
          input.setSelectionRange(input.value.length, input.value.length);
        }
      } else if (action === 'delete') {
        deleteById(id);
      } else if (action === 'save') {
        const input = li.querySelector('.memory-edit-input');
        if (input) saveEdit(id, input.value);
      } else if (action === 'cancel') {
        editingId = null;
        render();
      }
    });
    listEl.addEventListener('keydown', (e) => {
      if (!e.target.classList || !e.target.classList.contains('memory-edit-input')) return;
      const li = e.target.closest('.memory-item');
      const id = li && li.dataset.id;
      if (!id) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        saveEdit(id, e.target.value);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        editingId = null;
        render();
      }
    });
  }

  const clearBtn = document.getElementById('memory-clear-btn');
  if (clearBtn) clearBtn.addEventListener('click', clearAll);

  Object.assign(globalThis.FeatMemory, { onSend, getChatPayload, onAuth, onLogout });
})();
