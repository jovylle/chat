// Thumbs up/down feedback on assistant replies (item 1.3). Toggle state is
// stored on the message object (`feedback: 'up'|'down'`, cleared on re-click)
// plus optional down-reason fields, so it survives reload and backups. Guests
// stay local; logged-in users also POST /api/feedback (failures are silent).
//
// Pure helpers are exported on globalThis.FeatFeedback for Node unit tests.
(function () {
  'use strict';

  const FEEDBACK_REASONS = ['Inaccurate', 'Not helpful', 'Unsafe', 'Other'];
  const DETAIL_MAX = 500;

  function toggleFeedback(msg, rating) {
    if (!msg || (rating !== 'up' && rating !== 'down')) return null;
    if (msg.feedback === rating) {
      delete msg.feedback;
      delete msg.feedbackReason;
      delete msg.feedbackDetail;
      return null;
    }
    msg.feedback = rating;
    delete msg.feedbackReason;
    delete msg.feedbackDetail;
    return rating;
  }

  function setFeedbackReason(msg, reason, detail) {
    if (!msg || msg.feedback !== 'down') return false;
    const r = typeof reason === 'string' ? reason.trim() : '';
    const d = typeof detail === 'string' ? detail.trim().slice(0, DETAIL_MAX) : '';
    if (r) msg.feedbackReason = r; else delete msg.feedbackReason;
    if (d) msg.feedbackDetail = d; else delete msg.feedbackDetail;
    return true;
  }

  function feedbackPayload(conversationId, messageIndex, msg) {
    const rated = msg && (msg.feedback === 'up' || msg.feedback === 'down');
    return {
      conversationId,
      messageIndex,
      rating: rated ? msg.feedback : null,
      reason: (rated && msg.feedbackReason) || '',
      detail: (rated && msg.feedbackDetail) || '',
    };
  }

  globalThis.FeatFeedback = {
    FEEDBACK_REASONS,
    toggleFeedback,
    setFeedbackReason,
    feedbackPayload,
  };

  if (typeof document === 'undefined') return;
  const chatBox = document.getElementById('chat-box');
  if (!chatBox) return;

  let popover = null;
  let popoverMsg = null;
  let popoverBubble = null;

  function paint(btn, icon, pressed) {
    btn.classList.toggle('active', pressed);
    btn.setAttribute('aria-pressed', pressed ? 'true' : 'false');
    btn.innerHTML =
      '<i class="fa-' + (pressed ? 'solid' : 'regular') + ' fa-' + icon + '" aria-hidden="true"></i>';
  }

  function makeBtn(cls, icon, label) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'icon-btn fb-btn ' + cls;
    btn.setAttribute('aria-label', label);
    btn.title = label;
    paint(btn, icon, false);
    return btn;
  }

  // Called from feat-versions.js after a footer is created or a message is
  // linked to its bubble (decorate / onTurnSaved / commitRegen).
  function sync(aiMsgEl) {
    if (!aiMsgEl) return;
    const actions = aiMsgEl.querySelector('.ai-message-actions');
    if (!actions) return;
    const msg = aiMsgEl._msg;
    if (!msg) {
      actions.querySelectorAll('.fb-btn').forEach((b) => b.remove());
      return;
    }
    let up = actions.querySelector('.fb-up');
    let down = actions.querySelector('.fb-down');
    if (!up) { up = makeBtn('fb-up', 'thumbs-up', 'Good response'); actions.appendChild(up); }
    if (!down) { down = makeBtn('fb-down', 'thumbs-down', 'Bad response'); actions.appendChild(down); }
    paint(up, 'thumbs-up', msg.feedback === 'up');
    paint(down, 'thumbs-down', msg.feedback === 'down');
  }

  function persist(msg) {
    if (typeof activeConversationId === 'undefined' || !activeConversationId) return;
    const convo = conversations[activeConversationId];
    if (!convo || !Array.isArray(convo.messages)) return;
    const idx = convo.messages.indexOf(msg);
    if (idx < 0) return;
    saveAllConversations();
    if (typeof authState === 'undefined' || !authState.user) return; // guest: local only
    if (typeof api !== 'function') return;
    // Fail silently on network / auth errors.
    Promise.resolve(api('POST', '/api/feedback', feedbackPayload(activeConversationId, idx, msg)))
      .catch(() => {});
  }

  function ensurePopover() {
    if (popover) return popover;
    popover = document.createElement('div');
    popover.className = 'feedback-popover';
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('aria-label', 'Feedback details');

    const title = document.createElement('div');
    title.className = 'feedback-popover-title';
    title.textContent = 'What was wrong? (optional)';

    const reasons = document.createElement('div');
    reasons.className = 'feedback-reasons';
    FEEDBACK_REASONS.forEach((r) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'feedback-reason';
      chip.dataset.reason = r;
      chip.textContent = r;
      chip.setAttribute('aria-pressed', 'false');
      reasons.appendChild(chip);
    });

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'feedback-detail';
    input.maxLength = DETAIL_MAX;
    input.placeholder = 'Add details (optional)';
    input.setAttribute('aria-label', 'Feedback details');

    const actions = document.createElement('div');
    actions.className = 'feedback-popover-actions';
    const submit = document.createElement('button');
    submit.type = 'button';
    submit.className = 'feedback-submit';
    submit.textContent = 'Submit';
    actions.appendChild(submit);

    popover.append(title, reasons, input, actions);

    popover.addEventListener('click', (e) => {
      const chip = e.target.closest ? e.target.closest('.feedback-reason') : null;
      if (chip) {
        const on = !chip.classList.contains('selected');
        popover.querySelectorAll('.feedback-reason').forEach((c) => {
          c.classList.remove('selected');
          c.setAttribute('aria-pressed', 'false');
        });
        if (on) {
          chip.classList.add('selected');
          chip.setAttribute('aria-pressed', 'true');
        }
        return;
      }
      if (e.target.closest && e.target.closest('.feedback-submit')) submitPopover();
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitPopover();
      }
    });
    document.body.appendChild(popover);
    return popover;
  }

  function openPopover(btn, msg) {
    const el = ensurePopover();
    popoverMsg = msg;
    popoverBubble = btn.closest('.ai-message');
    const selected = msg.feedbackReason || '';
    el.querySelectorAll('.feedback-reason').forEach((c) => {
      const on = c.dataset.reason === selected;
      c.classList.toggle('selected', on);
      c.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    const input = el.querySelector('.feedback-detail');
    input.value = msg.feedbackDetail || '';
    el.classList.add('active');
    const rect = btn.getBoundingClientRect();
    const pr = el.getBoundingClientRect();
    const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - pr.width - 8));
    let top = rect.top - pr.height - 8;
    if (top < 8) top = rect.bottom + 8;
    top = Math.min(Math.max(8, top), Math.max(8, window.innerHeight - pr.height - 8));
    el.style.left = left + 'px';
    el.style.top = top + 'px';
  }

  function closePopover() {
    if (popover) popover.classList.remove('active');
    popoverMsg = null;
    popoverBubble = null;
  }

  function submitPopover() {
    const msg = popoverMsg;
    const bubble = popoverBubble;
    if (!msg) { closePopover(); return; }
    const chip = popover.querySelector('.feedback-reason.selected');
    const input = popover.querySelector('.feedback-detail');
    setFeedbackReason(msg, chip ? chip.dataset.reason : '', input ? input.value : '');
    persist(msg);
    closePopover();
    if (bubble) sync(bubble);
  }

  chatBox.addEventListener('click', (e) => {
    const btn = e.target.closest ? e.target.closest('.fb-btn') : null;
    if (!btn || !chatBox.contains(btn)) return;
    e.preventDefault();
    const aiMsgEl = btn.closest('.ai-message');
    const msg = aiMsgEl && aiMsgEl._msg;
    if (!msg) return;
    const rating = btn.classList.contains('fb-up') ? 'up' : 'down';
    toggleFeedback(msg, rating);
    persist(msg);
    sync(aiMsgEl);
    if (rating === 'down' && msg.feedback === 'down') {
      openPopover(btn, msg);
    } else if (popoverBubble === aiMsgEl) {
      closePopover();
    }
  });

  document.addEventListener('pointerdown', (e) => {
    if (!popover || !popover.classList.contains('active')) return;
    if (popover.contains(e.target)) return;
    if (e.target.closest && e.target.closest('.fb-btn')) return;
    closePopover();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && popover && popover.classList.contains('active')) closePopover();
  });
  window.addEventListener('resize', closePopover);

  Object.assign(globalThis.FeatFeedback, { sync });
})();
