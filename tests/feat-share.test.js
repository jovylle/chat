// Unit tests for the pure helpers in public/js/feat-share.js (item 2.5).
// The file is a classic browser script, so load it in a bare vm context.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/js/feat-share.js', import.meta.url), 'utf8');
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(source, sandbox);
const { buildSnapshot, shareUrl } = sandbox.FeatShare;

describe('buildSnapshot', () => {
  it('keeps only role, content, timestamps and model label', () => {
    const convo = {
      id: 'conv_1',
      title: '  My chat  ',
      messages: [
        { role: 'user', content: 'hello', createdAt: 10, attachment: { id: 'a1' }, userId: 'u1' },
        { role: 'assistant', content: 'hi', timestamp: 11, versions: ['hi', 'old'], feedback: 'up', model: 'Fast' },
        { role: 'system', content: 'drop me' },
        { role: 'user', content: 42 },
      ],
    };
    const snap = buildSnapshot(convo, 'Fast');
    expect(snap.title).toBe('My chat');
    expect(snap.model).toBe('Fast');
    expect(typeof snap.createdAt).toBe('number');
    expect(snap.messages).toEqual([
      { role: 'user', content: 'hello', createdAt: 10 },
      { role: 'assistant', content: 'hi', createdAt: 11, model: 'Fast' },
    ]);
    expect(JSON.stringify(snap)).not.toContain('a1');
    expect(JSON.stringify(snap)).not.toContain('versions');
  });

  it('falls back to a default title and tolerates empty input', () => {
    expect(buildSnapshot({ messages: [] }, '').title).toBe('New Chat');
    expect(buildSnapshot(null, '').messages).toEqual([]);
  });
});

describe('shareUrl', () => {
  it('joins origin and token without duplicate slashes', () => {
    expect(shareUrl('http://localhost:8787', 'abc123')).toBe('http://localhost:8787/s/abc123');
    expect(shareUrl('https://chat.uft1.com/', 'abc123')).toBe('https://chat.uft1.com/s/abc123');
  });
});
