// Unit tests for the pure logic in public/js/feat-continue.js (item 1.11) and
// the version helper it uses (replaceActiveContent in feat-versions.js).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

function load(file) {
  const source = readFileSync(new URL('../public/js/' + file, import.meta.url), 'utf8');
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return sandbox;
}

const { CONTINUE_PROMPT, applyMeta, canContinue, buildContinueRequest } = load('feat-continue.js').FeatContinue;
const versions = load('feat-versions.js').FeatVersions;

describe('applyMeta / canContinue', () => {
  it('marks a stopped reply as continuable', () => {
    const msg = { role: 'assistant', content: 'partial' };
    applyMeta(msg, { stopped: true, finishReason: null });
    expect(msg.stopped).toBe(true);
    expect(msg.finishReason).toBeUndefined();
    expect(canContinue(msg)).toBe(true);
  });

  it('marks a length-truncated reply as continuable', () => {
    const msg = { role: 'assistant', content: 'cut off' };
    applyMeta(msg, { stopped: false, finishReason: 'length' });
    expect(msg.finishReason).toBe('length');
    expect(msg.stopped).toBeUndefined();
    expect(canContinue(msg)).toBe(true);
  });

  it('clears the flags on a normally completed reply', () => {
    const msg = { role: 'assistant', content: 'done', stopped: true, finishReason: 'length' };
    applyMeta(msg, { stopped: false, finishReason: 'stop' });
    expect(msg.stopped).toBeUndefined();
    expect(msg.finishReason).toBeUndefined();
    expect(canContinue(msg)).toBe(false);
  });

  it('does not offer Continue for empty, non-assistant or normal replies', () => {
    expect(canContinue({ role: 'assistant', content: '   ', stopped: true })).toBe(false);
    expect(canContinue({ role: 'user', content: 'hi', stopped: true })).toBe(false);
    expect(canContinue({ role: 'assistant', content: 'ok' })).toBe(false);
    expect(canContinue(null)).toBe(false);
  });
});

describe('buildContinueRequest', () => {
  const thread = [
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'partial reply', stopped: true },
    { role: 'user', content: 'later' },
    { role: 'assistant', content: 'later reply' },
  ];

  it('uses the partial reply as the last assistant history item', () => {
    const req = buildContinueRequest(thread, 1, { conversationId: 'c1', appendIndex: 1, model: 'fast' });
    expect(req.message).toBe('Continue from where you left off, do not repeat');
    expect(CONTINUE_PROMPT).toBe('Continue from where you left off, do not repeat');
    expect(req.history).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'partial reply' },
    ]);
    expect(Object.keys(req.history[1]).sort()).toEqual(['content', 'role']);
    expect(req.conversationId).toBe('c1');
    expect(req.appendIndex).toBe(1);
    expect(req.model).toBe('fast');
  });

  it('tolerates bad input', () => {
    const req = buildContinueRequest(null, 0);
    expect(req.history).toEqual([]);
    expect(req.message).toBe(CONTINUE_PROMPT);
  });
});

describe('FeatVersions.replaceActiveContent', () => {
  it('appends into the active version in place', () => {
    const msg = { role: 'assistant', content: 'one', versions: ['one', 'two'], activeVersion: 0 };
    expect(versions.replaceActiveContent(msg, 'one more')).toBe(true);
    expect(msg.versions).toEqual(['one more', 'two']);
    expect(msg.activeVersion).toBe(0);
    expect(msg.content).toBe('one more');
  });

  it('updates content for a single-version message and rejects bad input', () => {
    const msg = { role: 'assistant', content: 'one' };
    expect(versions.replaceActiveContent(msg, 'one two')).toBe(true);
    expect(msg.content).toBe('one two');
    expect(msg.versions).toBeUndefined();
    expect(versions.replaceActiveContent(msg, 3)).toBe(false);
    expect(versions.replaceActiveContent(null, 'x')).toBe(false);
  });
});
