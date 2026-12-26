(function () {
  'use strict';

  // Pure shortcut table + matching/formatting (no DOM) so the logic is unit-tested.
  const SHORTCUTS = [
    { id: 'newChat', label: 'New chat', mod: true, shift: true, key: 'o', display: 'O' },
    { id: 'search', label: 'Search conversations', mod: true, shift: false, key: 'k', display: 'K' },
    { id: 'toggleSidebar', label: 'Toggle sidebar', mod: true, shift: true, key: 's', display: 'S' },
    { id: 'focusInput', label: 'Focus message input', mod: false, shift: false, key: '/', display: '/', outsideInputOnly: true },
    { id: 'stop', label: 'Stop generating', mod: false, shift: false, key: 'escape', display: 'Esc', whenStreamingOnly: true },
    { id: 'help', label: 'Keyboard shortcuts', mod: false, shift: false, key: '?', display: '?', outsideInputOnly: true,
      alt: { mod: true, shift: false, key: '/', display: '/' } },
  ];

  function isMacPlatform(platform, userAgent) {
    return /Mac|iPhone|iPad|iPod/i.test((platform || '') + ' ' + (userAgent || ''));
  }

  function comboLabel(combo, isMac) {
    if (!combo.mod) return combo.display;
    const parts = [isMac ? 'Cmd' : 'Ctrl'];
    if (combo.shift) parts.push('Shift');
    parts.push(combo.display);
    return parts.join(' + ');
  }

  function formatShortcut(shortcut, isMac) {
    const primary = comboLabel(shortcut, isMac);
    return shortcut.alt ? primary + ' or ' + comboLabel(shortcut.alt, isMac) : primary;
  }

  function comboMatches(combo, e, mod, key, typing, streaming) {
    if (combo.outsideInputOnly && typing) return false;
    if (combo.whenStreamingOnly && !streaming) return false;
    if (!!combo.mod !== !!mod) return false;
    if (combo.key !== key) return false;
    if (combo.mod && !!e.shiftKey !== !!combo.shift) return false;
    return true;
  }

  // Returns the shortcut id for a keydown-like event, or null. Uses only the
  // platform's primary modifier so we never eat browser/OS combos on the other.
  function matchShortcut(e, opts) {
    if (!e || e.isComposing || e.altKey) return null;
    const { isMac = false, typing = false, streaming = false } = opts || {};
    const mod = isMac ? e.metaKey : e.ctrlKey;
    const otherMod = isMac ? e.ctrlKey : e.metaKey;
    if (otherMod) return null;
    const key = String(e.key || '').toLowerCase();
    for (const s of SHORTCUTS) {
      if (comboMatches(s, e, mod, key, typing, streaming)) return s.id;
      if (s.alt && comboMatches(s.alt, e, mod, key, typing, streaming)) return s.id;
    }
    return null;
  }

  globalThis.FeatShortcuts = { SHORTCUTS, isMacPlatform, formatShortcut, matchShortcut };

  if (typeof document === 'undefined') return;

  const IS_MAC = isMacPlatform(navigator.platform, navigator.userAgent);
  let modal = null;
  let closeBtn = null;
  let lastFocus = null;

  function isTypingTarget(target) {
    if (!target || !target.tagName) return false;
    const tag = target.tagName.toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || target.isContentEditable === true;
  }

  function isStreaming() {
    return document.body.classList.contains('chat-loading');
  }

  function buildModal() {
    modal = document.createElement('div');
    modal.className = 'settings-modal shortcuts-modal';
    modal.id = 'shortcuts-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'shortcuts-title');
    modal.innerHTML =
      '<div class="settings-content shortcuts-content">' +
        '<div class="settings-header">' +
          '<h2 id="shortcuts-title">Keyboard shortcuts</h2>' +
          '<button type="button" class="settings-close" aria-label="Close keyboard shortcuts">×</button>' +
        '</div>' +
        '<ul class="shortcuts-list"></ul>' +
      '</div>';
    closeBtn = modal.querySelector('.settings-close');
    const list = modal.querySelector('.shortcuts-list');
    SHORTCUTS.forEach((s) => {
      const li = document.createElement('li');
      li.className = 'shortcuts-row';
      const label = document.createElement('span');
      label.className = 'shortcuts-label';
      label.textContent = s.label;
      const keys = document.createElement('kbd');
      keys.className = 'shortcuts-keys';
      keys.textContent = formatShortcut(s, IS_MAC);
      li.appendChild(label);
      li.appendChild(keys);
      list.appendChild(li);
    });
    closeBtn.addEventListener('click', closeHelp);
    modal.addEventListener('click', (e) => { if (e.target === modal) closeHelp(); });
    modal.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab') return;
      const focusables = modal.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
      if (focusables.length < 2) { e.preventDefault(); closeBtn.focus(); return; }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });
    document.body.appendChild(modal);
  }

  function openHelp() {
    if (!modal) return;
    if (modal.classList.contains('active')) return;
    lastFocus = document.activeElement;
    modal.classList.add('active');
    document.body.style.overflow = 'hidden';
    closeBtn.focus();
  }

  function closeHelp() {
    if (!modal || !modal.classList.contains('active')) return;
    modal.classList.remove('active');
    document.body.style.overflow = '';
    if (lastFocus && typeof lastFocus.focus === 'function') lastFocus.focus();
  }

  window.openShortcutsHelp = openHelp;
  window.closeShortcutsHelp = closeHelp;

  function runShortcut(id) {
    switch (id) {
      case 'newChat':
        clearChat();
        break;
      case 'search':
        if (typeof window.openConversationSearch === 'function') {
          window.openConversationSearch();
        } else {
          if (sidebar.classList.contains('collapsed')) toggleSidebar();
          if (conversationSearch) {
            conversationSearch.focus();
            if (typeof conversationSearch.select === 'function') conversationSearch.select();
          }
        }
        break;
      case 'toggleSidebar':
        toggleSidebar();
        break;
      case 'focusInput':
        userInput.focus();
        userInput.setSelectionRange(userInput.value.length, userInput.value.length);
        break;
      case 'stop':
        stopRequest();
        break;
      case 'help':
        openHelp();
        break;
    }
  }

  function init() {
    buildModal();
    const openBtn = document.getElementById('open-shortcuts-btn');
    if (openBtn) {
      openBtn.title = formatShortcut(SHORTCUTS.find((s) => s.id === 'help'), IS_MAC);
      openBtn.addEventListener('click', () => {
        if (typeof closeSettings === 'function') closeSettings();
        openHelp();
      });
    }

    // Capture phase: runs before the input's own Escape/Send handlers and the
    // legacy document listeners, so a matched shortcut can claim the event.
    document.addEventListener('keydown', (e) => {
      if (modal && modal.classList.contains('active')) {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closeHelp();
        }
        return;
      }
      if (document.querySelector('.settings-modal.active')) return;
      const id = matchShortcut(e, {
        isMac: IS_MAC,
        typing: isTypingTarget(e.target),
        streaming: isStreaming(),
      });
      if (!id) return;
      e.preventDefault();
      e.stopPropagation();
      runShortcut(id);
    }, true);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
