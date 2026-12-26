// Unit tests for the pure logic in public/js/feat-edit-resend.js. The file is
// a classic browser script, so load it in a bare vm context (no DOM) which
// runs only the exported pure part.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/js/feat-edit-resend.js', import.meta.url), 'utf8');
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(source, sandbox);
const { findEditTarget, planEdit, editKeyAction } = sandbox.FeatEditResend;

const thread = [
  { role: 'user', content: 'first' },
  { role: 'assistant', content: 'reply 1' },
  { role: 'user', content: 'second' },
  { role: 'assistant', content: 'reply 2' },
  { role: 'user', content: 'third' },
  { role: 'assistant', content: 'reply 3' },
];

describe('findEditTarget', () => {
  it('finds the convo index of each user message by ordinal', () => {
    expect(findEditTarget(thread, 0)).toBe(0);
    expect(findEditTarget(thread, 1)).toBe(2);
    expect(findEditTarget(thread, 2)).toBe(4);
  });

  it('returns -1 for a message that was never saved or bad input', () => {
    expect(findEditTarget(thread, 3)).toBe(-1);
    expect(findEditTarget([], 0)).toBe(-1);
    expect(findEditTarget(null, 0)).toBe(-1);
  });
});

describe('planEdit', () => {
  it('keeps only history before the edited message', () => {
    expect(planEdit(thread, 1)).toEqual({
      index: 2,
      history: [{ role: 'user', content: 'first' }, { role: 'assistant', content: 'reply 1' }],
    });
  });

  it('truncates the whole thread when editing the first message', () => {
    expect(planEdit(thread, 0)).toEqual({ index: 0, history: [] });
  });

  it('leaves the thread intact for an unsaved message', () => {
    expect(planEdit(thread, 9)).toEqual({ index: -1, history: thread });
  });
});

describe('editKeyAction', () => {
  const key = (k, mods = {}) => ({ key: k, metaKey: false, ctrlKey: false, isComposing: false, ...mods });

  it('cancels on Escape', () => {
    expect(editKeyAction(key('Escape'))).toBe('cancel');
  });

  it('saves on Cmd+Enter or Ctrl+Enter', () => {
    expect(editKeyAction(key('Enter', { metaKey: true }))).toBe('save');
    expect(editKeyAction(key('Enter', { ctrlKey: true }))).toBe('save');
  });

  it('ignores plain Enter, other keys, and IME composition', () => {
    expect(editKeyAction(key('Enter'))).toBeNull();
    expect(editKeyAction(key('a', { metaKey: true }))).toBeNull();
    expect(editKeyAction(key('Enter', { metaKey: true, isComposing: true }))).toBeNull();
    expect(editKeyAction(null)).toBeNull();
  });
});
