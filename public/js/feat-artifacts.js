// Artifacts / Canvas side panel (item 3.1). Assistant fenced code blocks in
// html, svg or markdown get an "Open" button in the code-block header that opens
// a side panel (full-screen sheet on mobile) with Preview | Code, Copy,
// Download, Close and a version dropdown for regenerated replies.
//
// All artifact content is hostile: HTML/SVG (and marked-rendered markdown,
// which can pass raw HTML through) run in an iframe with sandbox="allow-scripts"
// ONLY and a restrictive CSP meta as the first element of srcdoc. See
// docs/design/artifacts.md for the security model.
//
// Pure helpers are exported on globalThis.FeatArtifacts for Node unit tests.
(function () {
  'use strict';

  const ARTIFACT_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'";
  const KIND_BY_LANG = { html: 'html', svg: 'svg', markdown: 'markdown', md: 'markdown' };
  const EXT_BY_KIND = { html: 'html', svg: 'svg', markdown: 'md' };
  const MIME_BY_KIND = {
    html: 'text/html;charset=utf-8',
    svg: 'image/svg+xml;charset=utf-8',
    markdown: 'text/markdown;charset=utf-8'
  };
  const COPY_RESET_MS = 1500;

  function normalizeLang(raw) {
    return String(raw == null ? '' : raw).trim().toLowerCase()
      .replace(/^language-/, '').split(/\s+/)[0] || '';
  }

  // 'html' | 'svg' | 'markdown' or null. jsx/react/tsx are deliberately excluded.
  function artifactKind(raw) {
    return KIND_BY_LANG[normalizeLang(raw)] || null;
  }

  function isArtifactLang(raw) {
    return artifactKind(raw) !== null;
  }

  function escapeAttr(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function escapeText(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function cspMeta() {
    return '<meta http-equiv="Content-Security-Policy" content="' + escapeAttr(ARTIFACT_CSP) + '">';
  }

  function markdownCss(theme) {
    const dark = theme !== 'light';
    const c = dark
      ? { bg: '#131828', fg: '#e5e7eb', head: '#f8fafc', link: '#93c5fd', codeBg: 'rgba(148,163,184,0.18)',
          preBg: '#0f172a', preFg: '#e2e8f0', preBorder: '#2a3650', quote: '#94a3b8', border: '#334155', muted: '#94a3b8' }
      : { bg: '#ffffff', fg: '#111827', head: '#111827', link: '#2563eb', codeBg: '#eef1f6',
          preBg: '#0f172a', preFg: '#e2e8f0', preBorder: '#1f2937', quote: '#6b7280', border: '#cbd5e1', muted: '#6b7280' };
    return [
      '*{box-sizing:border-box}',
      'html{color-scheme:' + (dark ? 'dark' : 'light') + '}',
      'html,body{margin:0}',
      'body{padding:18px 20px;background:' + c.bg + ';color:' + c.fg + ';font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;font-size:16px;line-height:1.6;word-wrap:break-word}',
      'h1,h2,h3,h4,h5,h6{color:' + c.head + ';line-height:1.3;margin:1em 0 .5em}',
      'h1{font-size:1.5em}h2{font-size:1.3em}h3{font-size:1.15em}',
      'p{margin:.75em 0}',
      'a{color:' + c.link + '}',
      'ul,ol{padding-left:1.5em;margin:.75em 0}',
      'li{margin:.25em 0}',
      'code{background:' + c.codeBg + ';padding:2px 5px;border-radius:4px;font-family:Consolas,Monaco,"Courier New",monospace;font-size:.9em}',
      'pre{background:' + c.preBg + ';color:' + c.preFg + ';padding:12px;border-radius:8px;overflow-x:auto;border:1px solid ' + c.preBorder + '}',
      'pre code{background:none;padding:0;color:inherit}',
      'blockquote{border-left:4px solid ' + c.quote + ';margin:.75em 0;padding-left:14px;color:' + c.muted + '}',
      'table{border-collapse:collapse;width:100%;margin:.75em 0}',
      'th,td{border:1px solid ' + c.border + ';padding:6px 10px;text-align:left}',
      'img{max-width:100%;height:auto}',
      'hr{border:0;border-top:1px solid ' + c.border + ';margin:1em 0}'
    ].join('');
  }

  // Wrap artifact bytes in a full document whose head starts with the CSP meta,
  // so no artifact markup is parsed or executed before the policy applies.
  // kind is whitelisted (html | svg | markdown); theme only picks the markdown
  // stylesheet. Artifact bytes are intentionally raw for html/svg (that is what
  // renders); markdown receives the marked-rendered HTML string.
  function buildSrcdoc(kind, content, theme) {
    const safeKind = kind === 'markdown' ? 'markdown' : (kind === 'svg' ? 'svg' : 'html');
    const head = '<meta charset="utf-8">' + cspMeta() +
      '<meta name="viewport" content="width=device-width, initial-scale=1">' +
      (safeKind === 'markdown' ? '<style>' + markdownCss(theme) + '</style>' : '');
    return '<!DOCTYPE html><html data-artifact-kind="' + safeKind + '"><head>' + head +
      '</head><body>' + String(content == null ? '' : content) + '</body></html>';
  }

  function matchFenceOpen(line) {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!m) return null;
    const info = m[2].trim();
    if (m[1][0] === '`' && info.indexOf('`') !== -1) return null;
    return { ch: m[1][0], len: m[1].length, lang: info.split(/\s+/)[0] || '' };
  }

  function isFenceClose(line, fence) {
    const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
    return !!m && m[1][0] === fence.ch && m[1].length >= fence.len;
  }

  // Fenced blocks in a markdown string, limited to artifact languages, in
  // document order. slot = "<kind>:<ordinal among that kind>" is the artifact's
  // stable identity across regenerated versions of the same message.
  // shortcut: top-level fences only (no blockquotes/lists), upgrade if versions
  // of a nested artifact ever matter.
  function extractArtifacts(markdown) {
    const lines = String(markdown == null ? '' : markdown).replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    const counts = { html: 0, svg: 0, markdown: 0 };
    let i = 0;
    while (i < lines.length) {
      const open = matchFenceOpen(lines[i]);
      if (!open) { i++; continue; }
      const body = [];
      i++;
      while (i < lines.length && !isFenceClose(lines[i], open)) {
        body.push(lines[i]);
        i++;
      }
      i++;
      const kind = artifactKind(open.lang);
      if (!kind) continue;
      out.push({
        kind: kind,
        lang: normalizeLang(open.lang),
        slot: kind + ':' + (counts[kind]++),
        code: body.join('\n')
      });
    }
    return out;
  }

  // Resolve the artifact at `slot` across the stored message's response
  // versions. The active version uses the exact DOM code (domCode); other
  // versions come from extractArtifacts(markdown).
  function resolveVersions(msg, slot, domCode) {
    const kind = String(slot || '').split(':')[0];
    const V = globalThis.FeatVersions;
    let list = [];
    if (msg) {
      if (V && typeof V.getVersions === 'function') list = V.getVersions(msg);
      else if (typeof msg.content === 'string') list = [msg.content];
    }
    if (!list.length) {
      return { active: 0, items: [{ index: 0, kind: kind, code: domCode == null ? '' : domCode, available: true }] };
    }
    let active = V && typeof V.activeVersion === 'function' ? V.activeVersion(msg) : 0;
    if (!Number.isInteger(active) || active < 0 || active >= list.length) active = 0;
    const items = list.map(function (text, index) {
      if (index === active && typeof domCode === 'string') {
        return { index: index, kind: kind, code: domCode, available: true };
      }
      const found = extractArtifacts(text).find(function (a) { return a.slot === slot; });
      if (found) return { index: index, kind: kind, code: found.code, available: true };
      return { index: index, kind: kind, code: '', available: false };
    });
    return { active: active, items: items };
  }

  globalThis.FeatArtifacts = {
    ARTIFACT_CSP: ARTIFACT_CSP,
    EXT_BY_KIND: EXT_BY_KIND,
    MIME_BY_KIND: MIME_BY_KIND,
    COPY_RESET_MS: COPY_RESET_MS,
    normalizeLang: normalizeLang,
    artifactKind: artifactKind,
    isArtifactLang: isArtifactLang,
    escapeAttr: escapeAttr,
    cspMeta: cspMeta,
    buildSrcdoc: buildSrcdoc,
    extractArtifacts: extractArtifacts,
    resolveVersions: resolveVersions
  };

  if (typeof document === 'undefined') return;

  // --- Browser-only panel ------------------------------------------------

  const convoState = new Map(); // conversation id -> { open, msgIndex, slot, kind, tab, version }
  let current = null;
  let panel = null;
  let iframe = null;
  let noticeEl = null;
  let codeEl = null;
  let tabs = [];
  let versionSelect = null;
  let copyBtn = null;
  let downloadBtn = null;
  let closeBtn = null;
  let copyResetTimer = null;
  let previewSeq = 0;

  function getChatBox() {
    return document.getElementById('chat-box');
  }

  function getConvoId() {
    try {
      return (typeof activeConversationId !== 'undefined' && activeConversationId) ? activeConversationId : '__default__';
    } catch (e) {
      return '__default__';
    }
  }

  function currentTheme() {
    return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
  }

  function preLang(pre) {
    const code = pre.querySelector('code');
    const cls = (code && code.className) || pre.className || '';
    const match = /(?:^|\s)lang(?:uage)?-([^\s]+)/i.exec(cls);
    return match ? match[1] : '';
  }

  function domArtifacts(aiMsgEl) {
    const out = [];
    const counts = { html: 0, svg: 0, markdown: 0 };
    aiMsgEl.querySelectorAll('.ai-message-content .code-block > pre').forEach(function (pre) {
      const kind = artifactKind(preLang(pre));
      if (!kind) return;
      out.push({ pre: pre, kind: kind, slot: kind + ':' + (counts[kind]++) });
    });
    return out;
  }

  function infoFor(aiMsgEl, artifact) {
    const chatBox = getChatBox();
    const msgs = chatBox ? Array.from(chatBox.querySelectorAll('.ai-message')) : [];
    const msgIndex = msgs.indexOf(aiMsgEl);
    const pre = artifact.pre;
    const code = (pre.querySelector('code') || pre).textContent || '';
    const resolved = resolveVersions(aiMsgEl._msg || null, artifact.slot, code);
    const block = pre.closest('.code-block');
    return {
      msgIndex: msgIndex,
      slot: artifact.slot,
      kind: artifact.kind,
      active: resolved.active,
      items: resolved.items,
      trigger: block ? block.querySelector('.code-block-artifact-open') : null
    };
  }

  function persist() {
    if (!current) return;
    convoState.set(current.convoId, {
      open: true,
      msgIndex: current.msgIndex,
      slot: current.slot,
      kind: current.kind,
      tab: current.tab,
      version: current.version
    });
  }

  function currentItem() {
    if (!current) return null;
    return current.items.find(function (it) { return it.index === current.version; }) ||
      current.items.find(function (it) { return it.index === current.active; }) ||
      current.items[0] || null;
  }

  function deactivatePanel() {
    current = null;
    previewSeq++;
    if (panel) {
      panel.hidden = true;
      document.body.classList.remove('artifact-open');
      if (iframe) iframe.removeAttribute('srcdoc');
    }
  }

  function closePanel(focusTrigger) {
    const prev = current;
    if (prev) {
      const st = convoState.get(prev.convoId);
      if (st) st.open = false;
    }
    deactivatePanel();
    if (focusTrigger && prev && prev.trigger && prev.trigger.isConnected) prev.trigger.focus();
  }

  function show(info, aiMsgEl, tab, version, focus) {
    let v = Number.isInteger(version) ? version : info.active;
    if (!info.items.some(function (it) { return it.index === v; })) v = info.active;
    current = {
      convoId: getConvoId(),
      aiMsgEl: aiMsgEl,
      msgIndex: info.msgIndex,
      slot: info.slot,
      kind: info.kind,
      active: info.active,
      items: info.items,
      tab: tab === 'code' ? 'code' : 'preview',
      version: v,
      trigger: info.trigger || null
    };
    persist();
    panel.hidden = false;
    document.body.classList.add('artifact-open');
    renderCurrent();
    if (focus) {
      const activeTab = tabs.find(function (t) { return t.dataset.tab === current.tab; });
      if (activeTab) activeTab.focus();
    }
  }

  function openFromBlock(block, pre) {
    const aiMsgEl = block.closest('.ai-message');
    if (!aiMsgEl) return;
    const artifact = domArtifacts(aiMsgEl).find(function (a) { return a.pre === pre; });
    if (!artifact) return;
    const info = infoFor(aiMsgEl, artifact);
    if (!info || info.msgIndex < 0) return;
    convoState.set(getConvoId(), {
      open: true, msgIndex: info.msgIndex, slot: info.slot, kind: info.kind,
      tab: 'preview', version: info.active
    });
    show(info, aiMsgEl, 'preview', info.active, true);
  }

  async function renderPreview(item) {
    const seq = ++previewSeq;
    if (item.kind === 'markdown') {
      let html = '';
      try {
        if (typeof globalThis.marked === 'undefined' && typeof globalThis.loadMarked === 'function') {
          await globalThis.loadMarked();
        }
        if (globalThis.marked && typeof globalThis.marked.parse === 'function') {
          html = await globalThis.marked.parse(item.code);
          if (typeof html !== 'string') html = String(html == null ? '' : html);
        } else {
          html = '<pre>' + escapeText(item.code) + '</pre>';
        }
      } catch (err) {
        html = '<pre>' + escapeText(item.code) + '</pre>';
      }
      if (seq !== previewSeq || !current) return;
      iframe.srcdoc = buildSrcdoc('markdown', html, currentTheme());
    } else {
      iframe.srcdoc = buildSrcdoc(item.kind, item.code, currentTheme());
    }
  }

  function renderVersions() {
    if (!versionSelect) return;
    if (!current || current.items.length < 2) {
      versionSelect.hidden = true;
      versionSelect.replaceChildren();
      return;
    }
    versionSelect.hidden = false;
    versionSelect.replaceChildren.apply(versionSelect, current.items.map(function (it) {
      const opt = document.createElement('option');
      opt.value = String(it.index);
      opt.textContent = 'Version ' + (it.index + 1);
      return opt;
    }));
    versionSelect.value = String(current.version);
  }

  function renderCurrent() {
    if (!current) return;
    tabs.forEach(function (tab) {
      const on = tab.dataset.tab === current.tab;
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
      tab.tabIndex = on ? 0 : -1;
    });
    panel.querySelector('.artifact-view-preview').hidden = current.tab !== 'preview';
    panel.querySelector('.artifact-view-code').hidden = current.tab !== 'code';
    renderVersions();

    const item = currentItem();
    const available = !!(item && item.available);
    copyBtn.disabled = !available;
    downloadBtn.disabled = !available;

    if (available) {
      const prismLang = item.kind === 'markdown' ? '' : 'markup';
      codeEl.className = prismLang ? 'language-' + prismLang : '';
      codeEl.textContent = item.code;
      // Prism.highlight (not highlightElement) so Prism does not add a
      // language-* class to the <pre>, which would pull in prism.css block styles.
      if (prismLang && globalThis.Prism && globalThis.Prism.languages && globalThis.Prism.languages[prismLang] &&
          typeof globalThis.Prism.highlight === 'function') {
        try {
          codeEl.innerHTML = globalThis.Prism.highlight(item.code, globalThis.Prism.languages[prismLang], prismLang);
        } catch (e) {
          codeEl.textContent = item.code;
        }
      }
      noticeEl.hidden = true;
      iframe.hidden = false;
      if (current.tab === 'preview') renderPreview(item);
    } else {
      const msg = item ? ('This artifact is not included in version ' + (item.index + 1) + '.') : 'This artifact is not available.';
      codeEl.className = '';
      codeEl.textContent = msg;
      noticeEl.hidden = false;
      noticeEl.textContent = item && current.items.length > 1 ? msg + ' Choose another version.' : msg;
      iframe.hidden = true;
      iframe.removeAttribute('srcdoc');
    }
  }

  function setTab(tab) {
    if (!current || (tab !== 'preview' && tab !== 'code')) return;
    current.tab = tab;
    persist();
    renderCurrent();
  }

  function legacyCopy(text) {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    area.remove();
    return ok;
  }

  function writeClipboard(text, done, fail) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () {
        if (legacyCopy(text)) done(); else fail();
      });
    } else if (legacyCopy(text)) {
      done();
    } else {
      fail();
    }
  }

  function copyCurrent() {
    const item = currentItem();
    if (!item || !item.available) return;
    const done = function () {
      if (copyResetTimer) clearTimeout(copyResetTimer);
      copyBtn.textContent = 'Copied';
      copyBtn.classList.add('copied');
      copyResetTimer = setTimeout(function () {
        copyResetTimer = null;
        if (copyBtn) {
          copyBtn.textContent = 'Copy';
          copyBtn.classList.remove('copied');
        }
      }, COPY_RESET_MS);
    };
    const fail = function () {
      if (typeof showToast === 'function') showToast('Unable to copy artifact', 'error');
    };
    writeClipboard(item.code, done, fail);
  }

  function downloadCurrent() {
    const item = currentItem();
    if (!item || !item.available) return;
    const blob = new Blob([item.code], { type: MIME_BY_KIND[item.kind] || 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'artifact.' + (EXT_BY_KIND[item.kind] || 'txt');
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function onKeydown(e) {
    if (e.key !== 'Escape' || !current || !panel || panel.hidden) return;
    if (document.querySelector('.settings-modal.active')) return;
    e.preventDefault();
    closePanel(true);
  }

  function buildPanel() {
    if (document.getElementById('artifact-panel')) return;
    panel = document.createElement('aside');
    panel.id = 'artifact-panel';
    panel.className = 'artifact-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Artifact preview');
    panel.hidden = true;
    panel.innerHTML =
      '<div class="artifact-panel-header">' +
        '<div class="artifact-tabs" role="tablist" aria-label="Artifact view">' +
          '<button type="button" class="artifact-tab" id="artifact-tab-preview" role="tab" aria-selected="true" aria-controls="artifact-view-preview" data-tab="preview">Preview</button>' +
          '<button type="button" class="artifact-tab" id="artifact-tab-code" role="tab" aria-selected="false" aria-controls="artifact-view-code" data-tab="code" tabindex="-1">Code</button>' +
        '</div>' +
        '<div class="artifact-actions">' +
          '<select class="artifact-version" aria-label="Artifact version" hidden></select>' +
          '<button type="button" class="artifact-btn artifact-copy">Copy</button>' +
          '<button type="button" class="artifact-btn artifact-download">Download</button>' +
          '<button type="button" class="artifact-btn artifact-close" aria-label="Close artifact panel">Close</button>' +
        '</div>' +
      '</div>' +
      '<div class="artifact-body">' +
        '<div class="artifact-view artifact-view-preview" id="artifact-view-preview" role="tabpanel" aria-labelledby="artifact-tab-preview">' +
          '<iframe class="artifact-frame" sandbox="allow-scripts" referrerpolicy="no-referrer" title="Artifact preview"></iframe>' +
          '<div class="artifact-notice" hidden></div>' +
        '</div>' +
        '<div class="artifact-view artifact-view-code" id="artifact-view-code" role="tabpanel" aria-labelledby="artifact-tab-code" hidden>' +
          '<pre class="artifact-code"><code></code></pre>' +
        '</div>' +
      '</div>';
    document.body.appendChild(panel);
    iframe = panel.querySelector('.artifact-frame');
    noticeEl = panel.querySelector('.artifact-notice');
    codeEl = panel.querySelector('.artifact-code code');
    versionSelect = panel.querySelector('.artifact-version');
    copyBtn = panel.querySelector('.artifact-copy');
    downloadBtn = panel.querySelector('.artifact-download');
    closeBtn = panel.querySelector('.artifact-close');
    tabs = Array.from(panel.querySelectorAll('.artifact-tab'));

    tabs.forEach(function (tab) {
      tab.addEventListener('click', function () { setTab(tab.dataset.tab); });
      tab.addEventListener('keydown', function (e) {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return;
        e.preventDefault();
        const i = tabs.indexOf(tab);
        let next = i;
        if (e.key === 'ArrowRight') next = (i + 1) % tabs.length;
        if (e.key === 'ArrowLeft') next = (i - 1 + tabs.length) % tabs.length;
        if (e.key === 'Home') next = 0;
        if (e.key === 'End') next = tabs.length - 1;
        tabs[next].focus();
        setTab(tabs[next].dataset.tab);
      });
    });

    closeBtn.addEventListener('click', function () { closePanel(true); });
    copyBtn.addEventListener('click', copyCurrent);
    downloadBtn.addEventListener('click', downloadCurrent);
    versionSelect.addEventListener('change', function () {
      if (!current) return;
      const v = parseInt(versionSelect.value, 10);
      if (!Number.isInteger(v)) return;
      current.version = v;
      persist();
      renderCurrent();
    });
    document.addEventListener('keydown', onKeydown);
  }

  // Called by feat-code-blocks.js after it wraps a <pre> in a .code-block.
  function attachBlock(block, pre, rawLang) {
    if (!block || !pre) return;
    if (block.querySelector('.code-block-artifact-open')) return;
    const kind = artifactKind(rawLang);
    if (!kind) return;
    const actions = block.querySelector('.code-block-header .code-block-actions');
    if (!actions) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'code-block-btn code-block-artifact-open';
    btn.textContent = 'Open';
    btn.setAttribute('aria-label', 'Open ' + kind + ' preview');
    btn.addEventListener('click', function () { openFromBlock(block, pre); });
    actions.insertBefore(btn, actions.firstChild);
    block.dataset.artifactKind = kind;
  }

  function scanExisting() {
    const chatBox = getChatBox();
    if (!chatBox) return;
    chatBox.querySelectorAll('.ai-message-content .code-block > pre').forEach(function (pre) {
      attachBlock(pre.closest('.code-block'), pre, preLang(pre));
    });
  }

  function restoreForCurrent() {
    const convoId = getConvoId();
    const st = convoState.get(convoId);
    if (!st || !st.open) { deactivatePanel(); return; }
    const chatBox = getChatBox();
    if (!chatBox) { deactivatePanel(); return; }
    const aiMsgEl = chatBox.querySelectorAll('.ai-message')[st.msgIndex];
    if (!aiMsgEl) { deactivatePanel(); return; }
    const artifact = domArtifacts(aiMsgEl).find(function (a) { return a.slot === st.slot; });
    if (!artifact) { deactivatePanel(); return; }
    const info = infoFor(aiMsgEl, artifact);
    if (!info || info.msgIndex < 0) { deactivatePanel(); return; }
    show(info, aiMsgEl, st.tab, st.version, false);
  }

  function installSwitchHook() {
    const orig = globalThis.switchConversation;
    if (typeof orig !== 'function' || orig.__artifactHook) return;
    const wrapped = function () {
      const result = orig.apply(this, arguments);
      if (result && typeof result.then === 'function') {
        return result.then(function () { restoreForCurrent(); });
      }
      restoreForCurrent();
      return result;
    };
    wrapped.__artifactHook = true;
    globalThis.switchConversation = wrapped;
  }

  function init() {
    buildPanel();
    installSwitchHook();
    scanExisting();
    const root = document.documentElement;
    if (root && typeof MutationObserver !== 'undefined') {
      new MutationObserver(function () {
        if (!current || current.tab !== 'preview') return;
        const item = currentItem();
        if (item && item.available && item.kind === 'markdown') renderPreview(item);
      }).observe(root, { attributes: true, attributeFilter: ['data-theme'] });
    }
  }

  Object.assign(globalThis.FeatArtifacts, { attach: attachBlock });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
