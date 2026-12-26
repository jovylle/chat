// Units for the pure cursor/limit and error-message logic in
// public/js/feat-dictation.js. The browser init is skipped under Node.
import { describe, it, expect } from 'vitest';
import '../public/js/feat-dictation.js';

const { composeDictation, errorMessage } = globalThis.Dictation;

describe('composeDictation', () => {
  it('appends final text at the end of the existing value', () => {
    const out = composeDictation('Hello', ' world', '', '', 2000);
    expect(out.value).toBe('Hello world');
    expect(out.caret).toBe(11);
  });

  it('inserts at the cursor in the middle of the text', () => {
    const out = composeDictation('Hello', ' big', '', ' world', 2000);
    expect(out.value).toBe('Hello big world');
    expect(out.caret).toBe(9);
  });

  it('replaces a selection when the text after it is the tail', () => {
    const out = composeDictation('Hi ', 'there', '', '!', 2000);
    expect(out.value).toBe('Hi there!');
    expect(out.caret).toBe(8);
  });

  it('shows live interim text after committed finals', () => {
    const out = composeDictation('A', ' one', ' two', ' B', 2000);
    expect(out.value).toBe('A one two B');
    expect(out.caret).toBe(9);
    expect(out.inserted).toBe(' one two');
  });

  it('keeps interim replacing previous interim (not accumulating)', () => {
    // Interim is passed fresh each time, so only the latest preview shows.
    const first = composeDictation('', '', 'hel', '', 2000);
    const second = composeDictation('', '', 'hello wor', '', 2000);
    expect(first.value).toBe('hel');
    expect(second.value).toBe('hello wor');
  });

  it('never exceeds maxChars, trimming the dictated part', () => {
    const out = composeDictation('abc', 'defgh', 'ij', 'klm', 10);
    // 10 - 3 - 3 = 4 chars of room for "defghij"
    expect(out.value).toBe('abcdefgklm');
    expect(out.inserted).toBe('defg');
    expect(out.value.length).toBeLessThanOrEqual(10);
    expect(out.caret).toBe(7);
  });

  it('leaves the value unchanged when prefix + tail already fill maxChars', () => {
    const out = composeDictation('12345', 'new', '', '67890', 10);
    expect(out.value).toBe('1234567890');
    expect(out.inserted).toBe('');
    expect(out.caret).toBe(5);
  });

  it('treats missing pieces as empty strings and falls back to 2000', () => {
    const out = composeDictation(undefined, 'hi', undefined, undefined);
    expect(out.value).toBe('hi');
    expect(out.caret).toBe(2);
  });
});

describe('errorMessage', () => {
  it('maps permission errors to a denial message', () => {
    expect(errorMessage('not-allowed')).toMatch(/denied/i);
    expect(errorMessage('service-not-allowed')).toMatch(/denied/i);
  });

  it('maps no-speech, audio-capture and network errors', () => {
    expect(errorMessage('no-speech')).toMatch(/no speech/i);
    expect(errorMessage('audio-capture')).toMatch(/microphone/i);
    expect(errorMessage('network')).toMatch(/network/i);
  });

  it('silences intentional aborts and covers unknown codes', () => {
    expect(errorMessage('aborted')).toBeNull();
    expect(errorMessage('weird')).toBeTruthy();
    expect(errorMessage(undefined)).toBeTruthy();
  });
});
