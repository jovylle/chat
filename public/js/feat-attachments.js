// Item 2.1 — image + text-file attachments in the composer.
// Images are downscaled client-side (max 1568px, WebP/JPEG q0.85) and sent as
// OpenAI-style content parts on vision-capable models; text-like files become
// fenced blocks in the message text. Logged-in users upload images to R2 via
// /api/attachments; guests keep a 200px thumbnail in localStorage only.
// Pure helpers are exposed on globalThis.FeatAttachments for Node unit tests.
(function () {
  'use strict';

  const MAX_IMAGE_SIDE = 1568;
  const IMAGE_QUALITY = 0.85;
  const THUMB_SIDE = 200;
  const THUMB_QUALITY = 0.8;
  const MAX_FILE_BYTES = 200 * 1024;
  const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
  const MAX_IMAGES = 4;
  const MAX_TEXT_FILES = 4;

  const IMAGE_EXTENSIONS = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
  const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

  const TEXT_EXTENSIONS = new Set([
    'txt', 'text', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonc', 'log',
    'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'html', 'htm', 'css', 'scss', 'sass', 'less', 'xml', 'svg',
    'py', 'java', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'cs', 'go', 'rs', 'rb', 'php', 'swift', 'kt', 'kotlin', 'dart', 'lua', 'r', 'pl', 'scala',
    'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd', 'sql', 'graphql', 'gql', 'vue', 'svelte',
    'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env', 'dockerfile', 'makefile'
  ]);

  const LANG_BY_EXT = {
    txt: 'text', text: 'text', md: 'markdown', markdown: 'markdown', csv: 'csv', tsv: 'tsv',
    json: 'json', jsonc: 'json', js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'jsx',
    ts: 'typescript', tsx: 'tsx', html: 'html', htm: 'html', css: 'css', scss: 'scss', sass: 'sass', less: 'less',
    xml: 'xml', svg: 'xml', py: 'python', java: 'java', c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp',
    cs: 'csharp', go: 'go', rs: 'rust', rb: 'ruby', php: 'php', swift: 'swift', kt: 'kotlin', kotlin: 'kotlin',
    dart: 'dart', lua: 'lua', r: 'r', pl: 'perl', scala: 'scala', sh: 'bash', bash: 'bash', zsh: 'bash', fish: 'bash',
    ps1: 'powershell', bat: 'bat', cmd: 'bat', sql: 'sql', graphql: 'graphql', gql: 'graphql', vue: 'vue', svelte: 'svelte',
    yaml: 'yaml', yml: 'yaml', toml: 'toml', ini: 'ini', cfg: 'ini', conf: 'ini', env: 'dotenv', log: 'text'
  };

  function extensionOf(name) {
    const base = String(name || '').trim().toLowerCase();
    const idx = base.lastIndexOf('.');
    if (idx < 0 || idx === base.length - 1) return base === 'dockerfile' ? 'dockerfile' : base === 'makefile' ? 'makefile' : '';
    return base.slice(idx + 1);
  }

  function classifyFile(name, mime) {
    const type = String(mime || '').toLowerCase().split(';')[0].trim();
    const ext = extensionOf(name);
    if (IMAGE_EXTENSIONS[ext] || IMAGE_TYPES.includes(type)) return 'image';
    if (TEXT_EXTENSIONS.has(ext) || type.startsWith('text/') || type === 'application/json') return 'text';
    return 'unsupported';
  }

  // Scaled dimensions keeping the aspect ratio; never upscales.
  function computeResize(width, height, maxSide) {
    const w = Number(width) || 0;
    const h = Number(height) || 0;
    const max = Number(maxSide) > 0 ? Number(maxSide) : MAX_IMAGE_SIDE;
    if (w <= 0 || h <= 0) return { width: 0, height: 0, scale: 1 };
    const longest = Math.max(w, h);
    const scale = longest > max ? max / longest : 1;
    return {
      width: Math.max(1, Math.round(w * scale)),
      height: Math.max(1, Math.round(h * scale)),
      scale,
    };
  }

  function dataUrlBytes(dataUrl) {
    const raw = String(dataUrl || '');
    const comma = raw.indexOf(',');
    if (comma < 0) return 0;
    const b64 = raw.slice(comma + 1);
    const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
    return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
  }

  // Fenced block with the filename; fence grows if the content has backticks.
  function buildFencedBlock(filename, content) {
    const name = String(filename || 'file');
    const ext = extensionOf(name);
    const lang = LANG_BY_EXT[ext] || '';
    const body = String(content == null ? '' : content).replace(/\r\n?/g, '\n');
    const runs = body.match(/`+/g) || [];
    const longest = runs.reduce((m, r) => Math.max(m, r.length), 0);
    const fence = '`'.repeat(Math.max(3, longest + 1));
    const trailing = body.endsWith('\n') ? '' : '\n';
    return 'File: ' + name + '\n' + fence + lang + '\n' + body + trailing + fence;
  }

  // Builds the outbound /api/chat message for a caption + pending attachments.
  // Returns { content, parts, displayText }: `content` is the stored string
  // (caption + text-file blocks); `parts` is the OpenAI content-parts array
  // when images are present (null otherwise).
  function buildOutboundContent(caption, items) {
    const list = Array.isArray(items) ? items : [];
    const cap = typeof caption === 'string' ? caption.trim() : '';
    const images = [];
    let text = cap;
    for (const item of list) {
      if (!item) continue;
      if (item.kind === 'text') {
        text += (text ? '\n\n' : '') + buildFencedBlock(item.name, item.text);
      } else if (item.kind === 'image') {
        images.push(item);
      }
    }
    if (!text && images.length) {
      text = 'Attached image' + (images.length > 1 ? 's' : '') + ': ' +
        images.map((img) => img.name || 'image').join(', ');
    }
    if (!images.length) return { content: text, parts: null, displayText: cap };
    const parts = [];
    if (text) parts.push({ type: 'text', text });
    for (const img of images) parts.push({ type: 'image_url', image_url: { url: img.dataUrl } });
    return { content: text, parts, displayText: cap };
  }

  function modelEntry(slug) {
    const list = (typeof MODELS !== 'undefined' && Array.isArray(MODELS)) ? MODELS : [];
    return list.find((m) => m && m.slug === slug) || null;
  }

  function isVisionModelSlug(slug) {
    const entry = modelEntry(slug);
    if (entry && typeof entry.vision === 'boolean') return entry.vision;
    return slug === 'smart';
  }

  const pureApi = {
    computeResize,
    classifyFile,
    buildFencedBlock,
    buildOutboundContent,
    dataUrlBytes,
    isVisionModelSlug,
    MAX_IMAGE_SIDE,
    IMAGE_QUALITY,
    THUMB_SIDE,
    MAX_FILE_BYTES,
    MAX_UPLOAD_BYTES,
    MAX_IMAGES,
    MAX_TEXT_FILES,
  };
  globalThis.FeatAttachments = pureApi;

  if (typeof document === 'undefined') return;

  const inputContainer = document.querySelector('.input-container');
  const wrapper = inputContainer ? inputContainer.querySelector('.input-wrapper') : null;
  const inputEl = document.getElementById('user-input');
  if (!inputContainer || !wrapper || !inputEl) return;

  const PAPERCLIP_ICON = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>';
  const FILE_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>';

  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.id = 'attachment-file-input';
  fileInput.hidden = true;
  fileInput.multiple = true;
  fileInput.accept = IMAGE_TYPES.join(',') + ',' + Array.from(TEXT_EXTENSIONS).map((ext) => '.' + ext).join(',');
  fileInput.setAttribute('aria-hidden', 'true');

  const attachBtn = document.createElement('button');
  attachBtn.type = 'button';
  attachBtn.id = 'attachment-btn';
  attachBtn.className = 'attachment-btn';
  attachBtn.title = 'Attach images or files';
  attachBtn.setAttribute('aria-label', 'Attach images or files');
  attachBtn.innerHTML = PAPERCLIP_ICON;

  const area = document.createElement('div');
  area.id = 'composer-attachments';
  area.className = 'composer-attachments';
  area.hidden = true;
  const previewEl = document.createElement('div');
  previewEl.id = 'attachment-preview';
  previewEl.className = 'attachment-preview';
  previewEl.hidden = true;
  const noticeEl = document.createElement('div');
  noticeEl.id = 'attachment-notice';
  noticeEl.className = 'attachment-notice';
  noticeEl.setAttribute('role', 'alert');
  noticeEl.hidden = true;
  area.append(previewEl, noticeEl);

  wrapper.insertBefore(area, inputEl);
  inputContainer.insertBefore(attachBtn, wrapper);
  inputContainer.appendChild(fileInput);

  let pending = [];
  let pendingTurn = null;
  let turnResolving = false;
  let noticeDismissed = false;
  let nextLocalId = 1;
  const newLocalId = () => 'att_' + Date.now().toString(36) + '_' + (nextLocalId++);

  function notify(message, type = 'error') {
    try {
      if (typeof showToast === 'function') showToast(message, type);
    } catch (e) { /* toast is optional */ }
  }

  function refreshInputOffset() {
    try {
      if (typeof updateInputOffset === 'function') updateInputOffset();
    } catch (e) { /* layout hint only */ }
  }

  function isLoggedIn() {
    try {
      return typeof authState !== 'undefined' && !!authState && !!authState.user;
    } catch (e) {
      return false;
    }
  }

  function getActiveModelSlug() {
    try {
      return typeof apiConfig !== 'undefined' && apiConfig && apiConfig.model ? apiConfig.model : 'fast';
    } catch (e) {
      return 'fast';
    }
  }

  function findVisionModel() {
    const list = (typeof MODELS !== 'undefined' && Array.isArray(MODELS)) ? MODELS : [];
    return list.find((m) => m && (typeof m.vision === 'boolean' ? m.vision : m.slug === 'smart')) || null;
  }

  function syncArea() {
    area.hidden = previewEl.hidden && noticeEl.hidden;
  }

  function updateNotice() {
    const model = getActiveModelSlug();
    const needsVision = pending.some((p) => p.kind === 'image') && !isVisionModelSlug(model);
    noticeEl.textContent = '';
    if (!needsVision || noticeDismissed) {
      noticeEl.hidden = true;
      syncArea();
      refreshInputOffset();
      return;
    }
    const target = findVisionModel();
    const entry = modelEntry(model);
    const currentLabel = (entry && entry.label) || model;

    const text = document.createElement('span');
    text.className = 'attachment-notice-text';
    if (target && target.slug !== model) {
      const targetLabel = target.label || target.slug;
      text.textContent = currentLabel + " can't see images. Switch to " + targetLabel + ' to send them.';
      const switchBtn = document.createElement('button');
      switchBtn.type = 'button';
      switchBtn.className = 'attachment-notice-switch';
      switchBtn.textContent = 'Switch to ' + targetLabel;
      switchBtn.addEventListener('click', () => switchToModel(target.slug));
      noticeEl.appendChild(text);
      noticeEl.appendChild(switchBtn);
    } else {
      text.textContent = currentLabel + " can't see images, and no vision model is available.";
      noticeEl.appendChild(text);
    }

    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'attachment-notice-dismiss';
    dismiss.setAttribute('aria-label', 'Dismiss');
    dismiss.title = 'Dismiss';
    dismiss.textContent = '×';
    dismiss.addEventListener('click', () => {
      noticeDismissed = true;
      updateNotice();
    });
    noticeEl.appendChild(dismiss);
    noticeEl.hidden = false;
    syncArea();
    refreshInputOffset();
  }

  function switchToModel(slug) {
    try {
      if (typeof apiConfig !== 'undefined' && apiConfig) apiConfig.model = slug;
    } catch (e) { /* ignore */ }
    const ms = document.getElementById('model-select');
    const hs = document.getElementById('header-model-selector');
    if (ms) ms.value = slug;
    if (hs) hs.value = slug;
    try {
      if (typeof saveApiConfig === 'function') saveApiConfig();
    } catch (e) { /* ignore */ }
    noticeDismissed = false;
    updateNotice();
  }

  function renderPreview() {
    previewEl.textContent = '';
    if (!pending.length) {
      previewEl.hidden = true;
      updateNotice();
      return;
    }
    for (const att of pending) {
      const chip = document.createElement('div');
      chip.className = 'attachment-chip attachment-chip-' + att.kind;
      chip.dataset.id = att.id;
      if (att.kind === 'image') {
        const img = document.createElement('img');
        img.className = 'attachment-chip-thumb';
        img.alt = '';
        img.src = att.thumb || att.dataUrl;
        chip.appendChild(img);
      } else {
        const icon = document.createElement('span');
        icon.className = 'attachment-chip-icon';
        icon.innerHTML = FILE_ICON;
        chip.appendChild(icon);
      }
      const name = document.createElement('span');
      name.className = 'attachment-chip-name';
      name.textContent = att.name;
      name.title = att.name;
      chip.appendChild(name);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'attachment-remove';
      remove.dataset.id = att.id;
      remove.setAttribute('aria-label', 'Remove ' + att.name);
      remove.title = 'Remove';
      remove.textContent = '×';
      chip.appendChild(remove);
      previewEl.appendChild(chip);
    }
    previewEl.hidden = false;
    updateNotice();
  }

  function dataUrlToBlob(dataUrl) {
    const raw = String(dataUrl || '');
    const comma = raw.indexOf(',');
    if (comma < 0) return new Blob([]);
    const head = raw.slice(5, comma);
    const mime = head.split(';')[0] || 'application/octet-stream';
    const binary = atob(raw.slice(comma + 1));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }

  function encodeCanvas(canvas, quality) {
    let url = canvas.toDataURL('image/webp', quality);
    if (!url.startsWith('data:image/webp')) url = canvas.toDataURL('image/jpeg', quality);
    return url;
  }

  function drawScaled(source, srcW, srcH, maxSide, quality) {
    const dim = computeResize(srcW, srcH, maxSide);
    const canvas = document.createElement('canvas');
    canvas.width = dim.width;
    canvas.height = dim.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas unavailable');
    try { ctx.imageSmoothingQuality = 'high'; } catch (e) { /* older browsers */ }
    ctx.drawImage(source, 0, 0, dim.width, dim.height);
    return encodeCanvas(canvas, quality);
  }

  function decodeImage(file) {
    if (typeof createImageBitmap === 'function') {
      return createImageBitmap(file).catch(() => decodeWithImg(file));
    }
    return decodeWithImg(file);
  }

  function decodeWithImg(file) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('decode')); };
      img.src = url;
    });
  }

  async function processImage(file) {
    const source = await decodeImage(file);
    const srcW = source.width || source.naturalWidth || 0;
    const srcH = source.height || source.naturalHeight || 0;
    if (!srcW || !srcH) throw new Error('empty');
    try {
      let dataUrl = drawScaled(source, srcW, srcH, MAX_IMAGE_SIDE, IMAGE_QUALITY);
      const fallbackQualities = [0.7, 0.55, 0.4, 0.25];
      let qi = 0;
      while (dataUrlBytes(dataUrl) > MAX_UPLOAD_BYTES && qi < fallbackQualities.length) {
        dataUrl = drawScaled(source, srcW, srcH, MAX_IMAGE_SIDE, fallbackQualities[qi++]);
      }
      if (dataUrlBytes(dataUrl) > MAX_UPLOAD_BYTES) throw new Error('too-large');
      const thumb = drawScaled(source, srcW, srcH, THUMB_SIDE, THUMB_QUALITY);
      const mimeMatch = /^data:([^;,]+)/.exec(dataUrl);
      return {
        mime: mimeMatch ? mimeMatch[1] : 'image/jpeg',
        dataUrl,
        thumb,
        width: srcW,
        height: srcH,
      };
    } finally {
      if (typeof source.close === 'function') {
        try { source.close(); } catch (e) { /* ignore */ }
      }
    }
  }

  function maybeUpload(att) {
    if (!att || att.kind !== 'image' || att.uploadTried || !isLoggedIn()) return;
    att.uploadTried = true;
    att.uploadPromise = (async () => {
      try {
        const blob = dataUrlToBlob(att.dataUrl);
        const res = await fetch('/api/attachments', {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'Content-Type': att.mime || blob.type || 'image/webp',
            'X-Filename': encodeURIComponent(att.name || 'image'),
          },
          body: blob,
        });
        if (!res.ok) return;
        const data = await res.json().catch(() => null);
        const id = data && data.attachment && data.attachment.id;
        if (id) att.remoteId = id;
      } catch (e) {
        // Keep the local thumbnail as the fallback.
      }
    })();
  }

  async function handleFiles(files) {
    const list = Array.from(files || []);
    for (const file of list) {
      if (!file) continue;
      const kind = classifyFile(file.name, file.type);
      if (kind === 'image') {
        if (pending.filter((p) => p.kind === 'image').length >= MAX_IMAGES) {
          notify('You can attach up to ' + MAX_IMAGES + ' images per message.');
          continue;
        }
        try {
          const processed = await processImage(file);
          const att = {
            id: newLocalId(),
            kind: 'image',
            name: file.name || 'image',
            size: file.size,
            mime: processed.mime,
            width: processed.width,
            height: processed.height,
            dataUrl: processed.dataUrl,
            thumb: processed.thumb,
            remoteId: null,
            uploadTried: false,
            uploadPromise: null,
          };
          pending.push(att);
          noticeDismissed = false;
          renderPreview();
          maybeUpload(att);
        } catch (e) {
          notify('Could not process ' + (file.name || 'that image') + '. Try a PNG, JPEG, WebP or GIF.');
        }
      } else if (kind === 'text') {
        if (pending.filter((p) => p.kind === 'text').length >= MAX_TEXT_FILES) {
          notify('You can attach up to ' + MAX_TEXT_FILES + ' files per message.');
          continue;
        }
        if (file.size > MAX_FILE_BYTES) {
          notify((file.name || 'That file') + ' is too large (max 200KB).');
          continue;
        }
        try {
          const text = await file.text();
          pending.push({
            id: newLocalId(),
            kind: 'text',
            name: file.name || 'file.txt',
            mime: file.type || '',
            size: file.size,
            text,
          });
          noticeDismissed = false;
          renderPreview();
        } catch (e) {
          notify('Could not read ' + (file.name || 'that file') + '.');
        }
      } else {
        notify((file.name || 'That file') + ' is not a supported image or text file.');
      }
    }
  }

  // Called from sendMessageHandler before the bubble is rendered. Returns null
  // when there are no pending attachments; { blocked: true } when images are
  // waiting on a non-vision model; otherwise the turn payload.
  async function beforeSend(caption) {
    if (!pending.length) return null;
    if (turnResolving) return { blocked: true };
    const images = pending.filter((p) => p.kind === 'image');
    if (images.length && !isVisionModelSlug(getActiveModelSlug())) {
      noticeDismissed = false;
      updateNotice();
      const switchBtn = noticeEl.querySelector('.attachment-notice-switch');
      if (switchBtn) switchBtn.focus();
      return { blocked: true };
    }
    if (isLoggedIn()) images.forEach((img) => maybeUpload(img));
    turnResolving = true;
    try {
      await Promise.all(pending.map((p) => (p.uploadPromise ? p.uploadPromise.catch(() => {}) : Promise.resolve())));
      const items = pending.map((p) => (p.kind === 'image'
        ? { kind: 'image', name: p.name, dataUrl: p.dataUrl }
        : { kind: 'text', name: p.name, text: p.text }));
      const out = buildOutboundContent(caption, items);
      const meta = pending.map((p) => {
        if (p.kind === 'image') {
          const m = { kind: 'image', name: p.name, mime: p.mime, width: p.width, height: p.height };
          if (p.remoteId) m.id = p.remoteId;
          else m.thumb = p.thumb;
          return m;
        }
        return { kind: 'text', name: p.name, mime: p.mime || 'text/plain', size: p.size };
      });
      pendingTurn = { content: out.content, caption: out.displayText, parts: out.parts, meta };
      pending = [];
      renderPreview();
      return {
        blocked: false,
        content: out.content,
        displayText: out.displayText,
        caption: out.displayText,
        attachments: meta,
        parts: out.parts,
        hasAttachments: true,
      };
    } finally {
      turnResolving = false;
    }
  }

  // Called from doFetch: replaces the outgoing message with content parts when
  // the current turn has images.
  function requestMessage(content) {
    if (pendingTurn && pendingTurn.content === content) return pendingTurn.parts || pendingTurn.content;
    return content;
  }

  // Called from updateActiveConversation when the user message is persisted.
  function decorateSavedMessage(msg, content) {
    if (!msg || !pendingTurn || pendingTurn.content !== content) return;
    msg.caption = pendingTurn.caption;
    msg.attachments = pendingTurn.meta;
    pendingTurn = null;
  }

  function attachmentSrc(meta) {
    if (!meta || meta.kind !== 'image') return '';
    if (meta.id) return '/api/attachments/' + encodeURIComponent(meta.id);
    if (typeof meta.thumb === 'string' && meta.thumb.startsWith('data:image/')) return meta.thumb;
    return '';
  }

  function renderBubbleAttachments(bubbleEl, attachments) {
    if (!bubbleEl || !Array.isArray(attachments) || !attachments.length) return;
    const inner = bubbleEl.querySelector('.user-message-inner');
    if (!inner) return;
    inner.classList.add('has-attachments');
    const old = inner.querySelector('.user-attachments');
    if (old) old.remove();
    const row = document.createElement('div');
    row.className = 'user-attachments';
    for (const meta of attachments) {
      if (!meta) continue;
      if (meta.kind === 'image') {
        const src = attachmentSrc(meta);
        if (!src) continue;
        const img = document.createElement('img');
        img.className = 'user-attachment-thumb';
        img.src = src;
        img.alt = meta.name || 'Attached image';
        img.title = meta.name || 'Attached image';
        img.loading = 'lazy';
        img.decoding = 'async';
        img.addEventListener('error', () => { img.style.display = 'none'; });
        row.appendChild(img);
      } else if (meta.kind === 'text') {
        const chip = document.createElement('span');
        chip.className = 'user-attachment-file';
        const icon = document.createElement('span');
        icon.className = 'user-attachment-file-icon';
        icon.innerHTML = FILE_ICON;
        chip.appendChild(icon);
        const name = document.createElement('span');
        name.className = 'user-attachment-file-name';
        name.textContent = meta.name || 'file';
        chip.appendChild(name);
        row.appendChild(chip);
      }
    }
    inner.insertBefore(row, inner.firstChild);
  }

  function attachToBubble(bubbleEl, turn) {
    if (!bubbleEl || !turn || !Array.isArray(turn.attachments)) return;
    renderBubbleAttachments(bubbleEl, turn.attachments);
  }

  // Called from switchConversation for each restored user message.
  function applyStoredMessage(bubbleEl, msg) {
    if (!bubbleEl || !msg || !Array.isArray(msg.attachments) || !msg.attachments.length) return;
    const textEl = bubbleEl.querySelector('.user-message-text');
    if (textEl) {
      textEl.textContent = typeof msg.caption === 'string'
        ? msg.caption
        : (typeof msg.content === 'string' ? msg.content : '');
    }
    renderBubbleAttachments(bubbleEl, msg.attachments);
  }

  // Called from pullAll() after the server copy replaces local messages: keep
  // local attachment references/thumbnails when the content still matches.
  function mergeSyncedMessages(prevConvo, serverMessages) {
    const local = prevConvo && Array.isArray(prevConvo.messages) ? prevConvo.messages : null;
    if (!local || !Array.isArray(serverMessages) || local.length !== serverMessages.length) return serverMessages;
    for (let i = 0; i < serverMessages.length; i++) {
      const l = local[i];
      const s = serverMessages[i];
      if (l && s && l.role === 'user' && s.role === 'user' &&
          Array.isArray(l.attachments) && l.attachments.length &&
          typeof l.content === 'string' && l.content === s.content) {
        s.attachments = l.attachments;
        if (typeof l.caption === 'string') s.caption = l.caption;
      }
    }
    return serverMessages;
  }

  Object.assign(pureApi, {
    beforeSend,
    requestMessage,
    decorateSavedMessage,
    attachToBubble,
    applyStoredMessage,
    mergeSyncedMessages,
  });

  attachBtn.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    const files = Array.from(fileInput.files || []);
    fileInput.value = '';
    if (files.length) handleFiles(files);
  });

  previewEl.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('.attachment-remove') : null;
    if (!btn) return;
    pending = pending.filter((p) => p.id !== btn.dataset.id);
    noticeDismissed = false;
    renderPreview();
  });

  inputEl.addEventListener('paste', (e) => {
    const cd = e.clipboardData;
    if (!cd) return;
    const files = [];
    const seen = new Set();
    const add = (file) => {
      if (file && !seen.has(file)) {
        seen.add(file);
        files.push(file);
      }
    };
    if (cd.files) Array.from(cd.files).forEach(add);
    if (cd.items) {
      Array.from(cd.items).forEach((item) => {
        if (item && item.kind === 'file' && typeof item.getAsFile === 'function') add(item.getAsFile());
      });
    }
    const images = files.filter((file) => classifyFile(file.name, file.type) === 'image');
    if (!images.length) return;
    e.preventDefault();
    handleFiles(images);
  });

  function carriesFiles(e) {
    const dt = e && e.dataTransfer;
    if (!dt || !dt.types) return false;
    for (let i = 0; i < dt.types.length; i++) {
      if (dt.types[i] === 'Files') return true;
    }
    return false;
  }

  let dragActive = false;
  document.addEventListener('dragenter', (e) => {
    if (!carriesFiles(e)) return;
    dragActive = true;
    inputContainer.classList.add('attachment-drag-over');
  });
  document.addEventListener('dragover', (e) => {
    if (!carriesFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    if (!dragActive) {
      dragActive = true;
      inputContainer.classList.add('attachment-drag-over');
    }
  });
  document.addEventListener('dragleave', (e) => {
    if (!dragActive || e.relatedTarget) return;
    dragActive = false;
    inputContainer.classList.remove('attachment-drag-over');
  });
  document.addEventListener('drop', (e) => {
    if (!carriesFiles(e)) return;
    e.preventDefault();
    dragActive = false;
    inputContainer.classList.remove('attachment-drag-over');
    const files = e.dataTransfer && e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
    if (files.length) handleFiles(files);
  });

  for (const id of ['model-select', 'header-model-selector']) {
    const select = document.getElementById(id);
    if (select) {
      select.addEventListener('change', () => {
        noticeDismissed = false;
        updateNotice();
      });
    }
  }

  syncArea();
})();
