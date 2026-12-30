// Conversation folders (item 1.6): a local folders list plus folderId on each
// conversation. Folders live only in localStorage — /api/conversations and
// /api/sync/import ignore unknown fields and have no folder column, so folderId
// is local-only (the server never receives or returns it); conversations pulled
// from the server fall back to the root list unless a local copy kept folderId.
// Pure helpers are exposed on globalThis.FeatFolders for Node unit tests.
// Load this script AFTER feat-search.js: it wraps window.FeatSearch.renderList
// so flat search still runs across all folders while the normal list is grouped.
(function () {
  'use strict';

  const FOLDER_NAME_MAX = 60;
  const FOLDERS_KEY = 'quickgpt_folders';
  const COLLAPSED_KEY = 'quickgpt_folders_collapsed';

  function normalizeFolderName(raw) {
    if (typeof raw !== 'string') return '';
    const s = raw.replace(/\s+/g, ' ').trim();
    return s.slice(0, FOLDER_NAME_MAX).trim();
  }

  // Legacy/malformed folder storage (or an imported backup) becomes a clean list.
  function sanitizeFolders(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    const seen = new Set();
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      const name = normalizeFolderName(item.name);
      if (!id || !name || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, name });
    }
    return out;
  }

  function folderById(folders, folderId) {
    if (!folderId || !Array.isArray(folders)) return null;
    return folders.find((f) => f && f.id === folderId) || null;
  }

  function folderNameFor(folders, convo) {
    const folder = folderById(folders, convo && convo.folderId);
    return folder ? folder.name : '';
  }

  // Pinned first, then most recently updated (same order ChatSearch uses).
  function compareConversations(a, b) {
    const ap = a && a.convo && a.convo.pinned ? 1 : 0;
    const bp = b && b.convo && b.convo.pinned ? 1 : 0;
    if (ap !== bp) return bp - ap;
    return ((b && b.convo && b.convo.updated) || 0) - ((a && a.convo && a.convo.updated) || 0);
  }

  // Group conversations into folders + root, sorted per group. A missing or
  // unknown folderId (deleted folder, or a backup whose folders were not
  // imported) puts the conversation in root; empty folders are still returned.
  function groupConversations(store, folders) {
    const clean = sanitizeFolders(folders);
    const buckets = new Map(clean.map((f) => [f.id, []]));
    const root = [];
    Object.keys(store || {}).forEach((id) => {
      const convo = store[id] || {};
      // Project chats are grouped under the project section (feat-projects.js).
      if (convo.projectId) return;
      const item = { id, convo };
      const fid = typeof convo.folderId === 'string' ? convo.folderId : '';
      if (fid && buckets.has(fid)) buckets.get(fid).push(item);
      else root.push(item);
    });
    root.sort(compareConversations);
    const groups = clean.map((folder) => {
      const conversations = buckets.get(folder.id);
      conversations.sort(compareConversations);
      return { id: folder.id, name: folder.name, conversations };
    });
    return { folders: groups, root };
  }

  // Move a conversation into an existing folder, or back to root when
  // folderId is null/unknown. Never deletes conversations.
  function setConversationFolder(store, folders, conversationId, folderId) {
    const convo = store && store[conversationId];
    if (!convo) return false;
    if (folderById(sanitizeFolders(folders), folderId)) convo.folderId = folderId;
    else delete convo.folderId;
    return true;
  }

  // Delete a folder: its conversations stay and return to root.
  function removeFolder(folders, store, folderId) {
    const next = sanitizeFolders(folders).filter((f) => f.id !== folderId);
    let moved = 0;
    Object.keys(store || {}).forEach((id) => {
      const convo = store[id];
      if (convo && convo.folderId === folderId) {
        delete convo.folderId;
        moved += 1;
      }
    });
    return { folders: next, moved };
  }

  function makeFolderId(taken) {
    let id;
    do {
      id = 'folder_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
    } while (taken && taken.some((f) => f.id === id));
    return id;
  }

  function addFolder(folders, rawName, explicitId) {
    const name = normalizeFolderName(rawName);
    if (!name) return null;
    const list = sanitizeFolders(folders);
    let id = typeof explicitId === 'string' ? explicitId.trim() : '';
    if (!id || list.some((f) => f.id === id)) id = makeFolderId(list);
    const folder = { id, name };
    list.push(folder);
    return { folders: list, folder };
  }

  function renameFolder(folders, folderId, rawName) {
    const name = normalizeFolderName(rawName);
    const list = sanitizeFolders(folders);
    const folder = list.find((f) => f.id === folderId);
    if (!folder || !name) return null;
    folder.name = name;
    return list;
  }

  // Backup import: keep existing folders, imported ones win on the same id.
  function mergeFolders(existing, imported) {
    const base = sanitizeFolders(existing);
    const byId = new Map(base.map((f) => [f.id, f]));
    sanitizeFolders(imported).forEach((f) => {
      const current = byId.get(f.id);
      if (current) current.name = f.name;
      else {
        const copy = { id: f.id, name: f.name };
        byId.set(copy.id, copy);
        base.push(copy);
      }
    });
    return base;
  }

  const FeatFolders = {
    FOLDER_NAME_MAX,
    FOLDERS_KEY,
    COLLAPSED_KEY,
    normalizeFolderName,
    sanitizeFolders,
    folderById,
    folderNameFor,
    compareConversations,
    groupConversations,
    setConversationFolder,
    removeFolder,
    addFolder,
    renameFolder,
    mergeFolders,
  };
  globalThis.FeatFolders = FeatFolders;

  if (typeof document === 'undefined') return;

  const ICON = {
    folder: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
    folderPlus: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><line x1="12" y1="11" x2="12" y2="17"/><line x1="9" y1="14" x2="15" y2="14"/></svg>',
    chevron: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>',
    pen: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4z"/></svg>',
    trash: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>',
    check: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>',
    root: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h16"/><path d="M4 12h16"/><path d="M4 18h10"/></svg>',
  };

  const listEl = document.getElementById('conversation-list');
  const searchInput = document.getElementById('conversation-search');
  if (!listEl) return;

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  function jsStr(value) {
    return String(value == null ? '' : value)
      .replace(/\\/g, '\\\\').replace(/'/g, "\\'")
      .replace(/\n/g, '\\n').replace(/\r/g, '\\r');
  }

  // --- Local storage (namespaced per identity like conversations) ---------
  let folders = [];
  let foldersKeyLoaded = null;

  function identityKeySuffix() {
    const user = (typeof authState !== 'undefined' && authState) ? authState.user : null;
    return user && user.id != null ? '::' + user.id : '';
  }
  function foldersStorageKey() { return FOLDERS_KEY + identityKeySuffix(); }

  function loadFolders() {
    const key = foldersStorageKey();
    if (key === foldersKeyLoaded) return;
    foldersKeyLoaded = key;
    try {
      folders = sanitizeFolders(JSON.parse(localStorage.getItem(key) || '[]'));
    } catch (e) {
      folders = [];
    }
  }
  function saveFolders() {
    try {
      localStorage.setItem(foldersStorageKey(), JSON.stringify(folders));
    } catch (e) {
      console.error('Failed to save folders:', e);
    }
  }

  let collapsed = null;
  function collapsedMap() {
    if (collapsed) return collapsed;
    try {
      const parsed = JSON.parse(localStorage.getItem(COLLAPSED_KEY) || '{}');
      collapsed = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (e) {
      collapsed = {};
    }
    return collapsed;
  }
  function isCollapsed(folderId) { return !!collapsedMap()[folderId]; }
  function setCollapsed(folderId, value) {
    const map = collapsedMap();
    if (value) map[folderId] = true;
    else delete map[folderId];
    try {
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify(map));
    } catch (e) {
      console.error('Failed to save folder state:', e);
    }
  }

  // --- Move menu -----------------------------------------------------------
  let menuEl = null;
  let menuAnchor = null;
  let dragId = null;

  function closeMoveMenu() {
    if (!menuEl) return;
    menuEl.remove();
    menuEl = null;
    if (menuAnchor) {
      menuAnchor.setAttribute('aria-expanded', 'false');
      menuAnchor = null;
    }
  }

  function moveConversationTo(conversationId, folderId) {
    closeMoveMenu();
    loadFolders();
    if (!setConversationFolder(conversations, folders, conversationId, folderId)) return;
    saveAllConversations();
    renderConversationList();
  }

  function openMoveMenu(anchor, conversationId) {
    const convo = conversations[conversationId];
    if (!convo) return;
    if (menuEl && menuAnchor === anchor) { closeMoveMenu(); return; }
    closeMoveMenu();
    loadFolders();
    const currentFolder = folderById(folders, convo.folderId);
    const currentId = currentFolder ? currentFolder.id : '';

    const menu = document.createElement('div');
    menu.className = 'folder-move-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', 'Move conversation to folder');

    const title = document.createElement('div');
    title.className = 'folder-move-title';
    title.textContent = 'Move to folder';
    menu.appendChild(title);

    function addItem(label, folderId, icon, checked) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'folder-move-item' + (folderId === null ? ' folder-move-new' : '');
      btn.setAttribute('role', 'menuitemradio');
      btn.setAttribute('aria-checked', checked ? 'true' : 'false');
      btn.innerHTML =
        '<span class="folder-move-icon">' + icon + '</span>' +
        '<span class="folder-move-label">' + esc(label) + '</span>' +
        (checked ? '<span class="folder-move-check">' + ICON.check + '</span>' : '');
      btn.addEventListener('click', () => {
        if (folderId === null) {
          closeMoveMenu();
          createFolderFlow(conversationId);
          return;
        }
        moveConversationTo(conversationId, folderId);
      });
      menu.appendChild(btn);
    }

    addItem('No folder', '', ICON.root, !currentId);
    folders.forEach((f) => addItem(f.name, f.id, ICON.folder, currentId === f.id));
    const sep = document.createElement('div');
    sep.className = 'folder-move-sep';
    sep.setAttribute('role', 'separator');
    menu.appendChild(sep);
    addItem('New folder…', null, ICON.folderPlus, false);

    menu.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const items = Array.from(menu.querySelectorAll('.folder-move-item'));
      const idx = items.indexOf(document.activeElement);
      e.preventDefault();
      const next = e.key === 'ArrowDown'
        ? (idx + 1) % items.length
        : (idx - 1 + items.length) % items.length;
      items[next].focus();
    });

    menuAnchor = anchor;
    anchor.setAttribute('aria-expanded', 'true');
    menuEl = menu;
    menu.style.visibility = 'hidden';
    document.body.appendChild(menu);

    const rect = anchor.getBoundingClientRect();
    const mw = menu.offsetWidth;
    const mh = menu.offsetHeight;
    let left = rect.left;
    let top = rect.bottom + 4;
    if (left + mw > window.innerWidth - 8) left = Math.max(8, window.innerWidth - mw - 8);
    if (top + mh > window.innerHeight - 8) top = Math.max(8, rect.top - mh - 4);
    menu.style.left = Math.round(left) + 'px';
    menu.style.top = Math.round(top) + 'px';
    menu.style.visibility = '';
    const firstItem = menu.querySelector('.folder-move-item');
    if (firstItem) firstItem.focus({ preventScroll: true });
  }

  document.addEventListener('click', (e) => {
    if (!menuEl) return;
    if (menuEl.contains(e.target) || (menuAnchor && menuAnchor.contains(e.target))) return;
    closeMoveMenu();
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !menuEl) return;
    e.preventDefault();
    e.stopPropagation();
    closeMoveMenu();
  }, true);
  window.addEventListener('resize', closeMoveMenu);
  window.addEventListener('scroll', (e) => {
    if (menuEl && menuEl.contains(e.target)) return;
    closeMoveMenu();
  }, true);

  // --- Folder actions ------------------------------------------------------
  function createFolderFlow(moveConversationId) {
    loadFolders();
    const raw = window.prompt('New folder name', 'New folder');
    if (raw == null) return;
    const result = addFolder(folders, raw);
    if (!result) {
      if (typeof showToast === 'function') showToast('Folder name cannot be empty.', 'error');
      return;
    }
    folders = result.folders;
    saveFolders();
    setCollapsed(result.folder.id, false);
    if (moveConversationId) {
      setConversationFolder(conversations, folders, moveConversationId, result.folder.id);
      saveAllConversations();
    }
    renderConversationList();
  }

  function renameFolderFlow(folderId) {
    loadFolders();
    const folder = folders.find((f) => f.id === folderId);
    if (!folder) return;
    const raw = window.prompt('Rename folder', folder.name);
    if (raw == null) return;
    const next = renameFolder(folders, folderId, raw);
    if (!next) return;
    folders = next;
    saveFolders();
    renderConversationList();
  }

  function deleteFolderFlow(folderId) {
    loadFolders();
    const folder = folders.find((f) => f.id === folderId);
    if (!folder) return;
    const count = Object.keys(conversations)
      .filter((id) => conversations[id] && conversations[id].folderId === folderId).length;
    const msg = count
      ? `Delete folder "${folder.name}"? Its ${count} conversation${count === 1 ? '' : 's'} will move back to the chat list.`
      : `Delete folder "${folder.name}"?`;
    if (!window.confirm(msg)) return;
    const result = removeFolder(folders, conversations, folderId);
    folders = result.folders;
    saveFolders();
    if (isCollapsed(folderId)) setCollapsed(folderId, false);
    if (result.moved) saveAllConversations();
    closeMoveMenu();
    renderConversationList();
  }

  function toggleFolder(folderId) {
    setCollapsed(folderId, !isCollapsed(folderId));
    renderConversationList();
  }

  // --- Conversation rows ---------------------------------------------------
  function addMoveButton(item, conversationId) {
    const actions = item.querySelector('.conversation-actions');
    if (!actions || actions.querySelector('.conversation-move')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'conversation-move';
    btn.title = 'Move to folder';
    btn.setAttribute('aria-label', 'Move to folder');
    btn.setAttribute('aria-haspopup', 'menu');
    btn.setAttribute('aria-expanded', 'false');
    btn.innerHTML = ICON.folder;
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openMoveMenu(btn, conversationId);
    });
    const del = actions.querySelector('.conversation-delete');
    if (del) actions.insertBefore(btn, del);
    else actions.appendChild(btn);
  }

  function buildConversationItem(id, convo, inFolder) {
    const item = document.createElement('div');
    item.className = 'conversation-item' + (id === activeConversationId ? ' active' : '') + (inFolder ? ' in-folder' : '');
    item.dataset.id = id;
    item.draggable = true;
    item.onclick = (e) => {
      if (e.target.closest('.conversation-delete') || e.target.closest('.conversation-pin') ||
          e.target.closest('.conversation-rename') || e.target.closest('.conversation-move')) return;
      switchConversation(id);
    };
    item.innerHTML = `
      <div class="conversation-title">${esc(convo.title || 'New Chat')}</div>
      <div class="conversation-meta">
        <span class="conversation-date">${formatDate(convo.updated)}</span>
        <span class="conversation-tokens" title="Estimated tokens">⚡${convo.tokenCount || 0}</span>
        <span class="conversation-actions">
          <button class="conversation-pin ${convo.pinned ? 'active' : ''}" onclick="event.stopPropagation(); togglePinConversation('${esc(jsStr(id))}')" title="Pin"><i class="fa-solid fa-thumbtack"></i></button>
          <button class="conversation-rename" onclick="event.stopPropagation(); renameConversation('${esc(jsStr(id))}')" title="Rename"><i class="fa-solid fa-pen"></i></button>
          <button class="conversation-delete" onclick="event.stopPropagation(); deleteConversation('${esc(jsStr(id))}')" title="Delete">🗑️</button>
        </span>
      </div>
    `;
    addMoveButton(item, id);
    item.addEventListener('dragstart', (e) => {
      dragId = id;
      try {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', id);
      } catch (err) {}
      item.classList.add('dragging');
    });
    item.addEventListener('dragend', () => {
      dragId = null;
      item.classList.remove('dragging');
      document.querySelectorAll('.folder-section.drag-over').forEach((el) => el.classList.remove('drag-over'));
    });
    return item;
  }

  function makeDropTarget(section, folderId) {
    section.addEventListener('dragover', (e) => {
      if (!dragId) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      section.classList.add('drag-over');
    });
    section.addEventListener('dragleave', (e) => {
      if (e.relatedTarget && section.contains(e.relatedTarget)) return;
      section.classList.remove('drag-over');
    });
    section.addEventListener('drop', (e) => {
      if (!dragId) return;
      e.preventDefault();
      section.classList.remove('drag-over');
      const id = dragId;
      dragId = null;
      moveConversationTo(id, folderId);
    });
  }

  function buildFolderSection(folder, items) {
    const collapsedNow = isCollapsed(folder.id);
    const section = document.createElement('div');
    section.className = 'folder-section' + (collapsedNow ? ' collapsed' : '');
    section.dataset.folderId = folder.id;

    const header = document.createElement('div');
    header.className = 'folder-header';

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'folder-toggle';
    toggle.setAttribute('aria-expanded', collapsedNow ? 'false' : 'true');
    const children = document.createElement('div');
    children.className = 'folder-children';
    children.id = 'folder-children-' + String(folder.id).replace(/[^a-zA-Z0-9_-]/g, '_');
    toggle.setAttribute('aria-controls', children.id);
    toggle.innerHTML =
      '<span class="folder-chevron">' + ICON.chevron + '</span>' +
      '<span class="folder-icon">' + ICON.folder + '</span>' +
      '<span class="folder-name">' + esc(folder.name) + '</span>' +
      '<span class="folder-count" aria-label="' + items.length + ' conversations">' + items.length + '</span>';
    toggle.addEventListener('click', () => toggleFolder(folder.id));

    const actions = document.createElement('span');
    actions.className = 'folder-actions';
    const renameBtn = document.createElement('button');
    renameBtn.type = 'button';
    renameBtn.className = 'folder-rename-btn';
    renameBtn.title = 'Rename folder';
    renameBtn.setAttribute('aria-label', 'Rename folder ' + folder.name);
    renameBtn.innerHTML = ICON.pen;
    renameBtn.addEventListener('click', (e) => { e.stopPropagation(); renameFolderFlow(folder.id); });
    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'folder-delete-btn';
    deleteBtn.title = 'Delete folder';
    deleteBtn.setAttribute('aria-label', 'Delete folder ' + folder.name);
    deleteBtn.innerHTML = ICON.trash;
    deleteBtn.addEventListener('click', (e) => { e.stopPropagation(); deleteFolderFlow(folder.id); });
    actions.append(renameBtn, deleteBtn);
    header.append(toggle, actions);

    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'folder-empty';
      empty.textContent = 'No conversations yet';
      children.appendChild(empty);
    } else {
      items.forEach(({ id, convo }) => children.appendChild(buildConversationItem(id, convo, true)));
    }
    section.append(header, children);
    makeDropTarget(section, folder.id);
    return section;
  }

  // feat-search.js paints the flat list for a query; add the folder badge and
  // the same move menu to each search row so search stays usable across folders.
  function decorateSearchRows() {
    listEl.querySelectorAll('.conversation-item').forEach((item) => {
      const id = item.dataset.id;
      const convo = id ? conversations[id] : null;
      if (!convo) return;
      const folder = folderById(folders, convo.folderId);
      if (folder) {
        const tag = document.createElement('div');
        tag.className = 'conversation-folder-tag';
        tag.title = 'Folder: ' + folder.name;
        tag.innerHTML = ICON.folder + '<span>' + esc(folder.name) + '</span>';
        const title = item.querySelector('.conversation-title');
        if (title && title.parentNode === item) title.insertAdjacentElement('afterend', tag);
        else item.insertBefore(tag, item.querySelector('.conversation-meta'));
      }
      addMoveButton(item, id);
    });
  }

  function renderGroupedList() {
    const grouped = groupConversations(conversations, folders);
    listEl.innerHTML = '';
    grouped.folders.forEach((folder) => {
      listEl.appendChild(buildFolderSection(folder, folder.conversations));
    });
    if (grouped.folders.length && grouped.root.length) {
      const label = document.createElement('div');
      label.className = 'conversation-group-label';
      label.textContent = 'Chats';
      listEl.appendChild(label);
    }
    grouped.root.forEach(({ id, convo }) => {
      listEl.appendChild(buildConversationItem(id, convo, false));
    });
  }

  // Wrap FeatSearch.renderList instead of replacing it: search renders the flat
  // cross-folder results; everything else renders the folder-grouped list.
  const search = window.FeatSearch;
  const originalSearchRender = search && typeof search.renderList === 'function' ? search.renderList : null;

  function renderList() {
    closeMoveMenu();
    loadFolders();
    const query = searchInput
      ? (window.ChatSearch && typeof window.ChatSearch.normalizeQuery === 'function'
          ? window.ChatSearch.normalizeQuery(searchInput.value)
          : String(searchInput.value || '').trim().toLowerCase())
      : '';
    if (query && originalSearchRender) {
      originalSearchRender();
      decorateSearchRows();
      return;
    }
    renderGroupedList();
  }

  // --- Toolbar button + init ----------------------------------------------
  function injectToolbar() {
    const sidebarEl = document.getElementById('sidebar');
    const searchEl = document.querySelector('.conversation-search');
    if (!sidebarEl || !searchEl || document.getElementById('new-folder-btn')) return;
    const bar = document.createElement('div');
    bar.className = 'folders-toolbar';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'new-folder-btn';
    btn.className = 'new-folder-btn';
    btn.title = 'Create a new folder';
    btn.innerHTML = ICON.folderPlus + '<span>New folder</span>';
    btn.addEventListener('click', () => createFolderFlow(null));
    bar.appendChild(btn);
    if (listEl.parentNode === sidebarEl) sidebarEl.insertBefore(bar, listEl);
    else searchEl.insertAdjacentElement('afterend', bar);
  }

  Object.assign(FeatFolders, {
    getFolders() {
      loadFolders();
      return folders.map((f) => ({ id: f.id, name: f.name }));
    },
    importFolders(list) {
      loadFolders();
      folders = mergeFolders(folders, list);
      saveFolders();
    },
  });

  injectToolbar();
  if (search) search.renderList = renderList;
  else window.FeatSearch = { renderList };
  if (typeof renderConversationList === 'function') renderConversationList();
  else renderList();
})();
