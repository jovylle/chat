// Units for the pure folder grouping logic in public/js/feat-folders.js
// (the DOM part is smoke-tested separately in a headless browser).
import { describe, it, expect } from 'vitest';
import '../public/js/feat-folders.js';

const {
  FOLDER_NAME_MAX,
  normalizeFolderName,
  sanitizeFolders,
  folderById,
  folderNameFor,
  groupConversations,
  setConversationFolder,
  removeFolder,
  addFolder,
  renameFolder,
  mergeFolders,
} = globalThis.FeatFolders;

const convo = (over = {}) => ({ title: 'Chat', messages: [], updated: 100, pinned: false, ...over });

describe('normalizeFolderName', () => {
  it('trims and collapses whitespace', () => {
    expect(normalizeFolderName('  Work   Notes \n')).toBe('Work Notes');
  });

  it('caps the length', () => {
    expect(normalizeFolderName('x'.repeat(200)).length).toBe(FOLDER_NAME_MAX);
  });

  it('returns empty for missing or blank values', () => {
    expect(normalizeFolderName(null)).toBe('');
    expect(normalizeFolderName(undefined)).toBe('');
    expect(normalizeFolderName('   ')).toBe('');
    expect(normalizeFolderName({})).toBe('');
  });
});

describe('sanitizeFolders', () => {
  it('keeps valid folders in order, dropping malformed entries and duplicates', () => {
    const list = sanitizeFolders([
      { id: 'f1', name: ' Work ' },
      null,
      { id: '', name: 'No id' },
      { id: 'f2', name: '' },
      { id: 'f1', name: 'Dup' },
      { id: 'f3', name: 'Personal' },
    ]);
    expect(list).toEqual([
      { id: 'f1', name: 'Work' },
      { id: 'f3', name: 'Personal' },
    ]);
  });

  it('handles legacy or malformed storage', () => {
    expect(sanitizeFolders(null)).toEqual([]);
    expect(sanitizeFolders({})).toEqual([]);
    expect(sanitizeFolders('nope')).toEqual([]);
  });
});

describe('groupConversations', () => {
  it('puts conversations without folderId or with an unknown folderId in root', () => {
    const store = {
      a: convo({ updated: 10 }),
      b: convo({ folderId: 'f1', updated: 20 }),
      c: convo({ folderId: 'missing', updated: 30 }),
    };
    const g = groupConversations(store, [{ id: 'f1', name: 'Work' }]);
    expect(g.folders).toHaveLength(1);
    expect(g.folders[0].conversations.map((i) => i.id)).toEqual(['b']);
    expect(g.root.map((i) => i.id)).toEqual(['c', 'a']);
  });

  it('keeps empty folders and preserves folder order', () => {
    const g = groupConversations({}, [{ id: 'f1', name: 'A' }, { id: 'f2', name: 'B' }]);
    expect(g.folders.map((f) => [f.id, f.name, f.conversations.length])).toEqual([
      ['f1', 'A', 0],
      ['f2', 'B', 0],
    ]);
    expect(g.root).toEqual([]);
  });

  it('sorts pinned first then updated desc within each group', () => {
    const store = {
      r1: convo({ updated: 50 }),
      r2: convo({ updated: 10, pinned: true }),
      r3: convo({ updated: 90 }),
      f1: convo({ folderId: 'f', updated: 5, pinned: true }),
      f2: convo({ folderId: 'f', updated: 70 }),
      f3: convo({ folderId: 'f', updated: 100 }),
    };
    const g = groupConversations(store, [{ id: 'f', name: 'Folder' }]);
    expect(g.root.map((i) => i.id)).toEqual(['r2', 'r3', 'r1']);
    expect(g.folders[0].conversations.map((i) => i.id)).toEqual(['f1', 'f3', 'f2']);
  });

  it('works with legacy data (no folders, no folderId) without mutating inputs', () => {
    const store = { a: convo({ updated: 1 }), b: convo({ updated: 2 }) };
    const snapshot = JSON.stringify(store);
    const g = groupConversations(store, undefined);
    expect(g.folders).toEqual([]);
    expect(g.root.map((i) => i.id)).toEqual(['b', 'a']);
    expect(JSON.stringify(store)).toBe(snapshot);
  });
});

describe('setConversationFolder', () => {
  const folders = [{ id: 'f1', name: 'Work' }, { id: 'f2', name: 'Home' }];

  it('moves a conversation into a valid folder without touching other fields', () => {
    const store = { a: convo({ title: 'Keep', updated: 5 }) };
    expect(setConversationFolder(store, folders, 'a', 'f2')).toBe(true);
    expect(store.a).toEqual({ title: 'Keep', messages: [], updated: 5, pinned: false, folderId: 'f2' });
  });

  it('returns the conversation to root for null or unknown folder ids', () => {
    const store = { a: convo({ folderId: 'f1' }), b: convo({ folderId: 'f1' }) };
    setConversationFolder(store, folders, 'a', null);
    expect('folderId' in store.a).toBe(false);
    setConversationFolder(store, folders, 'b', 'deleted');
    expect('folderId' in store.b).toBe(false);
    expect(Object.keys(store)).toEqual(['a', 'b']);
  });

  it('returns false for a missing conversation', () => {
    expect(setConversationFolder({}, folders, 'ghost', 'f1')).toBe(false);
  });
});

describe('removeFolder', () => {
  it('returns its conversations to root and keeps them', () => {
    const store = {
      a: convo({ folderId: 'f1' }),
      b: convo({ folderId: 'f1' }),
      c: convo({ folderId: 'f2' }),
      d: convo(),
    };
    const res = removeFolder([{ id: 'f1', name: 'Work' }, { id: 'f2', name: 'Home' }], store, 'f1');
    expect(res.moved).toBe(2);
    expect(res.folders).toEqual([{ id: 'f2', name: 'Home' }]);
    expect(Object.keys(store).sort()).toEqual(['a', 'b', 'c', 'd']);
    expect('folderId' in store.a).toBe(false);
    expect(store.c.folderId).toBe('f2');
    expect('folderId' in store.d).toBe(false);
  });

  it('is a no-op for an unknown folder', () => {
    const store = { a: convo({ folderId: 'f1' }) };
    const res = removeFolder([{ id: 'f1', name: 'Work' }], store, 'nope');
    expect(res).toEqual({ folders: [{ id: 'f1', name: 'Work' }], moved: 0 });
    expect(store.a.folderId).toBe('f1');
  });
});

describe('addFolder / renameFolder / mergeFolders', () => {
  it('adds a named folder with a unique id', () => {
    const res = addFolder([], '  Projects  ');
    expect(res.folder.name).toBe('Projects');
    expect(res.folder.id).toMatch(/^folder_/);
    expect(res.folders).toHaveLength(1);
  });

  it('uses an explicit id only when free and rejects blank names', () => {
    const existing = [{ id: 'f1', name: 'Work' }];
    expect(addFolder(existing, 'New', 'f9').folder.id).toBe('f9');
    expect(addFolder(existing, 'Other', 'f1').folder.id).not.toBe('f1');
    expect(addFolder(existing, '   ')).toBeNull();
  });

  it('renames non-blank names and ignores blank names or missing folders', () => {
    const folders = [{ id: 'f1', name: 'Work' }];
    expect(renameFolder(folders, 'f1', '  Job  ')).toEqual([{ id: 'f1', name: 'Job' }]);
    expect(renameFolder(folders, 'f1', '   ')).toBeNull();
    expect(renameFolder(folders, 'nope', 'X')).toBeNull();
  });

  it('merges imported folders, imported wins on the same id', () => {
    const merged = mergeFolders(
      [{ id: 'f1', name: 'Work' }, { id: 'f2', name: 'Local' }],
      [{ id: 'f1', name: 'Imported Work' }, { id: 'f3', name: 'New' }, null]
    );
    expect(merged).toEqual([
      { id: 'f1', name: 'Imported Work' },
      { id: 'f2', name: 'Local' },
      { id: 'f3', name: 'New' },
    ]);
  });
});

describe('folderNameFor / folderById', () => {
  it('resolves folder names and falls back to empty for unknown folders', () => {
    const folders = [{ id: 'f1', name: 'Work' }];
    expect(folderNameFor(folders, { folderId: 'f1' })).toBe('Work');
    expect(folderNameFor(folders, { folderId: 'gone' })).toBe('');
    expect(folderNameFor(folders, {})).toBe('');
    expect(folderById(folders, 'f1')).toEqual({ id: 'f1', name: 'Work' });
    expect(folderById(folders, 'x')).toBeNull();
  });
});
