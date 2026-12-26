// Unit tests for the pure logic in public/js/feat-feedback.js (item 1.3).
// The file is a classic browser script, so load it in a bare vm context.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/js/feat-feedback.js', import.meta.url), 'utf8');
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(source, sandbox);
const { FEEDBACK_REASONS, toggleFeedback, setFeedbackReason, feedbackPayload } = sandbox.FeatFeedback;

describe('toggleFeedback', () => {
  it('sets up/down on an assistant message', () => {
    const msg = { role: 'assistant', content: 'hi' };
    expect(toggleFeedback(msg, 'up')).toBe('up');
    expect(msg.feedback).toBe('up');
    expect(toggleFeedback(msg, 'down')).toBe('down');
    expect(msg.feedback).toBe('down');
  });

  it('toggles the same rating off and clears its reason fields', () => {
    const msg = { role: 'assistant', content: 'hi' };
    toggleFeedback(msg, 'down');
    setFeedbackReason(msg, 'Unsafe', 'bad advice');
    expect(toggleFeedback(msg, 'down')).toBeNull();
    expect(msg.feedback).toBeUndefined();
    expect(msg.feedbackReason).toBeUndefined();
    expect(msg.feedbackDetail).toBeUndefined();
  });

  it('switching from down to up clears the down reason', () => {
    const msg = { role: 'assistant', content: 'hi' };
    toggleFeedback(msg, 'down');
    setFeedbackReason(msg, 'Inaccurate', 'wrong date');
    toggleFeedback(msg, 'up');
    expect(msg.feedback).toBe('up');
    expect(msg.feedbackReason).toBeUndefined();
    expect(msg.feedbackDetail).toBeUndefined();
  });

  it('ignores bad input', () => {
    const msg = { role: 'assistant', content: 'hi' };
    expect(toggleFeedback(msg, 'sideways')).toBeNull();
    expect(toggleFeedback(null, 'up')).toBeNull();
    expect(msg.feedback).toBeUndefined();
  });
});

describe('setFeedbackReason', () => {
  it('stores a down reason and trimmed free text, capped', () => {
    const msg = { role: 'assistant', content: 'hi', feedback: 'down' };
    expect(setFeedbackReason(msg, ' Other ', '  it missed the point  ')).toBe(true);
    expect(msg.feedbackReason).toBe('Other');
    expect(msg.feedbackDetail).toBe('it missed the point');

    setFeedbackReason(msg, '', 'x'.repeat(900));
    expect(msg.feedbackReason).toBeUndefined();
    expect(msg.feedbackDetail.length).toBe(500);
  });

  it('only applies to thumbs-down messages', () => {
    const up = { role: 'assistant', content: 'hi', feedback: 'up' };
    expect(setFeedbackReason(up, 'Unsafe', 'nope')).toBe(false);
    expect(up.feedbackReason).toBeUndefined();
  });

  it('lists the four quick reasons', () => {
    expect(FEEDBACK_REASONS).toEqual(['Inaccurate', 'Not helpful', 'Unsafe', 'Other']);
  });
});

describe('feedbackPayload', () => {
  it('builds the POST body from the message state', () => {
    const msg = { role: 'assistant', content: 'hi', feedback: 'down', feedbackReason: 'Unsafe', feedbackDetail: 'detail' };
    expect(feedbackPayload('c1', 3, msg)).toEqual({
      conversationId: 'c1', messageIndex: 3, rating: 'down', reason: 'Unsafe', detail: 'detail',
    });
  });

  it('sends rating null when cleared', () => {
    expect(feedbackPayload('c1', 1, { role: 'assistant', content: 'hi' })).toEqual({
      conversationId: 'c1', messageIndex: 1, rating: null, reason: '', detail: '',
    });
  });
});
