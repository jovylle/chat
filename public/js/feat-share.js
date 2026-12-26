// Read-only share links (item 2.5). Logged-in users get a Share button in the
// header: it snapshots the active conversation (role, content, timestamps and
// model label only) via POST /api/shares and shows the copyable /s/<id> URL,
// a Stop sharing action, and the user's other active links. The public page
// itself is public/share.html, served by the Worker at /s/<id>.
//
// Pure helpers are exported on globalThis.FeatShare for Node unit tests.
(function () {
  'use strict';

  const MAX_TITLE = 200;
  const MAX_MODEL = 100;

  function clampText(value, max) {
    return typeof value === 'string' ? value.trim().slice(0, max) : '';
  }

  // Reduce a client conversation to the fields a public snapshot may keep.
  // Everything else (attachments, feedback, versions, keys, ids) is dropped.
  function buildSnapshot(convo, modelLabel) {
    const c = convo && typeof convo === 'object' ? convo : {};
    const msgs = Array.isArray(c.messages) ? c.messages : [];
    const messages = [];
    for (const m of msgs) {
      if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string') continue;
      const out = { role: m.role, content: m.content };
      const ts = m.createdAt != null ? m.createdAt : (m.timestamp != null ? m.timestamp : m.created);
      if (typeof ts === 'number' && Number.isFinite(ts)) out.createdAt = ts;
      const model = clampText(m.model, MAX_MODEL);
      if (model) out.model = model;
      messages.push(out);
    }
    return {
      title: clampText(c.title, MAX_TITLE) || 'New Chat',
      model: clampText(modelLabel, MAX_MODEL),
      createdAt: Date.now(),
      messages,
    };
  }

  function shareUrl(origin, id) {
    return String(origin || '').replace(/\/+$/, '') + '/s/' + encodeURIComponent(id);
  }

  globalThis.FeatShare = { buildSnapshot, shareUrl };

  if (typeof document === 'undefined') return;
  const headerActions = document.querySelector('.chat-header .header-actions');
  if (!headerActions) return;

  const shareBtn = document.createElement('button');
  shareBtn.type = 'button';
  shareBtn.id = 'share-btn';
  shareBtn.className = 'theme-toggle share-btn';
  shareBtn.title = 'Share conversation';
  shareBtn.setAttribute('aria-label', 'Share conversation');
  shareBtn.style.display = 'none';
  shareBtn.innerHTML = '<i class="fa-solid fa-share-nodes" aria-hidden="true"></i>';
  headerActions.insertBefore(shareBtn, headerActions.firstChild);

  let modal = null;
  let currentId = null;
  let currentUrl = '';
  let shares = [];
  let openSeq = 0;

  function isLoggedIn() {
    return typeof authState !== 'undefined' && !!authState && !!authState.user;
  }
  function toast(message, type) {
    if (typeof showToast === 'function') showToast(message, type || 'success');
  }
  function callApi(method, path, body) {
    if (typeof api !== 'function') return Promise.resolve({ ok: false, status: 0, data: {} });
    return api(method, path, body);
  }

  function resolveModelLabel(convo) {
    const slug = (convo && convo.model) || (typeof apiConfig !== 'undefined' && apiConfig ? apiConfig.model : '');
    if (!slug) return '';
    const list = typeof MODELS !== 'undefined' && Array.isArray(MODELS) ? MODELS : [];
    const hit = list.find((m) => m.slug === slug);
    return (hit && hit.label) || slug;
  }

  function buildModal() {
    modal = document.createElement('div');
    modal.className = 'settings-modal';
    modal.id = 'share-modal';
    modal.setAttribute('aria-hidden', 'true');
    modal.innerHTML =
      '<div class="settings-content share-content" role="dialog" aria-modal="true" aria-labelledby="share-title">' +
        '<div class="settings-header">' +
          '<h2 id="share-title">Share conversation</h2>' +
          '<button type="button" class="settings-close" id="share-close" aria-label="Close">×</button>' +
        '</div>' +
        '<div class="settings-section">' +
          '<p>Anyone with this link can view a read-only snapshot of the conversation. Messages sent after sharing are not included.</p>' +
          '<div class="share-status" id="share-status" role="status"></div>' +
          '<div class="share-current" id="share-current" hidden>' +
            '<div class="share-link-box">' +
              '<input type="text" class="settings-input share-url" id="share-url" readonly aria-label="Share link">' +
              '<button type="button" class="settings-button share-copy" id="share-copy">Copy</button>' +
            '</div>' +
            '<button type="button" class="settings-button share-danger" id="share-stop">Stop sharing</button>' +
          '</div>' +
        '</div>' +
        '<div class="settings-section">' +
          '<h3>Existing links</h3>' +
          '<div class="share-list" id="share-list"></div>' +
        '</div>' +
      '</div>';
    document.body.appendChild(modal);

    modal.querySelector('#share-close').addEventListener('click', closeModal);
    modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });
    modal.querySelector('#share-copy').addEventListener('click', () => copyLink(modal.querySelector('#share-url')));
    modal.querySelector('#share-stop').addEventListener('click', async () => {
      if (!currentId) return;
      if (!(await revoke(currentId))) return;
      setStatus('Sharing stopped for this link.');
      renderCurrent();
      renderList();
    });
    modal.querySelector('#share-list').addEventListener('click', async (e) => {
      const btn = e.target.closest ? e.target.closest('[data-action]') : null;
      if (!btn) return;
      const row = btn.closest('.share-row');
      const id = row && row.dataset.id;
      if (!id) return;
      if (btn.dataset.action === 'copy') { copyLink(row.querySelector('input')); return; }
      if (btn.dataset.action === 'stop') {
        btn.disabled = true;
        if (await revoke(id)) renderList();
        else btn.disabled = false;
      }
    });
  }

  function setStatus(text, isError) {
    if (!modal) return;
    const el = modal.querySelector('#share-status');
    el.textContent = text || '';
    el.classList.toggle('error', !!isError);
  }

  function renderCurrent() {
    if (!modal) return;
    const box = modal.querySelector('#share-current');
    const input = modal.querySelector('#share-url');
    box.hidden = !currentId;
    input.value = currentId ? currentUrl : '';
  }

  function renderList() {
    if (!modal) return;
    const list = modal.querySelector('#share-list');
    list.innerHTML = '';
    const others = shares.filter((s) => s.id !== currentId);
    if (!others.length) {
      const empty = document.createElement('p');
      empty.className = 'share-empty';
      empty.textContent = currentId ? 'No other active links.' : 'No active share links.';
      list.appendChild(empty);
      return;
    }
    others.forEach((s) => {
      const row = document.createElement('div');
      row.className = 'share-row';
      row.dataset.id = s.id;

      const info = document.createElement('div');
      info.className = 'share-row-info';
      const title = document.createElement('div');
      title.className = 'share-row-title';
      title.textContent = s.title || 'New Chat';
      const meta = document.createElement('div');
      meta.className = 'share-row-meta';
      meta.textContent = typeof formatDate === 'function'
        ? formatDate(s.createdAt)
        : new Date(s.createdAt).toLocaleDateString();
      info.append(title, meta);

      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'settings-input share-url';
      input.readOnly = true;
      input.value = shareUrl(location.origin, s.id);
      input.setAttribute('aria-label', 'Share link for ' + (s.title || 'New Chat'));

      const actions = document.createElement('div');
      actions.className = 'share-row-actions';
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'settings-button share-copy';
      copy.dataset.action = 'copy';
      copy.textContent = 'Copy';
      const stop = document.createElement('button');
      stop.type = 'button';
      stop.className = 'settings-button share-danger';
      stop.dataset.action = 'stop';
      stop.textContent = 'Stop sharing';
      actions.append(copy, stop);

      row.append(info, input, actions);
      list.appendChild(row);
    });
  }

  async function openModal() {
    if (!isLoggedIn()) { toast('Log in to share conversations.', 'error'); return; }
    const convo = typeof activeConversationId !== 'undefined' && activeConversationId && typeof conversations !== 'undefined'
      ? conversations[activeConversationId] : null;
    if (!convo || !Array.isArray(convo.messages) || !convo.messages.length) {
      toast('Start a conversation before sharing.', 'error');
      return;
    }
    if (!modal) buildModal();
    const seq = ++openSeq;
    currentId = null;
    currentUrl = '';
    shares = [];
    modal.classList.add('active');
    modal.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
    setStatus('Creating link…');
    renderCurrent();
    renderList();

    const snapshot = buildSnapshot(convo, resolveModelLabel(convo));
    const [created, listed] = await Promise.all([
      callApi('POST', '/api/shares', Object.assign({ conversationId: activeConversationId }, snapshot)),
      callApi('GET', '/api/shares'),
    ]);
    if (seq !== openSeq) return; // modal closed or reopened while requests were in flight
    shares = listed.ok && listed.data && Array.isArray(listed.data.shares) ? listed.data.shares : [];
    if (created.ok && created.data && created.data.id) {
      currentId = created.data.id;
      currentUrl = shareUrl(location.origin, currentId);
      if (!shares.some((s) => s.id === currentId)) {
        const info = created.data.share || {};
        shares.unshift({ id: currentId, title: info.title || snapshot.title, createdAt: info.createdAt || Date.now() });
      }
      setStatus('');
    } else {
      setStatus((created.data && created.data.error) || 'Could not create a share link.', true);
    }
    renderCurrent();
    renderList();
  }

  function closeModal() {
    if (!modal) return;
    openSeq++;
    modal.classList.remove('active');
    modal.setAttribute('aria-hidden', 'true');
    document.body.style.overflow = '';
  }

  function legacyCopy(input) {
    if (!input) return false;
    try { input.focus(); input.select(); return document.execCommand('copy'); } catch (e) { return false; }
  }

  function copyLink(input) {
    const text = input ? input.value : currentUrl;
    const done = (ok) => toast(ok ? 'Link copied' : 'Could not copy link', ok ? 'success' : 'error');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => done(true)).catch(() => done(legacyCopy(input)));
    } else {
      done(legacyCopy(input));
    }
  }

  async function revoke(id) {
    const res = await callApi('DELETE', '/api/shares/' + encodeURIComponent(id));
    if (!res.ok) {
      toast((res.data && res.data.error) || 'Could not stop sharing.', 'error');
      return false;
    }
    shares = shares.filter((s) => s.id !== id);
    if (id === currentId) { currentId = null; currentUrl = ''; }
    toast('Sharing stopped');
    return true;
  }

  function syncShareButton() {
    shareBtn.style.display = isLoggedIn() ? '' : 'none';
    // The username text is hidden on narrow screens; keep it on the account button's title.
    const accountBtn = document.getElementById('account-btn');
    if (accountBtn) accountBtn.title = isLoggedIn() ? 'Account: ' + authState.user.username : 'Account';
    if (!isLoggedIn() && modal && modal.classList.contains('active')) closeModal();
  }

  shareBtn.addEventListener('click', openModal);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modal && modal.classList.contains('active')) closeModal();
  });

  // Login/logout updates #account-username via storage-and-sync.js; mirror it.
  const accountUsername = document.getElementById('account-username');
  if (accountUsername && typeof MutationObserver !== 'undefined') {
    new MutationObserver(syncShareButton).observe(accountUsername, {
      childList: true, characterData: true, subtree: true,
    });
  }
  syncShareButton();
})();
