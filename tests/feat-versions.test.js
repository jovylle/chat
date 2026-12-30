// Unit tests for the pure version-state logic in public/js/feat-versions.js.
// Classic browser script loaded in a bare vm context (no DOM) so only the
// exported pure helpers run.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/js/feat-versions.js', import.meta.url), 'utf8');
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(source, sandbox);
const {
  getVersions, versionCount, activeVersion, activeContent,
  addVersion, setActiveVersion, historyPayload, planRegenerate,
  mergeServerMessage, mergeSyncedMessages,
} = sandbox.FeatVersions;

describe('backward compatibility', () => {
  it('treats a stored message without versions as a single version', () => {
    const msg = { role: 'assistant', content: 'only reply' };
    expect(getVersions(msg)).toEqual(['only reply']);
    expect(versionCount(msg)).toBe(1);
    expect(activeVersion(msg)).toBe(0);
    expect(activeContent(msg)).toBe('only reply');
  });

  it('handles missing/invalid input safely', () => {
    expect(getVersions(null)).toEqual([]);
    expect(versionCount({})).toBe(0);
    expect(activeVersion({})).toBe(0);
    expect(activeContent(null)).toBe('');
  });

  it('clamps an out-of-range activeVersion', () => {
    const msg = { role: 'assistant', content: 'a', versions: ['a', 'b'], activeVersion: 9 };
    expect(activeVersion(msg)).toBe(1);
    expect(activeContent(msg)).toBe('b');
  });
});

describe('addVersion', () => {
  it('seeds the list from the existing content on first regenerate', () => {
    const msg = { role: 'assistant', content: 'first' };
    expect(addVersion(msg, 'second')).toBe(1);
    expect(msg.versions).toEqual(['first', 'second']);
    expect(msg.activeVersion).toBe(1);
    expect(msg.content).toBe('second');
  });

  it('appends further regenerated replies and makes them active', () => {
    const msg = { role: 'assistant', content: 'first' };
    addVersion(msg, 'second');
    addVersion(msg, 'third');
    expect(msg.versions).toEqual(['first', 'second', 'third']);
    expect(msg.activeVersion).toBe(2);
    expect(msg.content).toBe('third');
  });

  it('ignores non-string content', () => {
    const msg = { role: 'assistant', content: 'first' };
    expect(addVersion(msg, null)).toBe(-1);
    expect(getVersions(msg)).toEqual(['first']);
  });
});

describe('setActiveVersion', () => {
  it('switches the active version and keeps content in sync', () => {
    const msg = { role: 'assistant', content: 'first' };
    addVersion(msg, 'second');
    addVersion(msg, 'third');
    expect(setActiveVersion(msg, 0)).toBe(true);
    expect(msg.activeVersion).toBe(0);
    expect(msg.content).toBe('first');
    expect(setActiveVersion(msg, 2)).toBe(true);
    expect(activeContent(msg)).toBe('third');
  });

  it('clamps out-of-range indexes', () => {
    const msg = { role: 'assistant', content: 'first' };
    addVersion(msg, 'second');
    expect(setActiveVersion(msg, 0)).toBe(true);
    expect(setActiveVersion(msg, 99)).toBe(true);
    expect(msg.activeVersion).toBe(1);
    expect(setActiveVersion(msg, -5)).toBe(true);
    expect(msg.activeVersion).toBe(0);
    expect(msg.content).toBe('first');
  });

  it('returns false when active version did not change', () => {
    const msg = { role: 'assistant', content: 'first' };
    addVersion(msg, 'second');
    expect(setActiveVersion(msg, 1)).toBe(false);
  });

  it('does nothing for single-version messages', () => {
    const msg = { role: 'assistant', content: 'only' };
    expect(setActiveVersion(msg, 1)).toBe(false);
    expect(msg.versions).toBeUndefined();
    expect(msg.content).toBe('only');
  });
});

describe('historyPayload', () => {
  it('strips version fields so the API only sees role and content', () => {
    const messages = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'second', versions: ['first', 'second'], activeVersion: 1 },
    ];
    expect(historyPayload(messages)).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'second' },
    ]);
    expect(Object.keys(historyPayload(messages)[1]).sort()).toEqual(['content', 'role']);
  });
});

describe('planRegenerate', () => {
  const thread = [
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'r1', versions: ['r0', 'r1'], activeVersion: 1 },
    { role: 'user', content: 'second' },
    { role: 'assistant', content: 'r2' },
  ];

  it('keeps history before the paired user message and truncates server-side', () => {
    expect(planRegenerate(thread, 3)).toEqual({
      editIndex: 2,
      history: [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'r1' },
      ],
      laterCount: 0,
    });
    expect(planRegenerate(thread, 1)).toEqual({
      editIndex: 0,
      history: [],
      laterCount: 2,
    });
  });

  it('returns null for non-assistant or unpaired indexes', () => {
    expect(planRegenerate(thread, 0)).toBeNull();
    expect(planRegenerate(thread, 99)).toBeNull();
    expect(planRegenerate([{ role: 'assistant', content: 'orphan' }], 0)).toBeNull();
    expect(planRegenerate(null, 1)).toBeNull();
  });
});

describe('server sync merge', () => {
  it('keeps local versions and active choice when the server content matches a version', () => {
    const local = { role: 'assistant', content: 'one', versions: ['one', 'two', 'three'], activeVersion: 0 };
    const server = { role: 'assistant', content: 'three' };
    mergeServerMessage(local, server);
    expect(server.versions).toEqual(['one', 'two', 'three']);
    expect(server.activeVersion).toBe(0);
    expect(server.content).toBe('one');
  });

  it('lets the server copy win when the reply changed elsewhere', () => {
    const local = { role: 'assistant', content: 'one', versions: ['one', 'two'], activeVersion: 0 };
    const server = { role: 'assistant', content: 'different' };
    mergeServerMessage(local, server);
    expect(server.versions).toBeUndefined();
    expect(server.content).toBe('different');
  });

  it('leaves messages with a single local version untouched', () => {
    const local = { role: 'assistant', content: 'one' };
    const server = { role: 'assistant', content: 'one' };
    mergeServerMessage(local, server);
    expect(server).toEqual({ role: 'assistant', content: 'one' });
  });

  it('merges whole conversations only when lengths and roles line up', () => {
    const localConvo = {
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'b', versions: ['a', 'b'], activeVersion: 0 },
      ],
    };
    const serverMessages = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'b' },
    ];
    mergeSyncedMessages(localConvo, serverMessages);
    expect(serverMessages[1]).toEqual({
      role: 'assistant', content: 'a', versions: ['a', 'b'], activeVersion: 0,
    });

    const shorter = [{ role: 'assistant', content: 'b' }];
    expect(mergeSyncedMessages(localConvo, shorter)).toEqual([{ role: 'assistant', content: 'b' }]);
    expect(mergeSyncedMessages(null, serverMessages)).toBe(serverMessages);
  });
});
