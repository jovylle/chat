// Unit tests for the pure logic in public/js/feat-voice-mode.js (item 3.4):
// markdown-to-speakable text, sentence chunking, the state machine and the
// preferred-voice picker. The DOM init is skipped under Node.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/js/feat-voice-mode.js', import.meta.url), 'utf8');
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(source, sandbox);

const {
  STATES,
  SILENCE_TIMEOUT_MS,
  LISTEN_TIMEOUT_MS,
  SPEECH_CHUNK_MAX,
  markdownToSpeakable,
  chunkForSpeech,
  transition,
  pickPreferredVoice,
  recognitionErrorMessage,
} = sandbox.FeatVoiceMode;

describe('constants', () => {
  it('uses the 1.2s silence and 8s idle timeouts', () => {
    expect(SILENCE_TIMEOUT_MS).toBe(1200);
    expect(LISTEN_TIMEOUT_MS).toBe(8000);
    expect(SPEECH_CHUNK_MAX).toBe(200);
    expect(STATES).toEqual(['closed', 'listening', 'thinking', 'speaking', 'muted']);
  });
});

describe('markdownToSpeakable', () => {
  it('returns an empty string for empty or non-string input', () => {
    expect(markdownToSpeakable('')).toBe('');
    expect(markdownToSpeakable('   \n ')).toBe('');
    expect(markdownToSpeakable(null)).toBe('');
    expect(markdownToSpeakable(undefined)).toBe('');
  });

  it('strips emphasis, headings, lists and quotes', () => {
    const md = '# Title\n\n**Bold** and *italic* and ~~old~~\n\n- first item\n- second item\n1. numbered\n> quoted';
    expect(markdownToSpeakable(md)).toBe('Title\n\nBold and italic and old\nfirst item\nsecond item\nnumbered\nquoted'.replace(/\n\n/g, '\n'));
  });

  it('replaces fenced code blocks with "code block" and keeps inline code text', () => {
    const md = 'Run this:\n```js\nconst secret = 1;\nconsole.log(secret);\n```\nThen use `npm test`.\n~~~\nplain fence\n~~~';
    const out = markdownToSpeakable(md);
    expect(out).toContain('code block');
    expect(out).not.toContain('const secret');
    expect(out).not.toContain('plain fence');
    expect(out).toContain('Then use npm test.');
    expect(out.match(/code block/g)).toHaveLength(2);
  });

  it('keeps link text and image alt text, drops URLs and HTML tags', () => {
    const md = 'See [the docs](https://example.com/a?b=1) and ![a chart](https://example.com/x.png) <b>now</b> or <https://example.com>';
    const out = markdownToSpeakable(md);
    expect(out).toBe('See the docs and a chart now or');
    expect(out).not.toContain('https://');
    expect(out).not.toContain('<b>');
  });

  it('skips math (display, inline and LaTeX delimiters)', () => {
    const md = 'Energy is $$E = mc^2$$ and inline $x^2 + y^2 = z^2$ plus \\(a + b\\) and \\[c\\]. Done.';
    const out = markdownToSpeakable(md);
    expect(out).toBe('Energy is and inline plus and . Done.');
    expect(out).not.toMatch(/[\\^$]/);
  });

  it('does not treat plain currency as math', () => {
    expect(markdownToSpeakable('It costs $5 and the other is $10.')).toBe('It costs $5 and the other is $10.');
  });

  it('strips table pipes/separator rows and keeps snake_case words', () => {
    const md = '| Name | Value |\n|---|---|\n| snake_case_name | 42 |';
    expect(markdownToSpeakable(md)).toBe('Name Value\nsnake_case_name 42');
  });
});

describe('chunkForSpeech', () => {
  it('returns an empty array for empty text', () => {
    expect(chunkForSpeech('')).toEqual([]);
    expect(chunkForSpeech('   ')).toEqual([]);
    expect(chunkForSpeech(null)).toEqual([]);
  });

  it('keeps short text as one chunk and collapses whitespace', () => {
    expect(chunkForSpeech('Hello   world.\nHow are you?')).toEqual(['Hello world. How are you?']);
  });

  it('splits long text by sentence and keeps every chunk within the limit', () => {
    const sentence = 'This is a reasonably long sentence that carries enough words. ';
    const text = sentence.repeat(12).trim();
    const chunks = chunkForSpeech(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(SPEECH_CHUNK_MAX);
      expect(chunk.length).toBeGreaterThan(0);
    }
    expect(chunks.join(' ').replace(/\s+/g, ' ')).toBe(text.replace(/\s+/g, ' '));
  });

  it('splits a single over-long sentence at word boundaries', () => {
    const text = 'word '.repeat(120).trim();
    const chunks = chunkForSpeech(text, 60);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(60);
      expect(chunk.startsWith(' ')).toBe(false);
    }
    expect(chunks.join(' ')).toBe(text);
  });

  it('hard-cuts a word longer than the limit', () => {
    const chunks = chunkForSpeech('a'.repeat(50), 20);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(20);
    expect(chunks.join('')).toBe('a'.repeat(50));
  });

  it('handles punctuation-only text without looping', () => {
    expect(chunkForSpeech('!!!')).toEqual(['!!!']);
  });
});

describe('transition state machine', () => {
  it('follows the full conversation loop', () => {
    let s = 'closed';
    s = transition(s, 'open');
    expect(s).toBe('listening');
    s = transition(s, 'final');
    expect(s).toBe('thinking');
    s = transition(s, 'reply');
    expect(s).toBe('speaking');
    s = transition(s, 'speak-end');
    expect(s).toBe('listening');
    s = transition(s, 'close');
    expect(s).toBe('closed');
  });

  it('ignores events that do not apply to the current state', () => {
    expect(transition('closed', 'final')).toBe('closed');
    expect(transition('closed', 'speak-end')).toBe('closed');
    expect(transition('listening', 'reply')).toBe('listening');
    expect(transition('thinking', 'speak-end')).toBe('thinking');
    expect(transition('speaking', 'final')).toBe('speaking');
    expect(transition('listening', 'open')).toBe('listening');
    expect(transition('listening', 'bogus')).toBe('listening');
  });

  it('closes on timeout only while listening', () => {
    expect(transition('listening', 'timeout')).toBe('closed');
    expect(transition('thinking', 'timeout')).toBe('thinking');
    expect(transition('speaking', 'timeout')).toBe('speaking');
  });

  it('mutes and unmutes from listening', () => {
    expect(transition('listening', 'mute')).toBe('muted');
    expect(transition('muted', 'unmute')).toBe('listening');
    expect(transition('thinking', 'mute')).toBe('thinking');
    expect(transition('muted', 'mute')).toBe('muted');
  });

  it('barge-in stops speaking and listens again', () => {
    expect(transition('speaking', 'barge-in')).toBe('listening');
    expect(transition('listening', 'barge-in')).toBe('listening');
  });

  it('returns to muted after speech when the mic is muted', () => {
    expect(transition('speaking', 'speak-end', true)).toBe('muted');
    expect(transition('speaking', 'barge-in', true)).toBe('muted');
    expect(transition('speaking', 'speak-end', false)).toBe('listening');
  });

  it('close works from every open state', () => {
    for (const s of ['listening', 'thinking', 'speaking', 'muted']) {
      expect(transition(s, 'close')).toBe('closed');
    }
  });
});

describe('pickPreferredVoice', () => {
  const voices = [
    { name: 'French', lang: 'fr-FR', voiceURI: 'fr' },
    { name: 'English UK', lang: 'en-GB', voiceURI: 'en-gb' },
    { name: 'English US', lang: 'en-US', voiceURI: 'en-us' },
  ];

  it('prefers an exact language match', () => {
    expect(pickPreferredVoice(voices, 'en-US').name).toBe('English US');
  });

  it('falls back to the primary language subtag', () => {
    expect(pickPreferredVoice(voices, 'en-AU').name).toBe('English UK');
  });

  it('falls back to the first voice when nothing matches', () => {
    expect(pickPreferredVoice(voices, 'ja-JP').name).toBe('French');
  });

  it('returns null for an empty list', () => {
    expect(pickPreferredVoice([], 'en-US')).toBeNull();
    expect(pickPreferredVoice(null, 'en-US')).toBeNull();
  });
});

describe('recognitionErrorMessage', () => {
  it('maps permission denial to a toast message', () => {
    expect(recognitionErrorMessage('not-allowed')).toMatch(/denied/i);
    expect(recognitionErrorMessage('service-not-allowed')).toMatch(/denied/i);
  });

  it('silences expected errors and covers unknown codes', () => {
    expect(recognitionErrorMessage('aborted')).toBeNull();
    expect(recognitionErrorMessage('no-speech')).toBeNull();
    expect(recognitionErrorMessage('network')).toBeTruthy();
    expect(recognitionErrorMessage('weird')).toBeTruthy();
  });
});
