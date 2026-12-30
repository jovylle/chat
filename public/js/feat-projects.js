// Projects (item 2.4): a project groups chats with shared instructions
// (<= 4000 chars) and up to 5 text knowledge files (<= 100KB each, read
// client-side). Chats started inside a project send the project's instructions
// as a system message plus a delimited knowledge context block, capped at
// 150KB total by the Worker.
//
// Guests keep projects in localStorage and send `projectContext` with each
// chat request (validated + capped again by the Worker). Logged-in users sync
// to D1 via /api/projects and send only `project: { id }` — the Worker loads
// and ownership-checks the content server-side.
//
// Conversation -> project link is stored as `projectId` on the local
// conversation object only. Server conversation rows have no project column
// and ignore the field; feat-folders.js skips project chats so they appear
// under the project section (above the chat list) instead of in folders/root.
//
// Pure helpers are exposed on globalThis.FeatProjects for Node unit tests.
(function () {
  'use strict';

  const MAX_PROJECT_NAME = 80;
  const MAX_INSTRUCTIONS = 4000;
  const MAX_FILE_NAME = 120;
  const MAX_FILES = 5;
  const MAX_FILE_CHARS = 100 * 1024;
  const MAX_CONTEXT_CHARS = 150 * 1024;
  const CONTEXT_FRAMING_RESERVE = 512;
  const ALLOWED_FILE_RE = /\.(txt|md|markdown|csv|tsv|json|js|mjs|cjs|jsx|ts|tsx|css|scss|less|html|htm|xml|svg|py|rb|go|rs|java|kt|c|h|cpp|cc|cs|php|sh|bash|zsh|sql|yml|yaml|toml|ini|cfg|conf|env|log)$/i;
  const PROJECTS_KEY = 'quickgpt_projects';
  const COLLAPSED_KEY = 'quickgpt_projects_collapsed';
  const FILE_ACCEPT = '.txt,.md,.markdown,.csv,.tsv,.json,.js,.mjs,.cjs,.jsx,.ts,.tsx,.css,.scss,.less,.html,.htm,.xml,.svg,.py,.rb,.go,.rs,.java,.kt,.c,.h,.cpp,.cc,.cs,.php,.sh,.bash,.zsh,.sql,.yml,.yaml,.toml,.ini,.cfg,.conf,.env,.log';

  // --- pure helpers (shared shape with worker/projects.js) -----------------
  function normalizeProjectName(raw) {
    return typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  }

  function validateProjectName(raw) {
    const value = normalizeProjectName(raw);
    if (!value) return { error: 'Project name is required.' };
    if (value.length > MAX_PROJECT_NAME) {
      return { error: 'Project name must be ' + MAX_PROJECT_NAME + ' characters or fewer.' };
    }
    return { value };
  }

  function validateInstructions(raw) {
    if (raw === undefined || raw === null) return { value: '' };
    if (typeof raw !== 'string') return { error: 'Instructions must be text.' };
    const value = raw.trim();
    if (value.length > MAX_INSTRUCTIONS) {
      return { error: 'Instructions must be ' + MAX_INSTRUCTIONS + ' characters or fewer.' };
    }
    return { value };
  }

  function normalizeFileName(raw) {
    if (typeof raw !== 'string') return '';
    const base = raw.replace(/\\/g, '/').split('/').pop() || '';
    return base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  }

  function validateProjectFile(raw) {
    if (!raw || typeof raw !== 'object') return { error: 'Invalid file.' };
    const name = normalizeFileName(raw.name);
    if (!name) return { error: 'File name is required.' };
    if (name.length > MAX_FILE_NAME) {
      return { error: 'File name must be ' + MAX_FILE_NAME + ' characters or fewer.' };
    }
    if (!ALLOWED_FILE_RE.test(name)) {
      return { error: 'Unsupported file type. Use .txt, .md, .csv, .json, or code files.' };
    }
    const rawText = typeof raw.text === 'string' ? raw.text : (typeof raw.content === 'string' ? raw.content : null);
    if (rawText === null) return { error: 'File "' + name + '" must be a text file.' };
    if (rawText.length > MAX_FILE_CHARS) {
      return { error: 'File "' + name + '" is too large (max 100KB).' };
    }
    return { value: { name, text: rawText, size: rawText.length } };
  }

  // Clean a stored/synced projects list: valid ids/names, instructions capped,
  // files filtered and capped. Accepts metadata-only files (no text).
  function sanitizeProjects(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    const seen = new Set();
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      if (!id || seen.has(id)) continue;
      const name = normalizeProjectName(item.name).slice(0, MAX_PROJECT_NAME);
      if (!name) continue;
      seen.add(id);
      const instructions = typeof item.instructions === 'string'
        ? item.instructions.trim().slice(0, MAX_INSTRUCTIONS)
        : '';
      const files = [];
      if (Array.isArray(item.files)) {
        for (const f of item.files) {
          if (files.length >= MAX_FILES) break;
          if (!f || typeof f !== 'object') continue;
          const fname = normalizeFileName(f.name);
          if (!fname || fname.length > MAX_FILE_NAME || !ALLOWED_FILE_RE.test(fname)) continue;
          const text = typeof f.text === 'string' ? f.text.slice(0, MAX_FILE_CHARS) : '';
          const fid = typeof f.id === 'string' && f.id ? f.id : '';
          const size = Number.isFinite(f.size) ? f.size : text.length;
          files.push({ id: fid, name: fname, text, size });
        }
      }
      const created = Number.isFinite(item.created_at) ? item.created_at : Date.now();
      const updated = Number.isFinite(item.updated_at) ? item.updated_at : created;
      out.push({ id, name, instructions, files, created_at: created, updated_at: updated });
    }
    return out;
  }

  // Cap instructions + files (in order) to the 150KB budget minus framing.
  // Returns { instructions, files: [{name, text}], truncated }.
  function capProjectContext(instructions, files) {
    let instr = typeof instructions === 'string' ? instructions.trim() : '';
    if (instr.length > MAX_INSTRUCTIONS) instr = instr.slice(0, MAX_INSTRUCTIONS);
    const clean = [];
    if (Array.isArray(files)) {
      for (const raw of files) {
        if (clean.length >= MAX_FILES) break;
        const { value } = validateProjectFile(raw);
        if (value) clean.push(value);
      }
    }
    let budget = MAX_CONTEXT_CHARS - CONTEXT_FRAMING_RESERVE;
    let truncated = false;
    let outInstructions = instr;
    if (outInstructions.length > budget) {
      outInstructions = outInstructions.slice(0, budget);
      truncated = true;
      budget = 0;
    } else {
      budget -= outInstructions.length;
    }
    const outFiles = [];
    for (const f of clean) {
      if (budget <= 0) { truncated = true; break; }
      const overhead = f.name.length * 2 + 64;
      const room = budget - overhead;
      if (f.text.length <= room) {
        outFiles.push({ name: f.name, text: f.text });
        budget -= overhead + f.text.length;
      } else {
        if (room > 0) outFiles.push({ name: f.name, text: f.text.slice(0, room) });
        truncated = true;
        budget = 0;
        break;
      }
    }
    return { instructions: outInstructions, files: outFiles, truncated };
  }

  // The project fields for POST /api/chat. Logged-in users send only the id
  // (Worker looks it up + checks ownership); guests send capped context.
  function getChatPayloadFor(project, loggedIn) {
    if (!project || typeof project !== 'object') return {};
    if (loggedIn) {
      return typeof project.id === 'string' && project.id ? { project: { id: project.id } } : {};
    }
    const ctx = capProjectContext(project.instructions, project.files);
    if (!ctx.instructions && !ctx.files.length) return {};
    return {
      projectContext: {
        instructions: ctx.instructions,
        files: ctx.files.map((f) => ({ name: f.name, text: f.text })),
      },
    };
  }

  function projectsStorageKey(userId) {
    return userId ? PROJECTS_KEY + '::' + userId : PROJECTS_KEY;
  }

  const FeatProjects = {
    MAX_PROJECT_NAME,
    MAX_INSTRUCTIONS,
    MAX_FILE_NAME,
    MAX_FILES,
    MAX_FILE_CHARS,
    MAX_CONTEXT_CHARS,
    ALLOWED_FILE_RE,
    normalizeProjectName,
    validateProjectName,
    validateInstructions,
    normalizeFileName,
    validateProjectFile,
    sanitizeProjects,
    capProjectContext,
    getChatPayloadFor,
    projectsStorageKey,
  };
  globalThis.FeatProjects = FeatProjects;

  if (typeof document === 'undefined') return;
  if (typeof window === 'undefined') return;

  const ICON = {
    chevron: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>',
    project: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 12 12 17 22 12"/><polyline points="2 17 12 22 22 17"/></svg>',
    plus: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>',
    pen: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4z"/></svg>',
    trash: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>',
  };

  let projects = [];
  let collapsedProjects = {};
  let modalState = null; // { mode, projectId, existingFiles, pendingFiles, removedIds }

  function currentUser() {
    return (typeof authState !== 'undefined' && authState && authState.user) ? authState.user : null;
  }
  function currentUserId() {
    const user = currentUser();
    return user ? user.id : null;
  }
  function isLoggedIn() {
    return !!currentUser();
  }

  function makeId(prefix) {
    return prefix + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
  }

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

  // --- local storage --------------------------------------------------------
  function loadLocal() {
    try {
      const raw = localStorage.getItem(projectsStorageKey(currentUserId()));
      projects = sanitizeProjects(raw ? JSON.parse(raw) : []);
    } catch (e) {
      projects = [];
    }
  }

  function saveLocal() {
    try {
      localStorage.setItem(projectsStorageKey(currentUserId()), JSON.stringify(projects));
    } catch (e) { /* storage full or blocked: keep in-memory list */ }
  }

  function loadCollapsed() {
    try {
      const parsed = JSON.parse(localStorage.getItem(COLLAPSED_KEY) || '{}');
      collapsedProjects = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (e) {
      collapsedProjects = {};
    }
  }
  function isProjectCollapsed(id) {
    return !!collapsedProjects[id];
  }
  function setProjectCollapsed(id, value) {
    if (value) collapsedProjects[id] = true;
    else delete collapsedProjects[id];
    try {
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify(collapsedProjects));
    } catch (e) { /* ignore */ }
  }

  // Conversations whose project no longer exists return to the root list.
  function pruneOrphanLinks() {
    if (typeof conversations === 'undefined' || !conversations) return false;
    const ids = new Set(projects.map((p) => p.id));
    let changed = false;
    Object.keys(conversations).forEach((cid) => {
      const convo = conversations[cid];
      if (convo && convo.projectId && !ids.has(convo.projectId)) {
        delete convo.projectId;
        changed = true;
      }
    });
    if (changed) {
      if (typeof saveAllConversations === 'function') saveAllConversations();
      updateHeaderChip();
      if (typeof renderConversationList === 'function') renderConversationList();
    }
    return changed;
  }

  // --- sidebar projects section --------------------------------------------
  function injectSidebarSection() {
    const sidebarEl = document.getElementById('sidebar');
    if (!sidebarEl || document.getElementById('projects-section')) return;
    const anchor = sidebarEl.querySelector('.sidebar-header');
    const section = document.createElement('div');
    section.id = 'projects-section';
    section.className = 'projects-section';
    section.innerHTML =
      '<div class="projects-header">' +
        '<span class="projects-title">Projects</span>' +
        '<button type="button" class="projects-new-btn" id="new-project-btn" title="Create a new project">+ New project</button>' +
      '</div>' +
      '<div class="projects-list" id="projects-list"></div>';
    if (anchor && anchor.parentNode === sidebarEl) anchor.insertAdjacentElement('afterend', section);
    else sidebarEl.insertBefore(section, sidebarEl.firstChild);
    const newBtn = document.getElementById('new-project-btn');
    if (newBtn) newBtn.addEventListener('click', openNewProjectModal);
  }

  function projectConversations(projectId) {
    const list = [];
    if (typeof conversations === 'undefined' || !conversations) return list;
    Object.keys(conversations).forEach((id) => {
      const convo = conversations[id];
      if (convo && convo.projectId === projectId) list.push({ id, convo });
    });
    list.sort(compareConversations);
    return list;
  }

  function compareConversations(a, b) {
    const ap = a.convo && a.convo.pinned ? 1 : 0;
    const bp = b.convo && b.convo.pinned ? 1 : 0;
    if (ap !== bp) return bp - ap;
    return ((b.convo && b.convo.updated) || 0) - ((a.convo && a.convo.updated) || 0);
  }

  function buildConversationRow(id, convo) {
    const item = document.createElement('div');
    item.className = 'conversation-item in-folder' + (id === activeConversationId ? ' active' : '');
    item.dataset.id = id;
    item.onclick = (e) => {
      if (e.target.closest('.conversation-delete') || e.target.closest('.conversation-pin') ||
          e.target.closest('.conversation-rename')) return;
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
    return item;
  }

  function buildProjectElement(project) {
    const collapsed = isProjectCollapsed(project.id);
    const items = projectConversations(project.id);
    const section = document.createElement('div');
    section.className = 'folder-section project-section' + (collapsed ? ' collapsed' : '');
    section.dataset.projectId = project.id;

    const header = document.createElement('div');
    header.className = 'folder-header project-header';

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'folder-toggle project-toggle';
    toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    const children = document.createElement('div');
    children.className = 'folder-children project-children';
    children.id = 'project-children-' + String(project.id).replace(/[^a-zA-Z0-9_-]/g, '_');
    toggle.setAttribute('aria-controls', children.id);
    toggle.innerHTML =
      '<span class="folder-chevron">' + ICON.chevron + '</span>' +
      '<span class="folder-icon project-icon">' + ICON.project + '</span>' +
      '<span class="folder-name">' + esc(project.name) + '</span>' +
      '<span class="folder-count" aria-label="' + items.length + ' conversations">' + items.length + '</span>';
    toggle.addEventListener('click', () => {
      setProjectCollapsed(project.id, !isProjectCollapsed(project.id));
      renderProjects();
    });

    const actions = document.createElement('span');
    actions.className = 'folder-actions project-actions';
    const newChatBtn = document.createElement('button');
    newChatBtn.type = 'button';
    newChatBtn.className = 'project-newchat-btn';
    newChatBtn.title = 'New chat in ' + project.name;
    newChatBtn.setAttribute('aria-label', 'New chat in ' + project.name);
    newChatBtn.innerHTML = ICON.plus;
    newChatBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      startChatInProject(project.id);
    });
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'folder-rename-btn project-edit-btn';
    editBtn.title = 'Edit project';
    editBtn.setAttribute('aria-label', 'Edit project ' + project.name);
    editBtn.innerHTML = ICON.pen;
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openEditProjectModal(project.id);
    });
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'folder-delete-btn project-delete-btn';
    delBtn.title = 'Delete project';
    delBtn.setAttribute('aria-label', 'Delete project ' + project.name);
    delBtn.innerHTML = ICON.trash;
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      deleteProjectFlow(project.id);
    });
    actions.append(newChatBtn, editBtn, delBtn);
    header.append(toggle, actions);

    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'folder-empty';
      empty.textContent = 'No conversations yet';
      children.appendChild(empty);
    } else {
      items.forEach(({ id, convo }) => children.appendChild(buildConversationRow(id, convo)));
    }
    section.append(header, children);
    return section;
  }

  function renderProjects() {
    const list = document.getElementById('projects-list');
    if (!list) return;
    list.innerHTML = '';
    const sorted = projects.slice().sort((a, b) =>
      (b.updated_at || 0) - (a.updated_at || 0) || (b.created_at || 0) - (a.created_at || 0));
    if (!sorted.length) {
      const empty = document.createElement('div');
      empty.className = 'projects-empty';
      empty.textContent = 'No projects yet. Group chats with shared instructions and files.';
      list.appendChild(empty);
      return;
    }
    sorted.forEach((project) => list.appendChild(buildProjectElement(project)));
  }

  // --- conversation header chip --------------------------------------------
  function ensureHeaderChip() {
    const headerLeft = document.querySelector('.chat-header .header-left');
    if (!headerLeft) return null;
    let chip = document.getElementById('conversation-project-chip');
    if (!chip) {
      chip = document.createElement('span');
      chip.id = 'conversation-project-chip';
      chip.className = 'conversation-project-chip';
      chip.hidden = true;
      headerLeft.appendChild(chip);
    }
    return chip;
  }

  function updateHeaderChip() {
    const chip = ensureHeaderChip();
    if (!chip) return;
    const convo = (typeof activeConversationId !== 'undefined' && activeConversationId && typeof conversations !== 'undefined')
      ? conversations[activeConversationId] : null;
    const project = convo && convo.projectId ? projects.find((p) => p.id === convo.projectId) : null;
    if (chip.parentNode) chip.parentNode.classList.toggle('has-project-chip', !!project);
    if (!project) {
      chip.hidden = true;
      chip.textContent = '';
      chip.removeAttribute('title');
      return;
    }
    chip.hidden = false;
    chip.title = 'Project: ' + project.name;
    chip.innerHTML = ICON.project + '<span>' + esc(project.name) + '</span>';
  }

  // --- project actions ------------------------------------------------------
  function startChatInProject(projectId) {
    const project = projects.find((p) => p.id === projectId);
    if (!project) return;
    const id = createConversation();
    const convo = conversations[id];
    if (convo) {
      // projectId is local-only: /api/conversations ignores unknown fields and
      // the server conversation rows have no project column.
      convo.projectId = projectId;
      saveAllConversations();
    }
    switchConversation(id);
    if (typeof userInput !== 'undefined' && userInput) userInput.focus();
  }

  function deleteProjectFlow(projectId) {
    const project = projects.find((p) => p.id === projectId);
    if (!project) return;
    const count = projectConversations(projectId).length;
    const msg = count
      ? `Delete project "${project.name}"? Its ${count} conversation${count === 1 ? '' : 's'} will stay in your chat list.`
      : `Delete project "${project.name}"?`;
    if (typeof window.confirm === 'function' && !window.confirm(msg)) return;
    projects = projects.filter((p) => p.id !== projectId);
    saveLocal();
    // Conversations survive; just detach them from the deleted project so they
    // return to the regular chat list.
    let changed = false;
    if (typeof conversations !== 'undefined' && conversations) {
      Object.keys(conversations).forEach((cid) => {
        const convo = conversations[cid];
        if (convo && convo.projectId === projectId) {
          delete convo.projectId;
          changed = true;
        }
      });
    }
    if (changed && typeof saveAllConversations === 'function') saveAllConversations();
    if (isLoggedIn() && typeof api === 'function') {
      Promise.resolve(api('DELETE', '/api/projects/' + encodeURIComponent(projectId))).catch(() => {});
    }
    renderProjects();
    updateHeaderChip();
    if (typeof renderConversationList === 'function') renderConversationList();
    showToast('Project deleted', 'success');
  }

  // --- server sync (logged-in users) ---------------------------------------
  async function pullFromServer() {
    const user = currentUser();
    if (!user || typeof api !== 'function') return;
    const res = await api('GET', '/api/projects');
    if (!res || !res.ok || !res.data || !Array.isArray(res.data.projects)) return;
    if (currentUserId() !== user.id) return;
    projects = sanitizeProjects(res.data.projects);
    saveLocal();
    renderProjects();
    updateHeaderChip();
    if (typeof renderConversationList === 'function') renderConversationList();
  }

  async function syncCreateProject(project) {
    const user = currentUser();
    if (!user || typeof api !== 'function') return;
    const oldId = project.id;
    let res;
    try {
      res = await api('POST', '/api/projects', {
        id: project.id,
        name: project.name,
        instructions: project.instructions,
        files: project.files.map((f) => ({ name: f.name, text: f.text })),
      });
    } catch (e) {
      res = null;
    }
    if (currentUserId() !== user.id) return;
    if (!res || !res.ok || !res.data || !res.data.project) {
      const err = res && res.data && res.data.error ? res.data.error : 'Could not save the project to your account.';
      showToast(err, 'error');
      await pullFromServer();
      return;
    }
    const saved = res.data.project;
    const current = projects.find((p) => p.id === oldId);
    if (!current) return;
    if (typeof saved.id === 'string' && saved.id && saved.id !== oldId) {
      current.id = saved.id;
      if (typeof conversations !== 'undefined' && conversations) {
        Object.keys(conversations).forEach((cid) => {
          const convo = conversations[cid];
          if (convo && convo.projectId === oldId) convo.projectId = saved.id;
        });
        if (typeof saveAllConversations === 'function') saveAllConversations();
      }
    }
    const serverFiles = Array.isArray(saved.files) ? saved.files : [];
    serverFiles.forEach((sf) => {
      const local = current.files.find((f) => f.name === sf.name);
      if (local && sf.id) local.id = sf.id;
    });
    current.created_at = saved.created_at || current.created_at;
    current.updated_at = saved.updated_at || current.updated_at;
    saveLocal();
    renderProjects();
    updateHeaderChip();
  }

  async function syncEditProject(project, removedIds, addedFiles) {
    const user = currentUser();
    if (!user || typeof api !== 'function') return;
    const base = '/api/projects/' + encodeURIComponent(project.id);
    let failed = null;
    try {
      const patch = await api('PATCH', base, { name: project.name, instructions: project.instructions });
      if (!patch || !patch.ok) failed = (patch && patch.data && patch.data.error) || 'Could not save the project.';
      for (const fileId of removedIds) {
        if (!fileId) continue;
        const res = await api('DELETE', base + '/files', { fileId });
        if (!res || !res.ok) failed = failed || (res && res.data && res.data.error) || 'Could not remove a file.';
      }
      for (const f of addedFiles) {
        const res = await api('POST', base + '/files', { name: f.name, text: f.text });
        if (!res || !res.ok || !res.data || !res.data.file) {
          failed = failed || (res && res.data && res.data.error) || 'Could not add a file.';
        } else if (res.data.file.id) {
          const local = project.files.find((x) => x.name === f.name);
          if (local) local.id = res.data.file.id;
        }
      }
    } catch (e) {
      failed = failed || 'Could not save the project.';
    }
    if (currentUserId() !== user.id) return;
    if (failed) showToast(failed, 'error');
    saveLocal();
    await pullFromServer();
  }

  // --- project modal --------------------------------------------------------
  function ensureModal() {
    if (document.getElementById('project-modal')) return;
    const el = document.createElement('div');
    el.className = 'settings-modal project-modal';
    el.id = 'project-modal';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    el.setAttribute('aria-labelledby', 'project-modal-title');
    el.innerHTML =
      '<div class="settings-content project-modal-content">' +
        '<div class="settings-header">' +
          '<h2 id="project-modal-title">New project</h2>' +
          '<button type="button" class="settings-close" id="project-modal-close" aria-label="Close">×</button>' +
        '</div>' +
        '<form id="project-form" class="project-form" novalidate>' +
          '<label class="project-field">' +
            '<span class="project-label">Name</span>' +
            '<input type="text" id="project-name-input" class="settings-input project-input" maxlength="' + MAX_PROJECT_NAME + '" placeholder="e.g. Thesis research" autocomplete="off" required>' +
          '</label>' +
          '<label class="project-field">' +
            '<span class="project-label">Instructions <span class="project-optional">(optional)</span></span>' +
            '<textarea id="project-instructions-input" class="settings-input project-input project-textarea" maxlength="' + MAX_INSTRUCTIONS + '" rows="5" placeholder="Shared instructions the assistant should follow in every chat in this project..."></textarea>' +
            '<span class="project-counter" id="project-instructions-count">0 / ' + MAX_INSTRUCTIONS + '</span>' +
          '</label>' +
          '<div class="project-field">' +
            '<span class="project-label">Knowledge files <span class="project-optional">(up to ' + MAX_FILES + ' text files, max 100KB each)</span></span>' +
            '<input type="file" id="project-file-input" class="project-file-input" multiple accept="' + FILE_ACCEPT + '">' +
            '<div class="project-hint">.txt, .md, .csv, .json and common code files, read as text in your browser.</div>' +
            '<ul class="project-files-list" id="project-files-list"></ul>' +
          '</div>' +
          '<div class="project-modal-error" id="project-modal-error" role="alert"></div>' +
          '<div class="settings-button-group project-modal-actions">' +
            '<button type="button" class="settings-button secondary" id="project-cancel-btn">Cancel</button>' +
            '<button type="submit" class="settings-button" id="project-save-btn">Save project</button>' +
          '</div>' +
        '</form>' +
      '</div>';
    document.body.appendChild(el);

    el.addEventListener('click', (e) => {
      if (e.target === el) closeProjectModal();
    });
    const closeBtn = el.querySelector('#project-modal-close');
    if (closeBtn) closeBtn.addEventListener('click', closeProjectModal);
    const cancelBtn = el.querySelector('#project-cancel-btn');
    if (cancelBtn) cancelBtn.addEventListener('click', closeProjectModal);
    const form = el.querySelector('#project-form');
    if (form) form.addEventListener('submit', handleModalSubmit);
    const instr = el.querySelector('#project-instructions-input');
    if (instr) instr.addEventListener('input', updateInstructionsCount);
    const fileInput = el.querySelector('#project-file-input');
    if (fileInput) fileInput.addEventListener('change', handleFilePick);
    const filesList = el.querySelector('#project-files-list');
    if (filesList) filesList.addEventListener('click', handleFileListClick);
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !el.classList.contains('active')) return;
      e.preventDefault();
      e.stopPropagation();
      closeProjectModal();
    }, true);
  }

  function updateInstructionsCount() {
    const input = document.getElementById('project-instructions-input');
    const count = document.getElementById('project-instructions-count');
    if (count) count.textContent = (input ? input.value.length : 0) + ' / ' + MAX_INSTRUCTIONS;
  }

  function setModalError(message) {
    const el = document.getElementById('project-modal-error');
    if (el) el.textContent = message || '';
  }

  function showProjectModal() {
    ensureModal();
    const el = document.getElementById('project-modal');
    if (!el) return;
    setModalError('');
    updateInstructionsCount();
    renderModalFiles();
    el.classList.add('active');
    document.body.style.overflow = 'hidden';
    const nameInput = document.getElementById('project-name-input');
    if (nameInput) setTimeout(() => nameInput.focus(), 30);
  }

  function closeProjectModal() {
    const el = document.getElementById('project-modal');
    if (!el) return;
    el.classList.remove('active');
    document.body.style.overflow = '';
    modalState = null;
  }

  function openNewProjectModal() {
    modalState = { mode: 'new', projectId: null, existingFiles: [], pendingFiles: [], removedIds: new Set() };
    const title = document.getElementById('project-modal-title');
    if (title) title.textContent = 'New project';
    const nameInput = document.getElementById('project-name-input');
    if (nameInput) nameInput.value = '';
    const instr = document.getElementById('project-instructions-input');
    if (instr) instr.value = '';
    const saveBtn = document.getElementById('project-save-btn');
    if (saveBtn) saveBtn.textContent = 'Create project';
    showProjectModal();
  }

  function openEditProjectModal(projectId) {
    const project = projects.find((p) => p.id === projectId);
    if (!project) return;
    modalState = {
      mode: 'edit',
      projectId,
      existingFiles: project.files.map((f) => ({
        id: f.id, name: f.name, size: f.size || (f.text ? f.text.length : 0),
        text: typeof f.text === 'string' ? f.text : '',
      })),
      pendingFiles: [],
      removedIds: new Set(),
    };
    const title = document.getElementById('project-modal-title');
    if (title) title.textContent = 'Edit project';
    const nameInput = document.getElementById('project-name-input');
    if (nameInput) nameInput.value = project.name;
    const instr = document.getElementById('project-instructions-input');
    if (instr) instr.value = project.instructions || '';
    const saveBtn = document.getElementById('project-save-btn');
    if (saveBtn) saveBtn.textContent = 'Save changes';
    showProjectModal();

    // Logged-in list rows carry file metadata only; fetch full files for the
    // edit dialog (text is kept for local display/duplicate checks).
    if (isLoggedIn() && typeof api === 'function') {
      api('GET', '/api/projects/' + encodeURIComponent(projectId)).then((res) => {
        if (!res || !res.ok || !res.data || !res.data.project) return;
        if (!modalState || modalState.mode !== 'edit' || modalState.projectId !== projectId) return;
        const files = Array.isArray(res.data.project.files) ? res.data.project.files : [];
        modalState.existingFiles = files.map((f) => ({
          id: f.id,
          name: f.name,
          size: Number.isFinite(f.size) ? f.size : 0,
          text: typeof f.text === 'string' ? f.text : '',
        }));
        renderModalFiles();
      }).catch(() => {});
    }
  }

  function formatFileSize(size) {
    const n = Number.isFinite(size) ? size : 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1).replace(/\.0$/, '') + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function modalVisibleFiles() {
    if (!modalState) return [];
    const kept = modalState.existingFiles
      .filter((f) => !modalState.removedIds.has(f.id))
      .map((f) => ({ id: f.id, name: f.name, size: f.size, kind: 'existing', text: f.text }));
    const pending = modalState.pendingFiles.map((f) => ({ id: f.id, name: f.name, size: f.size, kind: 'pending', text: f.text }));
    return kept.concat(pending);
  }

  function renderModalFiles() {
    const list = document.getElementById('project-files-list');
    if (!list || !modalState) return;
    list.innerHTML = '';
    const files = modalVisibleFiles();
    if (!files.length) {
      const li = document.createElement('li');
      li.className = 'project-files-empty';
      li.textContent = 'No files attached.';
      list.appendChild(li);
      return;
    }
    files.forEach((f) => {
      const li = document.createElement('li');
      li.className = 'project-file-row';
      const name = document.createElement('span');
      name.className = 'project-file-name';
      name.textContent = f.name;
      name.title = f.name;
      const size = document.createElement('span');
      size.className = 'project-file-size';
      size.textContent = formatFileSize(f.size);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'project-file-remove';
      remove.dataset.kind = f.kind;
      remove.dataset.id = f.id;
      remove.title = 'Remove ' + f.name;
      remove.setAttribute('aria-label', 'Remove ' + f.name);
      remove.textContent = '×';
      li.append(name, size, remove);
      list.appendChild(li);
    });
  }

  function handleFileListClick(e) {
    if (!modalState || !e.target.closest) return;
    const btn = e.target.closest('.project-file-remove');
    if (!btn) return;
    const id = btn.dataset.id;
    if (btn.dataset.kind === 'existing') {
      modalState.removedIds.add(id);
    } else {
      modalState.pendingFiles = modalState.pendingFiles.filter((f) => f.id !== id);
    }
    setModalError('');
    renderModalFiles();
  }

  async function handleFilePick(e) {
    if (!modalState) return;
    const input = e.target;
    const picked = Array.from(input.files || []);
    input.value = '';
    for (const file of picked) {
      if (!file) continue;
      const name = normalizeFileName(file.name);
      if (!name || !ALLOWED_FILE_RE.test(name)) {
        setModalError('Unsupported file type: ' + file.name + '. Use .txt, .md, .csv, .json, or code files.');
        continue;
      }
      if (name.length > MAX_FILE_NAME) {
        setModalError(file.name + ': file name is too long.');
        continue;
      }
      const current = modalVisibleFiles();
      if (current.length >= MAX_FILES) {
        setModalError('A project can have at most ' + MAX_FILES + ' files.');
        break;
      }
      if (current.some((f) => f.name.toLowerCase() === name.toLowerCase())) {
        setModalError('A file named "' + name + '" is already attached.');
        continue;
      }
      if (file.size > MAX_FILE_CHARS) {
        setModalError(file.name + ' is too large (max 100KB).');
        continue;
      }
      let text = '';
      try {
        text = await file.text();
      } catch (err) {
        setModalError('Could not read ' + file.name + '.');
        continue;
      }
      if (text.length > MAX_FILE_CHARS) {
        setModalError(file.name + ' is too large (max 100KB).');
        continue;
      }
      modalState.pendingFiles.push({ id: makeId('pfile'), name, text, size: text.length });
    }
    renderModalFiles();
  }

  function handleModalSubmit(e) {
    if (e) e.preventDefault();
    if (!modalState) return;
    const nameInput = document.getElementById('project-name-input');
    const instrInput = document.getElementById('project-instructions-input');
    const nameRes = validateProjectName(nameInput ? nameInput.value : '');
    if (nameRes.error) {
      setModalError(nameRes.error);
      if (nameInput) nameInput.focus();
      return;
    }
    const instrRes = validateInstructions(instrInput ? instrInput.value : '');
    if (instrRes.error) {
      setModalError(instrRes.error);
      if (instrInput) instrInput.focus();
      return;
    }
    if (modalVisibleFiles().length > MAX_FILES) {
      setModalError('A project can have at most ' + MAX_FILES + ' files.');
      return;
    }
    if (modalState.mode === 'new') {
      saveNewProject(nameRes.value, instrRes.value, modalState.pendingFiles.slice());
    } else {
      const removed = Array.from(modalState.removedIds);
      const pending = modalState.pendingFiles.slice();
      if (!saveProjectEdit(modalState.projectId, nameRes.value, instrRes.value, removed, pending)) return;
    }
    closeProjectModal();
  }

  function saveNewProject(name, instructions, files) {
    const ts = Date.now();
    const project = {
      id: makeId('proj'),
      name,
      instructions,
      files: files.map((f) => ({ id: makeId('pfile'), name: f.name, text: f.text, size: f.text.length })),
      created_at: ts,
      updated_at: ts,
    };
    projects.push(project);
    saveLocal();
    renderProjects();
    showToast('Project created', 'success');
    if (isLoggedIn()) syncCreateProject(project);
  }

  function saveProjectEdit(projectId, name, instructions, removedIds, pendingFiles) {
    const project = projects.find((p) => p.id === projectId);
    if (!project) return false;
    const removed = new Set(removedIds);
    const kept = project.files.filter((f) => !removed.has(f.id));
    const added = pendingFiles.map((f) => ({
      id: makeId('pfile'), name: f.name, text: f.text, size: f.text.length,
    }));
    if (kept.length + added.length > MAX_FILES) {
      setModalError('A project can have at most ' + MAX_FILES + ' files.');
      return false;
    }
    project.name = name;
    project.instructions = instructions;
    project.files = kept.concat(added);
    project.updated_at = Date.now();
    saveLocal();
    renderProjects();
    updateHeaderChip();
    showToast('Project updated', 'success');
    if (isLoggedIn()) syncEditProject(project, removedIds, added);
    return true;
  }

  // --- chat / folder integration hooks --------------------------------------
  function installSwitchHook() {
    if (typeof window.switchConversation !== 'function') return;
    const prev = window.switchConversation;
    window.switchConversation = async function () {
      const result = await prev.apply(this, arguments);
      // Runs after the current identity's conversations are loaded, so an
      // orphaned projectId is cleared only once both sides are in place.
      pruneOrphanLinks();
      renderProjects();
      updateHeaderChip();
      return result;
    };
  }

  function decorateProjectRows() {
    const listEl = document.getElementById('conversation-list');
    if (!listEl) return;
    listEl.querySelectorAll('.conversation-item').forEach((item) => {
      const id = item.dataset.id;
      const convo = id && typeof conversations !== 'undefined' && conversations ? conversations[id] : null;
      if (!convo || !convo.projectId) return;
      const project = projects.find((p) => p.id === convo.projectId);
      if (!project) return;
      if (item.querySelector('.project-tag')) return;
      const tag = document.createElement('div');
      tag.className = 'conversation-folder-tag project-tag';
      tag.title = 'Project: ' + project.name;
      tag.innerHTML = ICON.project + '<span>' + esc(project.name) + '</span>';
      const title = item.querySelector('.conversation-title');
      if (title && title.parentNode === item) title.insertAdjacentElement('afterend', tag);
      else item.insertBefore(tag, item.querySelector('.conversation-meta'));
    });
  }

  // feat-folders.js owns FeatSearch.renderList (grouped list + flat search).
  // Wrap it so the project section stays in sync and project chats found by
  // search get a project tag.
  function installRenderHook() {
    if (!window.FeatSearch || typeof window.FeatSearch.renderList !== 'function') return;
    const prev = window.FeatSearch.renderList;
    window.FeatSearch.renderList = function () {
      const result = prev.apply(this, arguments);
      renderProjects();
      decorateProjectRows();
      return result;
    };
  }

  // --- chat payload + auth hooks (called from chat-stream / storage-and-sync)
  function getChatPayload(conversationId) {
    if (typeof conversations === 'undefined' || !conversations) return {};
    const convo = conversationId ? conversations[conversationId] : null;
    if (!convo || !convo.projectId) return {};
    const project = projects.find((p) => p.id === convo.projectId);
    if (!project) return {};
    return getChatPayloadFor(project, isLoggedIn());
  }

  async function onAuth() {
    modalState = null;
    loadLocal();
    renderProjects();
    updateHeaderChip();
    await pullFromServer();
  }

  function onLogout() {
    modalState = null;
    loadLocal();
    renderProjects();
    updateHeaderChip();
  }

  Object.assign(FeatProjects, { getChatPayload, onAuth, onLogout });

  // --- init -----------------------------------------------------------------
  injectSidebarSection();
  ensureHeaderChip();
  ensureModal();
  loadCollapsed();
  loadLocal();
  installSwitchHook();
  installRenderHook();
  pruneOrphanLinks();
  renderProjects();
  updateHeaderChip();
  if (typeof renderConversationList === 'function') renderConversationList();
})();
