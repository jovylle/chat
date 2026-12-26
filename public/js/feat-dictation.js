    // Voice dictation into the message input (Web Speech API). The mic button
    // is inserted hidden and only revealed when SpeechRecognition exists, so
    // unsupported browsers never show it. Pure helpers live on
    // globalThis.Dictation so they can be unit-tested under Node.
    (function () {
      'use strict';

      const DEFAULT_MAX_CHARS = 2000;
      const MIC_ICON =
        '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
          '<path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/>' +
          '<path d="M19 10v2a7 7 0 0 1-14 0v-2"/>' +
          '<line x1="12" y1="19" x2="12" y2="23"/>' +
          '<line x1="8" y1="23" x2="16" y2="23"/>' +
        '</svg>';

      // Place finals + live interim between the captured prefix and tail (the
      // cursor position when dictation started), capped at maxChars total.
      function composeDictation(prefix, committed, interim, tail, maxChars) {
        prefix = prefix || '';
        committed = committed || '';
        interim = interim || '';
        tail = tail || '';
        const limit = typeof maxChars === 'number' && maxChars >= 0 ? maxChars : DEFAULT_MAX_CHARS;
        const room = Math.max(0, limit - prefix.length - tail.length);
        const inserted = (committed + interim).slice(0, room);
        return { value: prefix + inserted + tail, caret: prefix.length + inserted.length, inserted };
      }

      // SpeechRecognitionErrorEvent.error -> short user-facing toast text.
      function errorMessage(code) {
        switch (code) {
          case 'not-allowed':
          case 'service-not-allowed':
            return 'Microphone access denied. Allow it in your browser settings.';
          case 'no-speech':
            return 'No speech detected. Try again.';
          case 'audio-capture':
            return 'No microphone found.';
          case 'network':
            return 'Speech recognition needs a network connection.';
          case 'language-not-supported':
            return 'Voice dictation is not available for this language.';
          case 'aborted':
            return null;
          default:
            return 'Voice dictation failed. Try again.';
        }
      }

      globalThis.Dictation = { composeDictation, errorMessage };

      if (typeof document === 'undefined') return;

      function init() {
        const container = document.querySelector('.input-container');
        const userInput = document.getElementById('user-input');
        if (!container || !userInput) return;

        const button = document.createElement('button');
        button.type = 'button';
        button.id = 'dictation-btn';
        button.className = 'dictation-btn';
        button.hidden = true;
        button.setAttribute('aria-label', 'Start voice dictation');
        button.setAttribute('aria-pressed', 'false');
        button.title = 'Voice dictation';
        button.innerHTML = MIC_ICON;
        container.insertBefore(button, document.getElementById('send-button'));

        const getCtor = () => window.SpeechRecognition || window.webkitSpeechRecognition;
        if (typeof getCtor() !== 'function') return;
        button.hidden = false;

        const getMaxChars = () => (typeof MAX_CHARS === 'number' ? MAX_CHARS : DEFAULT_MAX_CHARS);
        let session = null;
        let applying = false;

        function setButton(listening) {
          button.classList.toggle('listening', listening);
          button.setAttribute('aria-pressed', listening ? 'true' : 'false');
          button.setAttribute('aria-label', listening ? 'Stop voice dictation' : 'Start voice dictation');
          button.title = listening ? 'Stop dictation' : 'Voice dictation';
        }

        function render(s) {
          const out = composeDictation(s.prefix, s.committed, s.interim, s.tail, getMaxChars());
          const changed = userInput.value !== out.value;
          applying = true;
          userInput.value = out.value;
          s.lastValue = out.value;
          try { userInput.setSelectionRange(out.caret, out.caret); } catch (e) {}
          // Reuse the app's own input pipeline (char counter, auto-resize,
          // --input-offset, draft saving).
          if (changed) userInput.dispatchEvent(new Event('input', { bubbles: true }));
          applying = false;
          return out.caret;
        }

        // Drop the session without touching the textarea (user edited it, or
        // the app replaced its value); late speech events become no-ops.
        function detach(s) {
          if (session === s) {
            session = null;
            setButton(false);
          }
          try { s.rec.abort(); } catch (e) {}
        }

        function endSession(s, keepFinals) {
          if (session !== s) return;
          session = null;
          s.interim = '';
          setButton(false);
          if (keepFinals) {
            userInput.focus();
            const caret = render(s);
            try { userInput.setSelectionRange(caret, caret); } catch (e) {}
          }
        }

        // Commit the finals and stop listening; the browser may still deliver
        // the pending final result from stop().
        function stopDictation() {
          const s = session;
          if (!s || s.stopping) return;
          s.stopping = true;
          try {
            s.rec.stop();
          } catch (err) {
            endSession(s, true);
          }
        }

        // Voice mode stops dictation before it listens; expose abort for it.
        globalThis.Dictation.stop = () => { if (session) { const s = session; endSession(s, false); try { s.rec.abort(); } catch (err) {} } };

        function startDictation() {
          if (session) return;
          if (window.FeatVoiceMode && window.FeatVoiceMode.isActive && window.FeatVoiceMode.isActive()) window.FeatVoiceMode.end();
          const Ctor = getCtor();
          if (typeof Ctor !== 'function') return;
          const rec = new Ctor();
          const value = userInput.value;
          const startPos = Math.min(
            userInput.selectionStart == null ? value.length : userInput.selectionStart,
            userInput.selectionEnd == null ? value.length : userInput.selectionEnd
          );
          const endPos = Math.max(
            userInput.selectionStart == null ? value.length : userInput.selectionStart,
            userInput.selectionEnd == null ? value.length : userInput.selectionEnd
          );
          const s = {
            rec,
            prefix: value.slice(0, startPos),
            tail: value.slice(endPos),
            committed: '',
            interim: '',
            stopping: false,
            lastValue: value
          };
          session = s;
          rec.lang = navigator.language || 'en-US';
          rec.continuous = true;
          rec.interimResults = true;
          rec.maxAlternatives = 1;
          rec.onresult = (e) => {
            if (session !== s) return;
            // External change (send cleared the box, another script replaced
            // the text): never overwrite it with a stale snapshot.
            if (userInput.value !== s.lastValue) {
              detach(s);
              return;
            }
            let finals = '';
            let interim = '';
            const results = (e && e.results) || [];
            for (let i = (e && e.resultIndex) || 0; i < results.length; i++) {
              const result = results[i];
              const text = (result && result[0] && result[0].transcript) || '';
              if (result && result.isFinal) finals += text;
              else interim += text;
            }
            if (finals) s.committed += finals;
            s.interim = interim;
            render(s);
          };
          rec.onerror = (e) => {
            if (session !== s) return;
            const msg = errorMessage(e && e.error);
            if (msg && typeof showToast === 'function') showToast(msg, 'error');
            endSession(s, true);
            try { rec.abort(); } catch (err) {}
          };
          rec.onend = () => endSession(s, true);
          setButton(true);
          userInput.focus();
          try {
            rec.start();
          } catch (err) {
            endSession(s, false);
            if (typeof showToast === 'function') showToast('Voice dictation could not start.', 'error');
          }
        }

        button.addEventListener('click', () => {
          if (session) stopDictation();
          else startDictation();
        });

        // Capture on document so these run before the input's own Escape
        // (clear + blur), Enter (send) and the send/prompt click handlers.
        document.addEventListener('keydown', (e) => {
          if (!session) return;
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            stopDictation();
            return;
          }
          if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.target === userInput) {
            const s = session;
            endSession(s, true);
            try { s.rec.abort(); } catch (err) {}
          }
        }, true);

        document.addEventListener('click', (e) => {
          if (!session) return;
          const target = e.target;
          if (!target || typeof target.closest !== 'function') return;
          if (target.closest('#send-button')) {
            const s = session;
            endSession(s, true);
            try { s.rec.abort(); } catch (err) {}
          } else if (target.closest('.suggested-prompt')) {
            detach(session);
          }
        }, true);

        // Manual edits while dictating: stop and keep what's on screen.
        userInput.addEventListener('input', () => {
          if (applying || !session) return;
          detach(session);
        });
      }

      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
      else init();
    })();
