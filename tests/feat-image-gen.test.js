// Unit tests for the pure helpers in public/js/feat-image-gen.js
// (/image command parsing, prompt validation, markdown/URL derivation,
// limit message formatting and sync merge).
import { describe, it, expect } from 'vitest';
import '../public/js/feat-image-gen.js';

const {
  parseImageCommand, validateImagePrompt, buildImageMarkdown, formatResetTime,
  limitErrorMessage, imageSrc, isGeneratedImageMessage, imageMetaForMessage,
  mergeSyncedMessages, MAX_PROMPT_CHARS, DAILY_LIMIT,
} = globalThis.FeatImageGen;

describe('parseImageCommand', () => {
  it('parses /image with a prompt (case-insensitive, trimmed)', () => {
    expect(parseImageCommand('/image a red fox')).toEqual({ prompt: 'a red fox' });
    expect(parseImageCommand('  /IMAGE   wide sky  ')).toEqual({ prompt: 'wide sky' });
    expect(parseImageCommand('/image\nline one\nline two')).toEqual({ prompt: 'line one\nline two' });
    expect(parseImageCommand('/image a /image b')).toEqual({ prompt: 'a /image b' });
  });

  it('returns an empty prompt for a bare /image command', () => {
    expect(parseImageCommand('/image')).toEqual({ prompt: '' });
    expect(parseImageCommand('/image    ')).toEqual({ prompt: '' });
  });

  it('leaves normal messages alone', () => {
    expect(parseImageCommand('/images are cool')).toBeNull();
    expect(parseImageCommand('hello /image cat')).toBeNull();
    expect(parseImageCommand('draw /image cat')).toBeNull();
    expect(parseImageCommand('')).toBeNull();
    expect(parseImageCommand(null)).toBeNull();
    expect(parseImageCommand(undefined)).toBeNull();
  });
});

describe('validateImagePrompt', () => {
  it('rejects empty prompts and prompts over 1000 chars', () => {
    expect(validateImagePrompt('')).toMatch(/Add a prompt/);
    expect(validateImagePrompt('   ')).toMatch(/Add a prompt/);
    expect(validateImagePrompt('x'.repeat(MAX_PROMPT_CHARS + 1))).toMatch(/1000/);
    expect(validateImagePrompt('x'.repeat(MAX_PROMPT_CHARS))).toBeNull();
    expect(validateImagePrompt('a cat')).toBeNull();
  });
});

describe('buildImageMarkdown / imageSrc', () => {
  it('builds the stored assistant markdown', () => {
    expect(buildImageMarkdown('/api/attachments/abc')).toBe('![generated image](/api/attachments/abc)');
  });

  it('resolves attachment ids and thumbnail data URLs', () => {
    expect(imageSrc({ kind: 'image', id: 'abc' })).toBe('/api/attachments/abc');
    expect(imageSrc({ kind: 'image', thumb: 'data:image/jpeg;base64,AAAA' })).toBe('data:image/jpeg;base64,AAAA');
    expect(imageSrc({ kind: 'text', id: 'abc' })).toBe('');
    expect(imageSrc(null)).toBe('');
  });
});

describe('formatResetTime / limitErrorMessage', () => {
  const now = 1_700_000_000_000;
  it('formats the remaining window in hours and minutes', () => {
    expect(formatResetTime(now + (2 * 60 + 15) * 60_000, now)).toBe('in 2h 15m');
    expect(formatResetTime(now + 45 * 60_000, now)).toBe('in 45m');
    expect(formatResetTime(now + 2 * 60 * 60_000, now)).toBe('in 2h');
    expect(formatResetTime(now + 20_000, now)).toBe('in less than a minute');
    expect(formatResetTime(now - 1, now)).toBe('soon');
    expect(formatResetTime('nope', now)).toBe('soon');
  });

  it('appends the reset countdown to the limit message', () => {
    const msg = limitErrorMessage({ error: 'Daily image limit reached (20 per 24 hours).', resetAt: now + 90 * 60_000 }, now);
    expect(msg).toBe('Daily image limit reached (20 per 24 hours). Resets in 1h 30m.');
    expect(limitErrorMessage({}, now)).toBe(`Daily image limit reached (${DAILY_LIMIT} per 24 hours).`);
    expect(DAILY_LIMIT).toBe(20);
  });
});

describe('imageMetaForMessage', () => {
  it('prefers local images metadata (attachment id + prompt)', () => {
    const msg = {
      role: 'assistant',
      content: '![generated image](/api/attachments/att1)',
      images: [{ kind: 'image', id: 'att1', name: 'generated-image-x.jpg', mime: 'image/jpeg', prompt: 'a cat' }],
    };
    const out = imageMetaForMessage(msg, { role: 'user', content: '/image a cat' });
    expect(out.src).toBe('/api/attachments/att1');
    expect(out.meta).toMatchObject({ kind: 'image', id: 'att1', prompt: 'a cat', name: 'generated-image-x.jpg' });
  });

  it('restores from server markdown + previous user message when local metadata is gone', () => {
    const out = imageMetaForMessage(
      { role: 'assistant', content: '![generated image](/api/attachments/att9)' },
      { role: 'user', content: '/image a dog' }
    );
    expect(out.src).toBe('/api/attachments/att9');
    expect(out.meta.id).toBe('att9');
    expect(out.meta.prompt).toBe('a dog');
  });

  it('handles local-only thumbnails (no R2) stored in content or images', () => {
    const dataUrl = 'data:image/jpeg;base64,AAAA';
    const a = imageMetaForMessage({
      role: 'assistant',
      content: `![generated image](${dataUrl})`,
      images: [{ kind: 'image', thumb: dataUrl, prompt: 'p' }],
    }, null);
    expect(a.src).toBe(dataUrl);
    expect(a.meta.thumb).toBe(dataUrl);
    const b = imageMetaForMessage({ role: 'assistant', content: `![generated image](${dataUrl})` }, null);
    expect(b.src).toBe(dataUrl);
  });

  it('ignores ordinary messages', () => {
    expect(imageMetaForMessage({ role: 'assistant', content: 'Hello!' }, null)).toBeNull();
    expect(imageMetaForMessage({ role: 'user', content: '/image a cat' }, null)).toBeNull();
    expect(imageMetaForMessage(null, null)).toBeNull();
  });
});

describe('isGeneratedImageMessage', () => {
  it('matches stored images metadata or generated-image markdown', () => {
    expect(isGeneratedImageMessage({ role: 'assistant', content: 'x', images: [{ id: 'a' }] })).toBe(true);
    expect(isGeneratedImageMessage({ role: 'assistant', content: '![generated image](/api/attachments/a)' })).toBe(true);
    expect(isGeneratedImageMessage({ role: 'assistant', content: '![generated image] (/x)' })).toBe(false);
    expect(isGeneratedImageMessage({ role: 'assistant', content: 'plain text' })).toBe(false);
    expect(isGeneratedImageMessage({ role: 'user', content: '![generated image](/x)' })).toBe(false);
    expect(isGeneratedImageMessage(null)).toBe(false);
  });
});

describe('mergeSyncedMessages', () => {
  const localImageMsg = {
    role: 'assistant',
    content: '![generated image](/api/attachments/new)',
    images: [{ kind: 'image', id: 'new', prompt: 'a cat' }],
  };
  const local = {
    messages: [
      { role: 'user', content: '/image a cat' },
      localImageMsg,
      { role: 'user', content: 'thanks' },
      { role: 'assistant', content: 'you are welcome' },
    ],
  };

  it('keeps the local generated-image reply at its index', () => {
    const server = [
      { role: 'user', content: '/image a cat' },
      { role: 'assistant', content: '![generated image](/api/attachments/old)' },
      { role: 'user', content: 'thanks' },
      { role: 'assistant', content: 'you are welcome' },
    ];
    const out = mergeSyncedMessages(local, server);
    expect(out[1]).toBe(localImageMsg);
    expect(out[0]).toBe(server[0]);
    expect(out[3]).toBe(server[3]);
  });

  it('leaves non-image replies and mismatched shapes alone', () => {
    const server = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ];
    expect(mergeSyncedMessages({ messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'x' }] }, server)[1].content).toBe('hello');
    expect(mergeSyncedMessages(null, server)).toBe(server);
    expect(mergeSyncedMessages(local, [])).toEqual([]);
    expect(mergeSyncedMessages(local, null)).toBeNull();
  });
});
