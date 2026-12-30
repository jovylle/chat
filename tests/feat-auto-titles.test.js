// Units for the pure title-cleaning / request-shaping logic in
// public/js/feat-auto-titles.js (the browser part is smoke-tested separately).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/js/feat-auto-titles.js', import.meta.url), 'utf8');
const sandbox = { generateTitle: (msg) => (msg.length > 40 ? msg.slice(0, 40) + '...' : msg) };
vm.createContext(sandbox);
vm.runInContext(source, sandbox);
const {
  cleanTitle, buildTitleRequest, extractTitle, isEligible,
  TITLE_SYSTEM_PROMPT, TITLE_MAX_WORDS,
} = sandbox.FeatAutoTitles;

describe('cleanTitle', () => {
  it('strips wrapping quotes and trailing punctuation', () => {
    expect(cleanTitle('"How to Debug Undefined Returns."')).toBe('How to Debug Undefined Returns');
    expect(cleanTitle('“Trip Planning for Tokyo”')).toBe('Trip Planning for Tokyo');
    expect(cleanTitle('«Party Ideas for Kids!»')).toBe('Party Ideas for Kids');
    expect(cleanTitle("'Debugging React State?'")).toBe('Debugging React State');
    expect(cleanTitle('  Summarize   Quantum  Computing...  ')).toBe('Summarize Quantum Computing');
  });

  it('strips markdown wrappers, headings and a Title: label', () => {
    expect(cleanTitle('**Bold Title**')).toBe('Bold Title');
    expect(cleanTitle('### Heading Title')).toBe('Heading Title');
    expect(cleanTitle('Title: Fixing CORS Errors')).toBe('Fixing CORS Errors');
    expect(cleanTitle('`Inline Code Tips`')).toBe('Inline Code Tips');
  });

  it('keeps only the first non-empty line', () => {
    expect(cleanTitle('\n  First Line Title\nHere is why I chose it.')).toBe('First Line Title');
  });

  it('clamps to 6 words and 60 characters', () => {
    const long = cleanTitle('One Two Three Four Five Six Seven Eight');
    expect(long).toBe('One Two Three Four Five Six');
    expect(long.split(' ')).toHaveLength(TITLE_MAX_WORDS);
    const chars = cleanTitle('Supercalifragilisticexpialidocious Antidisestablishmentarianism Pneumonoultramicroscopicsilicovolcanoconiosis');
    expect(chars.length).toBeLessThanOrEqual(60);
  });

  it('returns empty for unusable output so callers keep the old title', () => {
    expect(cleanTitle('')).toBe('');
    expect(cleanTitle('   ')).toBe('');
    expect(cleanTitle('"...!?"')).toBe('');
    expect(cleanTitle('New Chat')).toBe('');
    expect(cleanTitle(null)).toBe('');
    expect(cleanTitle(undefined)).toBe('');
    expect(cleanTitle({})).toBe('');
  });
});

describe('buildTitleRequest', () => {
  it('asks the fast model with no history, a fixed system prompt, stream off and purpose title', () => {
    const req = buildTitleRequest('How do I fix this bug?', 'Check the return value.');
    expect(req).toEqual({
      message: 'User: How do I fix this bug?\n\nAssistant: Check the return value.',
      history: [],
      model: 'fast',
      systemPrompt: TITLE_SYSTEM_PROMPT,
      stream: false,
      purpose: 'title',
    });
    expect(TITLE_SYSTEM_PROMPT).toMatch(/3-6 word title/i);
    expect(TITLE_SYSTEM_PROMPT).toMatch(/no quotes/i);
  });

  it('clips very long messages so the title request stays small', () => {
    const req = buildTitleRequest('u'.repeat(5000), 'a'.repeat(5000));
    expect(req.message.length).toBeLessThan(1200);
    expect(req.message).toContain('User: ' + 'u'.repeat(500));
    expect(req.message).toContain('Assistant: ' + 'a'.repeat(600));
  });
});

describe('extractTitle', () => {
  it('reads and cleans choices[0].message.content', () => {
    expect(extractTitle({ choices: [{ message: { content: '"Fix the Login Bug."' } }] })).toBe('Fix the Login Bug');
  });

  it('returns empty when the shape is missing or wrong', () => {
    expect(extractTitle(null)).toBe('');
    expect(extractTitle({})).toBe('');
    expect(extractTitle({ choices: [] })).toBe('');
    expect(extractTitle({ choices: [{ message: { content: 42 } }] })).toBe('');
  });
});

describe('isEligible', () => {
  const convo = (over = {}) => ({
    title: 'Hello there, I need help',
    messages: [
      { role: 'user', content: 'Hello there, I need help' },
      { role: 'assistant', content: 'Sure!' },
    ],
    ...over,
  });

  it('accepts the first exchange while the title is still the default', () => {
    expect(isEligible(convo(), 'Hello there, I need help')).toBe(true);
  });

  it('rejects manual renames and any title that differs from the default', () => {
    expect(isEligible(convo({ titleManual: true }), 'Hello there, I need help')).toBe(false);
    expect(isEligible(convo({ title: 'My Custom Name' }), 'Hello there, I need help')).toBe(false);
  });

  it('rejects later exchanges, non-first shapes and missing data', () => {
    expect(isEligible(convo({
      messages: [
        { role: 'user', content: 'a' }, { role: 'assistant', content: 'b' },
        { role: 'user', content: 'c' }, { role: 'assistant', content: 'd' },
      ],
    }), 'Hello there, I need help')).toBe(false);
    expect(isEligible(convo({ messages: [{ role: 'assistant', content: 'x' }, { role: 'user', content: 'y' }] }), 'Hello there, I need help')).toBe(false);
    expect(isEligible(null, 'x')).toBe(false);
    expect(isEligible({}, 'x')).toBe(false);
  });
});
