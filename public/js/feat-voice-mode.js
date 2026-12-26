    // Voice mode (item 3.4): hands-free turn-based conversation. A composer
    // button opens a full-screen overlay with an orb; SpeechRecognition ->
    // existing sendMessageHandler() -> speechSynthesis reply -> listen again.
    // Pure helpers live on globalThis.FeatVoiceMode for Node unit tests.
    (function () {
      'use strict';

      const SILENCE_TIMEOUT_MS = 1200;
      const LISTEN_TIMEOUT_MS = 8000;
      const SPEECH_CHUNK_MAX = 200;
      const RATE_MIN = 0.8;
      const RATE_MAX = 1.4;
      const VOICE_KEY = 'quickgpt_voice_mode_voice';
      const RATE_KEY = 'quickgpt_voice_mode_rate';
      const STATES = ['closed', 'listening', 'thinking', 'speaking', 'muted'];

      // ---- Pure helpers (unit-tested under Node) ---------------------------

      // Markdown/HTML reply -> plain text for TTS. Code blocks become the
      // words "code block"; links keep their label; math is dropped.
      function markdownToSpeakable(md) {
        if (typeof md !== 'string' || !md.trim()) return '';
        let s = md.replace(/\r\n?/g, '\n');

        // Math (display + inline LaTeX) is skipped.
        s = s.replace(/\$\$[\s\S]*?\$\$/g, ' ');
        s = s.replace(/\\\[[\s\S]*?\\\]/g, ' ');
        s = s.replace(/\\\([\s\S]*?\\\)/g, ' ');
        s = s.replace(/\$(?!\s)([^$\n]*?\S)\$/g, ' ');

        // Fenced code blocks.
        s = s.replace(/```[\s\S]*?```/g, ' code block ');
        s = s.replace(/~~~[\s\S]*?~~~/g, ' code block ');

        // Images keep alt text, links keep their label, HTML tags vanish.
        s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
        s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
        s = s.replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1');
        s = s.replace(/<https?:\/\/[^>]+>/g, ' ');
        s = s.replace(/<\/?[a-zA-Z][^>]*>/g, ' ');
        s = s.replace(/`([^`\n]+)`/g, '$1');

        const lines = [];
        for (let line of s.split('\n')) {
          line = line.replace(/^\s{0,3}#{1,6}\s+/, '');
          line = line.replace(/^(?:\s{0,3}>\s?)+/, '');
          line = line.replace(/^\s*[-*+]\s+\[[ xX]\]\s+/, '');
          line = line.replace(/^\s*[-*+]\s+/, '');
          line = line.replace(/^\s*\d+[.)]\s+/, '');
          if (/^\s*([-*_]\s*){3,}$/.test(line)) continue;
          if (/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line)) continue;
          line = line.replace(/\|/g, ' ');
          line = line.replace(/(\*\*|__|~~)(.+?)\1/g, '$2');
          line = line.replace(/\*(?=\S)(.+?)(?<=\S)\*/g, '$1');
          line = line.replace(/(^|[^\w])_(?=\S)(.+?)(?<=\S)_(?=[^\w]|$)/g, '$1$2');
          line = line.replace(/[ \t]+/g, ' ').trim();
          if (line) lines.push(line);
        }
        return lines.join('\n').replace(/\n{2,}/g, '\n').trim();
      }

      function splitSentences(text) {
        const out = [];
        const re = /[^.!?…]+(?:[.!?…]+["')\]]*|$)/g;
        let m;
        while ((m = re.exec(text)) !== null) {
          const piece = m[0].trim();
          if (piece) out.push(piece);
        }
        if (!out.length && text.trim()) out.push(text.trim());
        return out;
      }

      // Split talkable text into utterances <= maxLen chars, preferring sentence
      // boundaries (Chrome cuts off a single long utterance after ~15 s).
      function chunkForSpeech(text, maxLen) {
        const max = Math.max(20, Math.floor(Number(maxLen) || SPEECH_CHUNK_MAX));
        const clean = String(text || '').replace(/\s+/g, ' ').trim();
        if (!clean) return [];
        const chunks = [];
        let current = '';
        const push = (piece) => {
          const p = piece.trim();
          if (!p) return;
          if (!current) { current = p; return; }
          if (current.length + 1 + p.length <= max) { current += ' ' + p; return; }
          chunks.push(current);
          current = p;
        };
        for (const sentence of splitSentences(clean)) {
          const s = sentence.trim();
          if (!s) continue;
          if (s.length <= max) { push(s); continue; }
          if (current) { chunks.push(current); current = ''; }
          let rest = s;
          while (rest.length > max) {
            let cut = rest.lastIndexOf(' ', max);
            if (cut < Math.floor(max * 0.3)) cut = max;
            const piece = rest.slice(0, cut).trim();
            if (piece) chunks.push(piece);
            rest = rest.slice(cut).trim();
          }
          if (rest) current = rest;
        }
        if (current) chunks.push(current);
        return chunks;
      }

      // Pure state machine: closed | listening | thinking | speaking | muted.
      function transition(state, event, muted) {
        const isMuted = !!muted;
        switch (event) {
          case 'open':
            return state === 'closed' ? 'listening' : state;
          case 'close':
            return 'closed';
          case 'final':
            return state === 'listening' ? 'thinking' : state;
          case 'reply':
            return state === 'thinking' ? 'speaking' : state;
          case 'speak-end':
          case 'barge-in':
            return state === 'speaking' ? (isMuted ? 'muted' : 'listening') : state;
          case 'mute':
            return state === 'listening' ? 'muted' : state;
          case 'unmute':
            return state === 'muted' ? 'listening' : state;
          case 'timeout':
            return state === 'listening' ? 'closed' : state;
          default:
            return state;
        }
      }

      function pickPreferredVoice(voices, language) {
        if (!Array.isArray(voices) || !voices.length) return null;
        const want = String(language || '').toLowerCase().replace('_', '-');
        const primary = want.split('-')[0];
        const langOf = (v) => String((v && v.lang) || '').toLowerCase().replace('_', '-');
        return voices.find((v) => langOf(v) === want)
          || (primary ? voices.find((v) => langOf(v).split('-')[0] === primary) : null)
          || voices.find((v) => v && v.default)
          || voices[0];
      }

      function recognitionErrorMessage(code) {
        switch (code) {
          case 'not-allowed':
          case 'service-not-allowed':
            return 'Microphone access denied. Allow it in your browser settings.';
          case 'audio-capture':
            return 'No microphone found.';
          case 'network':
            return 'Speech recognition needs a network connection.';
          case 'language-not-supported':
            return 'Speech recognition is not available for this language.';
          case 'no-speech':
          case 'aborted':
            return null;
          default:
            return 'Voice mode hit a recognition error. Try again.';
        }
      }

      globalThis.FeatVoiceMode = {
        STATES,
        SILENCE_TIMEOUT_MS,
        LISTEN_TIMEOUT_MS,
        SPEECH_CHUNK_MAX,
        RATE_MIN,
        RATE_MAX,
        VOICE_KEY,
        RATE_KEY,
        markdownToSpeakable,
        chunkForSpeech,
        transition,
        pickPreferredVoice,
        recognitionErrorMessage,
      };

      if (typeof document === 'undefined') return;

      // ---- DOM icons ------------------------------------------------------
      const HEADPHONES_ICON =
        '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
          '<path d="M4 14v-2a8 8 0 0 1 16 0v2"/>' +
          '<rect x="2" y="14" width="4" height="6" rx="1.5"/>' +
          '<rect x="18" y="14" width="4" height="6" rx="1.5"/>' +
          '<path d="M9 13v2M12 12v4M15 13v2"/>' +
        '</svg>';
      const MIC_ICON =
        '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
          '<path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/>' +
          '<path d="M19 10v2a7 7 0 0 1-14 0v-2"/>' +
          '<line x1="12" y1="19" x2="12" y2="23"/>' +
          '<line x1="8" y1="23" x2="16" y2="23"/>' +
        '</svg>';
      const MIC_OFF_ICON =
        '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
          '<path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6"/>' +
          '<path d="M17 16.95A7 7 0 0 1 5 12v-2M12 19v4M8 23h8"/>' +
          '<line x1="2" y1="2" x2="22" y2="22"/>' +
        '</svg>';

      const STATUS = {
        listening: { label: 'Listening\u2026', hint: 'Speak now \u00b7 tap the orb to end' },
        thinking: { label: 'Thinking\u2026', hint: 'Waiting for the reply' },
        speaking: { label: 'Speaking\u2026', hint: 'Tap the orb to interrupt' },
        muted: { label: 'Microphone muted', hint: 'Tap the orb or unmute to listen again' },
      };

      // ---- Runtime state --------------------------------------------------
      let active = false;
      let state = 'closed';
      let muted = false;
      let supported = false;
      let RecCtor = null;

      let rec = null;
      let recToken = 0;
      let finalText = '';
      let interimText = '';
      let silenceTimer = null;
      let idleTimer = null;
      let restartTimer = null;
      let restartCount = 0;

      let awaitingReply = false;
      let messagesBefore = 0;
      let savedDraft = '';

      let speechGen = 0;
      let activeUtterance = null;

      let voices = [];
      let selectedVoiceURI = '';
      let rate = 1;

      let button = null;
      let overlay = null;
      let orbBtn = null;
      let statusEl = null;
      let hintEl = null;
      let transcriptEl = null;
      let replyEl = null;
      let muteBtn = null;
      let selectEl = null;
      let rateInput = null;
      let rateValue = null;

      function isSupported() {
        try {
          return typeof (window.SpeechRecognition || window.webkitSpeechRecognition) === 'function'
            && !!window.speechSynthesis
            && typeof window.speechSynthesis.speak === 'function'
            && typeof window.SpeechSynthesisUtterance === 'function';
        } catch (e) {
          return false;
        }
      }

      function toast(message) {
        if (!message) return;
        if (typeof showToast === 'function') showToast(message, 'error');
      }

      // ---- Persisted voice/rate preferences -------------------------------
      function loadPrefs() {
        try {
          selectedVoiceURI = localStorage.getItem(VOICE_KEY) || '';
          const stored = parseFloat(localStorage.getItem(RATE_KEY) || '');
          if (isFinite(stored)) rate = Math.min(RATE_MAX, Math.max(RATE_MIN, stored));
        } catch (e) { /* storage blocked */ }
      }

      function savePref(key, value) {
        try { localStorage.setItem(key, String(value)); } catch (e) { /* ignore */ }
      }

      function refreshVoices() {
        let list = [];
        try { list = window.speechSynthesis.getVoices() || []; } catch (e) { list = []; }
        voices = list.filter((v) => v && (v.voiceURI || v.name));
        if (!selectEl) return;
        const prev = selectEl.value || selectedVoiceURI;
        selectEl.innerHTML = '';
        voices.forEach((v) => {
          const option = document.createElement('option');
          option.value = v.voiceURI || v.name;
          option.textContent = v.name + (v.lang ? ' (' + v.lang + ')' : '');
          selectEl.appendChild(option);
        });
        if (!voices.length) return;
        let pick = voices.find((v) => (v.voiceURI || v.name) === prev);
        if (!pick && selectedVoiceURI) pick = voices.find((v) => v.name === selectedVoiceURI);
        if (!pick) pick = pickPreferredVoice(voices, navigator.language);
        if (!pick) pick = voices[0];
        selectedVoiceURI = pick.voiceURI || pick.name;
        selectEl.value = selectedVoiceURI;
      }

      function getSelectedVoice() {
        const id = (selectEl && selectEl.value) || selectedVoiceURI;
        return voices.find((v) => (v.voiceURI || v.name) === id)
          || pickPreferredVoice(voices, navigator.language)
          || null;
      }

      // ---- Recognition ----------------------------------------------------
      function clearSilenceTimer() {
        clearTimeout(silenceTimer);
        silenceTimer = null;
      }

      function clearRestartTimer() {
        clearTimeout(restartTimer);
        restartTimer = null;
      }

      function clearIdleTimer() {
        clearTimeout(idleTimer);
        idleTimer = null;
      }

      // Stop the current recognition instance and ignore any late events from it.
      function detachRec() {
        recToken++;
        clearSilenceTimer();
        clearRestartTimer();
        const r = rec;
        rec = null;
        if (r) {
          try { r.onresult = null; r.onerror = null; r.onend = null; } catch (e) { /* ignore */ }
          try { r.abort(); } catch (e) { /* already ended */ }
        }
      }

      function stopRecognition() {
        detachRec();
        clearIdleTimer();
      }

      function armIdleTimer() {
        clearIdleTimer();
        idleTimer = setTimeout(() => {
          idleTimer = null;
          if (active && state === 'listening') end();
        }, LISTEN_TIMEOUT_MS);
      }

      function stopDictation() {
        if (typeof globalThis.Dictation !== 'undefined' && globalThis.Dictation && typeof globalThis.Dictation.stop === 'function') {
          try { globalThis.Dictation.stop(); } catch (e) { /* ignore */ }
        }
      }

      function renderTranscript() {
        if (transcriptEl) transcriptEl.textContent = (finalText + ' ' + interimText).trim().replace(/\s+/g, ' ');
      }

      function handleResult(e) {
        const results = (e && e.results) || [];
        let finals = '';
        let interim = '';
        for (let i = (e && e.resultIndex) || 0; i < results.length; i++) {
          const result = results[i];
          const text = (result && result[0] && result[0].transcript) || '';
          if (result && result.isFinal) finals += text;
          else interim += text;
        }
        if (finals) finalText = (finalText + ' ' + finals).trim();
        interimText = interim;
        renderTranscript();
        armIdleTimer();
        if ((finalText + ' ' + interimText).trim()) {
          clearSilenceTimer();
          silenceTimer = setTimeout(() => {
            silenceTimer = null;
            commitTranscript();
          }, SILENCE_TIMEOUT_MS);
        }
      }

      function commitTranscript() {
        if (!active || state !== 'listening') return;
        const text = (finalText + ' ' + interimText).trim().replace(/\s+/g, ' ');
        if (!text) return;
        stopRecognition();
        finalText = '';
        interimText = '';
        if (transcriptEl) transcriptEl.textContent = text;
        sendTurn(text);
      }

      function scheduleRestart() {
        if (!active || state !== 'listening' || restartTimer) return;
        detachRec();
        if (++restartCount > 20) { end(); return; }
        restartTimer = setTimeout(() => {
          restartTimer = null;
          if (active && state === 'listening') startRecognition();
        }, 250);
      }

      function handleRecEnd() {
        if (!active || state !== 'listening') return;
        const text = (finalText + ' ' + interimText).trim();
        if (text) { commitTranscript(); return; }
        scheduleRestart();
      }

      function handleRecError(e) {
        const code = e && e.error;
        if (code === 'aborted') return;
        if (code === 'no-speech') { scheduleRestart(); return; }
        const msg = recognitionErrorMessage(code);
        if (msg) toast(msg);
        end();
      }

      function startRecognition() {
        if (!active || state !== 'listening' || !RecCtor) return;
        detachRec();
        const token = ++recToken;
        let r;
        try { r = new RecCtor(); } catch (e) { handleRecError({ error: 'start-failed' }); return; }
        rec = r;
        r.lang = navigator.language || 'en-US';
        r.continuous = false;
        r.interimResults = true;
        r.maxAlternatives = 1;
        r.onresult = (e) => { if (token === recToken && active && state === 'listening') handleResult(e); };
        r.onerror = (e) => { if (token === recToken && active && state === 'listening') handleRecError(e); };
        r.onend = () => {
          if (token !== recToken || !active || state !== 'listening') return;
          recToken++;
          rec = null;
          handleRecEnd();
        };
        try {
          r.start();
        } catch (e) {
          if (token === recToken) handleRecError({ error: 'start-failed' });
        }
      }

      function startListening() {
        if (!active || state !== 'listening') return;
        stopDictation();
        finalText = '';
        interimText = '';
        restartCount = 0;
        clearRestartTimer();
        clearSilenceTimer();
        if (transcriptEl) transcriptEl.textContent = '';
        armIdleTimer();
        startRecognition();
      }

      // ---- Speaking -------------------------------------------------------
      function stopSpeaking() {
        speechGen++;
        activeUtterance = null;
        try {
          if (window.speechSynthesis && typeof window.speechSynthesis.cancel === 'function') {
            window.speechSynthesis.cancel();
          }
        } catch (e) { /* ignore */ }
      }

      function speakText(text) {
        stopSpeaking();
        const chunks = chunkForSpeech(text);
        if (!chunks.length) { resumeAfterSpeech(); return; }
        const gen = ++speechGen;
        const voice = getSelectedVoice();
        const uttRate = Math.min(RATE_MAX, Math.max(RATE_MIN, rate));
        let index = 0;
        const speakNext = () => {
          if (gen !== speechGen || !active) return;
          if (state !== 'speaking') return;
          if (index >= chunks.length) {
            activeUtterance = null;
            resumeAfterSpeech();
            return;
          }
          const chunk = chunks[index++];
          let utterance;
          try {
            utterance = new window.SpeechSynthesisUtterance(chunk);
          } catch (e) {
            activeUtterance = null;
            speechGen++;
            resumeAfterSpeech();
            return;
          }
          utterance.lang = voice && voice.lang ? voice.lang : (navigator.language || 'en-US');
          if (voice) utterance.voice = voice;
          utterance.rate = uttRate;
          utterance.onend = () => {
            if (gen === speechGen) speakNext();
          };
          utterance.onerror = (ev) => {
            if (gen !== speechGen) return;
            const code = ev && ev.error;
            if (code === 'interrupted' || code === 'canceled') return;
            activeUtterance = null;
            speechGen++;
            resumeAfterSpeech();
          };
          activeUtterance = utterance;
          try {
            window.speechSynthesis.speak(utterance);
          } catch (e) {
            activeUtterance = null;
            speechGen++;
            resumeAfterSpeech();
          }
        };
        speakNext();
      }

      // ---- State / UI -----------------------------------------------------
      function renderState() {
        if (!overlay) return;
        const closed = state === 'closed';
        overlay.hidden = closed;
        overlay.dataset.state = state;
        document.body.classList.toggle('voice-mode-open', !closed);
        if (closed) return;
        const info = STATUS[state] || STATUS.listening;
        if (statusEl) statusEl.textContent = info.label;
        if (hintEl) hintEl.textContent = info.hint;
        if (orbBtn) {
          orbBtn.setAttribute('aria-label',
            state === 'listening' ? 'End voice mode'
              : state === 'speaking' ? 'Interrupt and listen'
                : state === 'muted' ? 'Unmute and listen'
                  : 'Thinking');
        }
      }

      function resetTexts() {
        if (transcriptEl) transcriptEl.textContent = '';
        if (replyEl) replyEl.textContent = '';
      }

      function resumeAfterSpeech() {
        if (!active) return;
        const next = transition(state, 'speak-end', muted);
        if (next === state) return;
        state = next;
        renderState();
        if (state === 'listening') startListening();
      }

      function leaveThinkingWithoutSpeech() {
        if (state === 'thinking') {
          state = transition(state, 'reply', muted);
          renderState();
        }
        resumeAfterSpeech();
      }

      function replyMarkdownFromConversation() {
        try {
          const convo = activeConversationId && conversations[activeConversationId];
          const list = convo && Array.isArray(convo.messages) ? convo.messages : [];
          if (list.length > messagesBefore) {
            const last = list[list.length - 1];
            if (last && last.role === 'assistant' && typeof last.content === 'string') return last.content;
          }
        } catch (e) { /* ignore */ }
        return '';
      }

      function lastBubbleText() {
        try {
          const box = document.getElementById('chat-box');
          if (!box) return '';
          const bubbles = box.querySelectorAll('.ai-message');
          const last = bubbles[bubbles.length - 1];
          const content = last && last.querySelector('.ai-message-content > div:first-child');
          return content ? (content.textContent || '').trim() : '';
        } catch (e) {
          return '';
        }
      }

      // Hook from setSendLoading(false) in chat-stream.js: the reply is saved
      // and finalized in the DOM, so speak it (or skip back to listening).
      function onReplyDone() {
        if (!active || !awaitingReply || state !== 'thinking') return;
        awaitingReply = false;
        const raw = replyMarkdownFromConversation();
        const speakable = markdownToSpeakable(raw || '');
        const display = (speakable || lastBubbleText()).trim();
        if (replyEl) replyEl.textContent = display;
        state = transition(state, 'reply', muted);
        renderState();
        if (!speakable) { resumeAfterSpeech(); return; }
        speakText(speakable);
      }

      function sendTurn(text) {
        if (!active || (state !== 'thinking' && state !== 'listening')) return;
        if (state === 'listening') {
          state = transition(state, 'final', muted);
          renderState();
        }
        if (state !== 'thinking') return;
        const max = typeof MAX_CHARS === 'number' ? MAX_CHARS : 2000;
        const clean = text.trim().slice(0, max);
        if (!clean) { leaveThinkingWithoutSpeech(); return; }
        if (replyEl) replyEl.textContent = '';
        try {
          const convo = activeConversationId && conversations[activeConversationId];
          messagesBefore = convo && Array.isArray(convo.messages) ? convo.messages.length : 0;
        } catch (e) { messagesBefore = 0; }
        awaitingReply = true;
        userInput.value = clean;
        if (typeof updateCharCounter === 'function') updateCharCounter();
        let pending;
        try {
          pending = sendMessageHandler();
        } catch (e) {
          awaitingReply = false;
          leaveThinkingWithoutSpeech();
          return;
        }
        Promise.resolve(pending).then(() => {
          if (!active) { maybeRestoreDraft(); return; }
          if (!awaitingReply || state !== 'thinking') return;
          // sendMessageHandler bailed before loading (blocked attachment, empty, too long).
          if (!document.body.classList.contains('chat-loading')) {
            awaitingReply = false;
            leaveThinkingWithoutSpeech();
          }
        });
      }

      // ---- Controls -------------------------------------------------------
      function maybeRestoreDraft() {
        if (!savedDraft) return;
        if (userInput.value !== '') return;
        userInput.value = savedDraft;
        if (typeof updateCharCounter === 'function') updateCharCounter();
        if (typeof resizeInput === 'function') resizeInput();
        if (typeof setDraftForActiveConversation === 'function') setDraftForActiveConversation(savedDraft);
        savedDraft = '';
      }

      function open() {
        if (state !== 'closed' || !supported) return;
        active = true;
        muted = false;
        awaitingReply = false;
        savedDraft = userInput.value || '';
        if (muteBtn) {
          muteBtn.setAttribute('aria-pressed', 'false');
          muteBtn.setAttribute('aria-label', 'Mute microphone');
          muteBtn.title = 'Mute microphone';
          muteBtn.innerHTML = MIC_ICON;
        }
        resetTexts();
        if (typeof stopSpeech === 'function') stopSpeech();
        stopDictation();
        refreshVoices();
        if (rateInput) rateInput.value = String(rate);
        if (rateValue) rateValue.textContent = rate.toFixed(1) + '\u00d7';
        state = transition(state, 'open', muted);
        renderState();
        startListening();
        if (orbBtn) orbBtn.focus();
      }

      function end() {
        if (state === 'closed') return;
        active = false;
        awaitingReply = false;
        stopRecognition();
        stopSpeaking();
        state = transition(state, 'close', muted);
        renderState();
        try {
          if (overlay && overlay.contains(document.activeElement) && button && !button.hidden) button.focus();
        } catch (e) { /* ignore */ }
        maybeRestoreDraft();
      }

      function setMuted(next) {
        const want = !!next;
        if (muted === want) return;
        muted = want;
        if (muteBtn) {
          muteBtn.setAttribute('aria-pressed', muted ? 'true' : 'false');
          muteBtn.setAttribute('aria-label', muted ? 'Unmute microphone' : 'Mute microphone');
          muteBtn.title = muted ? 'Unmute microphone' : 'Mute microphone';
          muteBtn.innerHTML = muted ? MIC_OFF_ICON : MIC_ICON;
        }
        if (muted) {
          if (state === 'listening') {
            stopRecognition();
            stopDictation();
            state = transition(state, 'mute', muted);
            renderState();
          }
        } else if (state === 'muted') {
          state = transition(state, 'unmute', muted);
          renderState();
          startListening();
        }
      }

      function onOrbClick() {
        if (state === 'listening') { end(); return; }
        if (state === 'speaking') {
          stopSpeaking();
          const next = transition(state, 'barge-in', muted);
          state = next;
          renderState();
          if (state === 'listening') startListening();
          return;
        }
        if (state === 'muted') { setMuted(false); return; }
      }

      // ---- Init -----------------------------------------------------------
      function buildOverlay() {
        overlay = document.createElement('div');
        overlay.id = 'voice-mode-overlay';
        overlay.className = 'voice-overlay';
        overlay.hidden = true;
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.setAttribute('aria-label', 'Voice mode');
        overlay.dataset.state = 'closed';
        overlay.innerHTML =
          '<div class="voice-overlay-top">' +
            '<span class="voice-overlay-title">Voice mode</span>' +
            '<button type="button" id="voice-close-btn" class="voice-icon-btn" aria-label="End voice mode" title="End voice mode (Esc)">\u2715</button>' +
          '</div>' +
          '<div class="voice-overlay-body">' +
            '<div class="voice-status-row"><span class="voice-state-dot" aria-hidden="true"></span><span id="voice-status" class="voice-status" role="status" aria-live="polite">Listening\u2026</span></div>' +
            '<button type="button" id="voice-orb" class="voice-orb" aria-label="Voice orb">' +
              '<span class="voice-orb-ring"></span>' +
              '<span class="voice-orb-ring voice-orb-ring-2"></span>' +
              '<span class="voice-orb-core"></span>' +
            '</button>' +
            '<p class="voice-hint" id="voice-hint"></p>' +
            '<div class="voice-texts">' +
              '<p id="voice-transcript" class="voice-transcript" aria-live="polite"></p>' +
              '<p id="voice-reply" class="voice-reply" aria-live="polite"></p>' +
            '</div>' +
          '</div>' +
          '<div class="voice-controls">' +
            '<button type="button" id="voice-mute-btn" class="voice-icon-btn" aria-label="Mute microphone" aria-pressed="false" title="Mute microphone">' + MIC_ICON + '</button>' +
            '<label class="voice-control voice-voice-pick"><span>Voice</span>' +
              '<select id="voice-select" class="voice-select" aria-label="Voice"></select>' +
            '</label>' +
            '<label class="voice-control voice-rate-pick"><span>Speed <output id="voice-rate-value">1.0\u00d7</output></span>' +
              '<input type="range" id="voice-rate" class="voice-rate" min="' + RATE_MIN + '" max="' + RATE_MAX + '" step="0.1" value="1" aria-label="Speech speed">' +
            '</label>' +
          '</div>';
        document.body.appendChild(overlay);

        orbBtn = overlay.querySelector('#voice-orb');
        statusEl = overlay.querySelector('#voice-status');
        hintEl = overlay.querySelector('#voice-hint');
        transcriptEl = overlay.querySelector('#voice-transcript');
        replyEl = overlay.querySelector('#voice-reply');
        muteBtn = overlay.querySelector('#voice-mute-btn');
        selectEl = overlay.querySelector('#voice-select');
        rateInput = overlay.querySelector('#voice-rate');
        rateValue = overlay.querySelector('#voice-rate-value');

        overlay.querySelector('#voice-close-btn').addEventListener('click', end);
        orbBtn.addEventListener('click', onOrbClick);
        muteBtn.addEventListener('click', () => setMuted(!muted));
        selectEl.addEventListener('change', () => {
          selectedVoiceURI = selectEl.value;
          savePref(VOICE_KEY, selectedVoiceURI);
        });
        rateInput.addEventListener('input', () => {
          const parsed = parseFloat(rateInput.value);
          rate = isFinite(parsed) ? Math.min(RATE_MAX, Math.max(RATE_MIN, parsed)) : 1;
          if (rateValue) rateValue.textContent = rate.toFixed(1) + '\u00d7';
          savePref(RATE_KEY, rate);
        });
      }

      function init() {
        const container = document.querySelector('.input-container');
        if (!container) return;

        button = document.createElement('button');
        button.type = 'button';
        button.id = 'voice-mode-btn';
        button.className = 'voice-mode-btn';
        button.hidden = true;
        button.setAttribute('aria-label', 'Start voice mode');
        button.title = 'Voice mode';
        button.innerHTML = HEADPHONES_ICON;
        const sendBtn = document.getElementById('send-button');
        if (sendBtn && sendBtn.parentNode === container) container.insertBefore(button, sendBtn);
        else container.appendChild(button);

        supported = isSupported();
        if (!supported) return;
        RecCtor = window.SpeechRecognition || window.webkitSpeechRecognition;
        button.hidden = false;

        buildOverlay();
        loadPrefs();
        refreshVoices();
        try {
          if (typeof window.speechSynthesis.addEventListener === 'function') {
            window.speechSynthesis.addEventListener('voiceschanged', refreshVoices);
          } else {
            window.speechSynthesis.onvoiceschanged = refreshVoices;
          }
        } catch (e) { /* ignore */ }

        button.addEventListener('click', open);

        overlay.addEventListener('click', (e) => e.stopPropagation());

        document.addEventListener('keydown', (e) => {
          if (state === 'closed') return;
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            end();
            return;
          }
          // Keep app shortcuts from firing while the overlay is open, but let
          // the voice picker and speed slider handle their own keys.
          const tag = e.target && e.target.tagName ? e.target.tagName.toLowerCase() : '';
          if (tag !== 'select' && tag !== 'input') e.stopImmediatePropagation();
        }, true);

        document.addEventListener('visibilitychange', () => {
          if (document.hidden) end();
        });
        window.addEventListener('pagehide', end);
      }

      Object.assign(globalThis.FeatVoiceMode, {
        open,
        end,
        isActive: () => state !== 'closed',
        getState: () => state,
        onReplyDone,
      });

      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
      else init();
    })();
