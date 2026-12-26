// Units for the conversation-search pure logic in public/js/feat-search.js
// (matching, snippet windowing, highlighted parts). Run with `npm test`.
import { describe, it, expect } from 'vitest';
import '../public/js/feat-search.js';

const { normalizeQuery, highlightParts, buildSnippet, searchConversations } = globalThis.ChatSearch;

const store = {
  c1: {
    id: 'c1',
    title: 'Kubernetes deployment notes',
    pinned: false,
    updated: 100,
    messages: [
      { role: 'user', content: 'How do I roll out a Docker image with zero downtime?' },
      { role: 'assistant', content: 'Use kubectl rollout status deployment/api and watch the pods.' },
    ],
  },
  c2: {
    id: 'c2',
    title: 'Kyoto trip',
    pinned: true,
    updated: 50,
    messages: [
      { role: 'user', content: 'Where should I eat ramen in Kyoto?' },
      { role: 'assistant', content: 'Try a small counter shop near Nishiki Market.' },
    ],
  },
  c3: {
    id: 'c3',
    title: 'Debugging search indexing',
    pinned: false,
    updated: 200,
    messages: [
      { role: 'user', content: 'PostgreSQL full-text search is returning stale rows.' },
      { role: 'assistant', content: 'Reindex the table after the search config change.' },
    ],
  },
};

describe('normalizeQuery', () => {
  it('trims and lowercases, tolerating null', () => {
    expect(normalizeQuery('  DoCkEr ')).toBe('docker');
    expect(normalizeQuery(null)).toBe('');
    expect(normalizeQuery(undefined)).toBe('');
  });
});

describe('highlightParts', () => {
  it('marks case-insensitive matches and preserves original casing', () => {
    expect(highlightParts('Roll out a Docker image', 'docker')).toEqual([
      { text: 'Roll out a ', match: false },
      { text: 'Docker', match: true },
      { text: ' image', match: false },
    ]);
  });

  it('highlights every occurrence', () => {
    expect(highlightParts('search the search index', 'SEARCH')).toEqual([
      { text: 'search', match: true },
      { text: ' the ', match: false },
      { text: 'search', match: true },
      { text: ' index', match: false },
    ]);
  });

  it('treats regex characters in the query literally', () => {
    expect(highlightParts('C++ and C++20', 'c++')).toEqual([
      { text: 'C++', match: true },
      { text: ' and ', match: false },
      { text: 'C++', match: true },
      { text: '20', match: false },
    ]);
  });

  it('returns one non-match part for an empty query or no match', () => {
    expect(highlightParts('hello', '')).toEqual([{ text: 'hello', match: false }]);
    expect(highlightParts('hello', 'zzz')).toEqual([{ text: 'hello', match: false }]);
  });
});

describe('buildSnippet', () => {
  it('collapses whitespace and centers on the match with ellipses', () => {
    const text = 'alpha '.repeat(20) + '\n  beta   target phrase here ' + 'omega '.repeat(40);
    const snippet = buildSnippet(text, 'TARGET');
    expect(snippet).toContain('target phrase here');
    expect(snippet.startsWith('…')).toBe(true);
    expect(snippet.endsWith('…')).toBe(true);
    expect(snippet).not.toContain('\n');
    expect(snippet.length).toBeLessThan(200);
  });

  it('does not add ellipses when the whole text fits', () => {
    expect(buildSnippet('short target text', 'target')).toBe('short target text');
  });

  it('returns null when the query is missing or not found', () => {
    expect(buildSnippet('anything', '')).toBeNull();
    expect(buildSnippet('anything', 'missing')).toBeNull();
  });
});

describe('searchConversations', () => {
  it('sorts pinned first, then most recently updated, when the query is empty', () => {
    const res = searchConversations(store, '   ');
    expect(res.map((r) => r.id)).toEqual(['c2', 'c3', 'c1']);
    expect(res.every((r) => r.messageIndex === -1 && r.snippet === null && !r.titleMatch)).toBe(true);
  });

  it('matches message text case-insensitively and points at the first matching message', () => {
    const res = searchConversations(store, 'POSTGRESQL');
    expect(res).toHaveLength(1);
    expect(res[0].id).toBe('c3');
    expect(res[0].titleMatch).toBe(false);
    expect(res[0].messageIndex).toBe(0);
    expect(res[0].snippet).toContain('PostgreSQL full-text search');
  });

  it('matches titles and also reports a message match when both exist', () => {
    const res = searchConversations(store, 'search');
    expect(res.map((r) => r.id)).toEqual(['c3']);
    expect(res[0].titleMatch).toBe(true);
    expect(res[0].messageIndex).toBe(0);
    expect(res[0].snippet).toContain('full-text search');
  });

  it('finds a later message (index 1) when the first message does not match', () => {
    const res = searchConversations(store, 'kubectl');
    expect(res).toHaveLength(1);
    expect(res[0].id).toBe('c1');
    expect(res[0].messageIndex).toBe(1);
    expect(res[0].snippet).toContain('kubectl rollout status');
  });

  it('matches a title-only hit with no message index or snippet', () => {
    const res = searchConversations(store, 'kubernetes');
    expect(res).toHaveLength(1);
    expect(res[0].id).toBe('c1');
    expect(res[0].titleMatch).toBe(true);
    expect(res[0].messageIndex).toBe(-1);
    expect(res[0].snippet).toBeNull();
  });

  it('returns nothing for a miss and tolerates missing messages', () => {
    expect(searchConversations(store, 'no-such-term-anywhere')).toEqual([]);
    const sparse = { x: { id: 'x', title: 'Plain', updated: 1 } };
    expect(searchConversations(sparse, 'plain').map((r) => r.id)).toEqual(['x']);
  });
});
