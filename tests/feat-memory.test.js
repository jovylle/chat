// Unit tests for the pure logic in public/js/feat-memory.js (item 2.3).
// The file is a classic browser script, so load it in a bare vm context.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/js/feat-memory.js', import.meta.url), 'utf8');
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(source, sandbox);
const {
  MAX_MEMORIES, MAX_MEMORY_LEN,
  parseRememberCommand, validateMemoryText, sanitizeMemories,
  addMemory, editMemory, removeMemory, chatPayload, memoriesStorageKey,
} = sandbox.FeatMemory;

describe('parseRememberCommand', () => {
  it('extracts facts from "remember that ..." and "remember: ..."', () => {
    expect(parseRememberCommand('remember that I like coffee')).toBe('I like coffee');
    expect(parseRememberCommand('Remember: my timezone is UTC+8')).toBe('my timezone is UTC+8');
    expect(parseRememberCommand('  remember that   I prefer  dark mode ')).toBe('I prefer dark mode');
    expect(parseRememberCommand('remember:I use a Mac')).toBe('I use a Mac');
    expect(parseRememberCommand('REMEMBER THAT\nmy name is Jo')).toBe('my name is Jo');
  });

  it('ignores false positives', () => {
    expect(parseRememberCommand('I remember that day')).toBeNull();
    expect(parseRememberCommand('I remember: nothing')).toBeNull();
    expect(parseRememberCommand('Please remember that I like tea')).toBeNull();
    expect(parseRememberCommand('remembering that I like tea')).toBeNull();
    expect(parseRememberCommand('remember that')).toBeNull();
    expect(parseRememberCommand('remember:')).toBeNull();
    expect(parseRememberCommand('remember that   ')).toBeNull();
    expect(parseRememberCommand('')).toBeNull();
    expect(parseRememberCommand(null)).toBeNull();
    expect(parseRememberCommand(42)).toBeNull();
  });
});

describe('validateMemoryText', () => {
  it('normalizes whitespace and enforces a non-empty 300-char cap', () => {
    expect(validateMemoryText('  hello   world  ')).toEqual({ value: 'hello world' });
    expect(validateMemoryText('   ').error).toBeTruthy();
    expect(validateMemoryText(undefined).error).toBeTruthy();
    expect(validateMemoryText('x'.repeat(MAX_MEMORY_LEN)).value.length).toBe(300);
    expect(validateMemoryText('x'.repeat(MAX_MEMORY_LEN + 1)).error).toBeTruthy();
  });
});

describe('sanitizeMemories', () => {
  it('drops junk, dedupes case-insensitively, truncates and caps', () => {
    const out = sanitizeMemories([
      { id: 'a', text: ' Likes tea ', created_at: 5, updated_at: 6 },
      { id: 'b', text: 'likes tea' },
      { id: 'c', text: 42 },
      null,
      'Lives in Manila',
      { id: 'd', text: 'y'.repeat(400) },
    ]);
    expect(out.map((m) => m.text)).toEqual(['Likes tea', 'Lives in Manila', 'y'.repeat(300)]);
    expect(out[0]).toEqual({ id: 'a', text: 'Likes tea', created_at: 5, updated_at: 6 });
    expect(out[1].id).toBeTruthy();

    const many = Array.from({ length: 70 }, (_, i) => ({ id: 'id' + i, text: 'fact ' + i }));
    expect(sanitizeMemories(many)).toHaveLength(MAX_MEMORIES);
    expect(sanitizeMemories('nope')).toEqual([]);
    expect(sanitizeMemories(null)).toEqual([]);
  });
});

describe('addMemory', () => {
  it('adds a normalized memory without mutating the input list', () => {
    const list = [];
    const res = addMemory(list, '  Prefers   short answers ', 1000);
    expect(res.added).toBe(true);
    expect(res.error).toBeNull();
    expect(list).toHaveLength(0);
    expect(res.list).toHaveLength(1);
    expect(res.memory).toEqual({ id: res.memory.id, text: 'Prefers short answers', created_at: 1000, updated_at: 1000 });
    expect(res.memory.id).toBeTruthy();
  });

  it('dedupes case-insensitively and returns the existing item', () => {
    const first = addMemory([], 'Likes tea', 1);
    const res = addMemory(first.list, '  likes TEA ', 2);
    expect(res.added).toBe(false);
    expect(res.duplicate).toBe(true);
    expect(res.memory).toBe(first.memory);
    expect(res.list).toBe(first.list);
  });

  it('caps length and count', () => {
    expect(addMemory([], '').error).toBeTruthy();
    expect(addMemory([], 'x'.repeat(MAX_MEMORY_LEN + 1)).error).toBeTruthy();
    expect(addMemory([], 'x'.repeat(MAX_MEMORY_LEN)).added).toBe(true);

    let list = [];
    for (let i = 0; i < MAX_MEMORIES; i++) list = addMemory(list, 'fact ' + i, i).list;
    expect(list).toHaveLength(MAX_MEMORIES);
    const over = addMemory(list, 'one too many', 99);
    expect(over.added).toBe(false);
    expect(over.error).toBeTruthy();
    expect(over.list).toBe(list);
  });
});

describe('editMemory', () => {
  it('edits text and updated_at', () => {
    const { list, memory } = addMemory([], 'likes tea', 10);
    const res = editMemory(list, memory.id, '  likes   green tea ', 20);
    expect(res.error).toBeNull();
    expect(res.changed).toBe(true);
    expect(res.memory).toEqual({ id: memory.id, text: 'likes green tea', created_at: 10, updated_at: 20 });
    expect(res.list[0].text).toBe('likes green tea');
    expect(list[0].text).toBe('likes tea');
  });

  it('treats unchanged text as a no-op and rejects duplicates or bad text', () => {
    let list = addMemory([], 'likes tea', 1).list;
    const second = addMemory(list, 'lives in Manila', 2);
    list = second.list;
    expect(editMemory(list, list[0].id, '  likes   tea ', 5)).toMatchObject({ changed: false, error: null });
    expect(editMemory(list, list[0].id, 'LIKES TEA', 5).changed).toBe(true);
    expect(editMemory(list, second.memory.id, 'likes tea', 5).error).toBeTruthy();
    expect(editMemory(list, second.memory.id, '', 5).error).toBeTruthy();
    expect(editMemory(list, second.memory.id, 'x'.repeat(MAX_MEMORY_LEN + 1), 5).error).toBeTruthy();
    expect(editMemory(list, 'missing', 'new', 5).error).toBeTruthy();
  });
});

describe('removeMemory', () => {
  it('removes by id and leaves the rest', () => {
    const a = addMemory([], 'a', 1);
    const b = addMemory(a.list, 'b', 2);
    const res = removeMemory(b.list, a.memory.id);
    expect(res.map((m) => m.text)).toEqual(['b']);
    expect(removeMemory(null, 'x')).toEqual([]);
  });
});

describe('chatPayload', () => {
  it('includes memories only when switched on', () => {
    const list = addMemory([], 'likes tea', 1).list;
    expect(chatPayload(true, list)).toEqual({ memories: ['likes tea'] });
    expect(chatPayload(false, list)).toEqual({});
    expect('memories' in chatPayload(false, list)).toBe(false);
    expect(chatPayload(true, [])).toEqual({ memories: [] });
  });
});

describe('memoriesStorageKey', () => {
  it('namespaces per user and keeps guests on the base key', () => {
    expect(memoriesStorageKey(null)).toBe('quickgpt_memories');
    expect(memoriesStorageKey('u1')).toBe('quickgpt_memories::u1');
  });
});
