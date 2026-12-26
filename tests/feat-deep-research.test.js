// Unit tests for the pure logic in public/js/feat-deep-research.js (item 3.5):
// command parsing, SSE frame/event parsing, source sanitizing and the progress
// checklist reducer/view. The file is a classic browser script, so load it in
// a vm context with the globals its helpers use.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/js/feat-deep-research.js', import.meta.url), 'utf8');
const sandbox = { URL };
vm.createContext(sandbox);
vm.runInContext(source, sandbox);
const {
  MAX_RESEARCH_SOURCES, MAX_READ_PAGES, MAX_TITLE_CHARS,
  parseResearchCommand, parseSseChunk, parseResearchEvent, sanitizeSources,
  domainOf, createInitialState, applyResearchEvent, progressView,
} = sandbox.FeatDeepResearch;

describe('constants', () => {
  it('matches the Worker limits (12 sources, 6 pages, 120-char titles)', () => {
    expect(MAX_RESEARCH_SOURCES).toBe(12);
    expect(MAX_READ_PAGES).toBe(6);
    expect(MAX_TITLE_CHARS).toBe(120);
  });
});

describe('parseResearchCommand', () => {
  it('parses /research <question> (case-insensitive, leading whitespace ok)', () => {
    expect(parseResearchCommand('/research best laptops 2026')).toEqual({ matched: true, question: 'best laptops 2026' });
    expect(parseResearchCommand('   /RESEARCH   spaced   out  ')).toEqual({ matched: true, question: 'spaced out' });
    expect(parseResearchCommand('/research\tq')).toEqual({ matched: true, question: 'q' });
    expect(parseResearchCommand('/research\nline one\nline two')).toEqual({ matched: true, question: 'line one line two' });
  });

  it('matches /research with no question so the caller can show a hint', () => {
    expect(parseResearchCommand('/research')).toEqual({ matched: true, question: '' });
    expect(parseResearchCommand('  /research   ')).toEqual({ matched: true, question: '' });
  });

  it('leaves normal messages alone', () => {
    for (const text of ['/researchfoo', 'hello /research', 'research this', '', null, undefined, 42]) {
      expect(parseResearchCommand(text).matched).toBe(false);
    }
  });
});

describe('parseSseChunk', () => {
  it('splits complete data frames and keeps the leftover tail', () => {
    const out = parseSseChunk('data: {"type":"plan"}\n\ndata: {"type":"done"}\n\ndata: {"ty');
    expect(out.frames).toEqual(['{"type":"plan"}', '{"type":"done"}']);
    expect(out.rest).toBe('data: {"ty');
    const next = parseSseChunk(out.rest + 'pe":"token","delta":"hi"}\n\n');
    expect(next.frames).toEqual(['{"type":"token","delta":"hi"}']);
    expect(next.rest).toBe('');
  });

  it('handles CRLF, multi-line data and ignores comments/event lines', () => {
    const out = parseSseChunk(': keep-alive\r\nevent: message\r\ndata: line1\r\ndata: line2\r\n\r\ndata: x\r\n\r\n');
    expect(out.frames).toEqual(['line1\nline2', 'x']);
    expect(out.rest).toBe('');
  });

  it('returns no frames for null/partial input', () => {
    expect(parseSseChunk(null)).toEqual({ frames: [], rest: '' });
    expect(parseSseChunk('data: x\n').frames).toEqual([]);
  });
});

describe('sanitizeSources', () => {
  it('keeps http(s) only, dedupes, caps at 12 and cleans titles', () => {
    const input = [];
    for (let i = 0; i < 15; i++) input.push({ title: `  Title   ${i} `, url: `https://s${i}.example/page` });
    input.push({ title: 'dup', url: 'https://s0.example/page' });
    input.push({ title: 'bad', url: 'javascript:alert(1)' });
    input.push({ title: 'bad2', url: 'ftp://x.example/' });
    input.push({ title: 'x'.repeat(300), url: 'https://long.example/' });
    input.push({ title: '', url: 'https://www.no-title.example/a' });
    const out = sanitizeSources(input);
    expect(out).toHaveLength(MAX_RESEARCH_SOURCES);
    expect(new Set(out.map((s) => s.url)).size).toBe(MAX_RESEARCH_SOURCES);
    expect(out[0]).toEqual({ title: 'Title 0', url: 'https://s0.example/page' });
  });
});

describe('parseResearchEvent', () => {
  it('parses each known event and drops bad shapes', () => {
    expect(parseResearchEvent('{"type":"plan","queries":[" a ","b","",7]}')).toEqual({ type: 'plan', queries: ['a', 'b'] });
    expect(parseResearchEvent('{"type":"search","queries":3,"sources":7}')).toEqual({ type: 'search', queries: 3, sources: 7 });
    expect(parseResearchEvent('{"type":"search"}')).toEqual({ type: 'search', queries: 0, sources: 0 });
    expect(parseResearchEvent('{"type":"read","url":"https://a.test/","ok":true,"chars":42,"extra":1}'))
      .toEqual({ type: 'read', url: 'https://a.test/', ok: true, chars: 42 });
    expect(parseResearchEvent('{"type":"read","url":"https://a.test/","ok":"yes"}'))
      .toEqual({ type: 'read', url: 'https://a.test/', ok: false, chars: 0 });
    expect(parseResearchEvent('{"type":"token","delta":"Hi "}')).toEqual({ type: 'token', delta: 'Hi ' });
    expect(parseResearchEvent('{"type":"token"}')).toEqual({ type: 'token', delta: '' });
    const src = parseResearchEvent('{"type":"sources","sources":[{"title":"A","url":"https://a.test/"},{"title":"B","url":"javascript:x"}]}');
    expect(src).toEqual({ type: 'sources', sources: [{ title: 'A', url: 'https://a.test/' }] });
    expect(parseResearchEvent('{"type":"done"}')).toEqual({ type: 'done' });
    expect(parseResearchEvent('{"type":"error","message":"nope"}')).toEqual({ type: 'error', message: 'nope' });
    expect(parseResearchEvent('{"type":"error"}')).toEqual({ type: 'error', message: 'Deep research failed.' });
  });

  it('returns null for unknown types, bad JSON or non-objects', () => {
    expect(parseResearchEvent('{"type":"mystery"}')).toBeNull();
    expect(parseResearchEvent('not json')).toBeNull();
    expect(parseResearchEvent('')).toBeNull();
    expect(parseResearchEvent(null)).toBeNull();
    expect(parseResearchEvent('[]')).toBeNull();
    expect(parseResearchEvent('{"no":"type"}')).toBeNull();
  });
});

describe('applyResearchEvent + progressView', () => {
  function labels(view) {
    return view.steps.map((s) => [s.key, s.status, s.label]);
  }

  it('walks the checklist from Planning to done', () => {
    let state = createInitialState();
    expect(labels(progressView(state))).toEqual([
      ['plan', 'active', 'Planning'],
      ['search', 'pending', 'Searching'],
      ['read', 'pending', 'Reading pages'],
      ['write', 'pending', 'Writing report'],
    ]);

    state = applyResearchEvent(state, { type: 'plan', queries: ['a', 'b', 'c'] });
    expect(labels(progressView(state))).toEqual([
      ['plan', 'done', 'Planning'],
      ['search', 'active', 'Searching 3 queries'],
      ['read', 'pending', 'Reading pages'],
      ['write', 'pending', 'Writing report'],
    ]);

    state = applyResearchEvent(state, { type: 'search', queries: 3, sources: 5 });
    expect(labels(progressView(state))).toEqual([
      ['plan', 'done', 'Planning'],
      ['search', 'done', 'Searching 3 queries'],
      ['read', 'active', 'Reading 5 pages'],
      ['write', 'pending', 'Writing report'],
    ]);

    state = applyResearchEvent(state, { type: 'read', url: 'https://a.test/', ok: true, chars: 10 });
    state = applyResearchEvent(state, { type: 'read', url: 'https://b.test/', ok: false, chars: 0 });
    expect(progressView(state).steps[2]).toEqual({ key: 'read', status: 'active', label: 'Reading 2 of 5 pages' });

    for (let i = 0; i < 3; i++) state = applyResearchEvent(state, { type: 'read', url: 'https://c.test/', ok: true, chars: 5 });
    expect(progressView(state).steps[2]).toEqual({ key: 'read', status: 'done', label: 'Reading 4 of 5 pages' });

    state = applyResearchEvent(state, { type: 'sources', sources: [] });
    state = applyResearchEvent(state, { type: 'token', delta: '## Summary' });
    expect(progressView(state).steps[3]).toEqual({ key: 'write', status: 'active', label: 'Writing report' });

    state = applyResearchEvent(state, { type: 'token', delta: ' more' });
    state = applyResearchEvent(state, { type: 'done' });
    const view = progressView(state);
    expect(view.steps[3]).toEqual({ key: 'write', status: 'done', label: 'Writing report' });
    expect(view.summary).toBe('Deep research · 3 queries · 5 sources · 4 of 5 pages read');
    expect(state.writing).toBe(false);
  });

  it('marks zero-source runs as skipped and errors on the active step', () => {
    let state = applyResearchEvent(createInitialState(), { type: 'plan', queries: ['a'] });
    state = applyResearchEvent(state, { type: 'search', queries: 1, sources: 0 });
    expect(progressView(state).steps[2]).toEqual({ key: 'read', status: 'skipped', label: 'Reading pages' });
    state = applyResearchEvent(state, { type: 'token', delta: 'x' });
    state = applyResearchEvent(state, { type: 'error', message: 'The report was cut off.' });
    expect(progressView(state).steps[3]).toEqual({ key: 'write', status: 'failed', label: 'Writing report' });

    let failedPlan = applyResearchEvent(createInitialState(), { type: 'error', message: 'boom' });
    expect(progressView(failedPlan).steps[0].status).toBe('failed');
    expect(progressView(failedPlan).steps[1].status).toBe('pending');

    let failedRead = applyResearchEvent(createInitialState(), { type: 'plan', queries: ['a', 'b'] });
    failedRead = applyResearchEvent(failedRead, { type: 'search', queries: 2, sources: 4 });
    failedRead = applyResearchEvent(failedRead, { type: 'error', message: 'timeout' });
    expect(progressView(failedRead).steps[2].status).toBe('failed');
    expect(progressView(failedRead).steps[3].status).toBe('pending');
  });

  it('handles events with the real server shape end-to-end', () => {
    const events = parseSseChunk(
      'data: {"type":"plan","queries":["q1","q2"]}\n\n' +
      'data: {"type":"search","queries":2,"sources":2}\n\n' +
      'data: {"type":"read","url":"https://a.test/","ok":true,"chars":100}\n\n' +
      'data: {"type":"read","url":"https://b.test/","ok":false,"chars":0}\n\n' +
      'data: {"type":"sources","sources":[{"title":"A","url":"https://a.test/"},{"title":"B","url":"https://b.test/"}]}\n\n' +
      'data: {"type":"token","delta":"## Summary\\n\\nHi [1]."}\n\n' +
      'data: {"type":"done"}\n\n'
    ).frames.map(parseResearchEvent);
    let state = createInitialState();
    for (const ev of events) state = applyResearchEvent(state, ev);
    expect(state.done).toBe(true);
    expect(state.error).toBeNull();
    expect(state.reads).toEqual({ done: 2, ok: 1, failed: 1, total: 2 });
    expect(progressView(state).summary).toBe('Deep research · 2 queries · 2 sources · 1 of 2 pages read');
  });
});

describe('domainOf', () => {
  it('strips www and tolerates invalid URLs', () => {
    expect(domainOf('https://www.example.com/a')).toBe('example.com');
    expect(domainOf('nope')).toBe('');
  });
});
