// Unit tests for the pure helpers in public/js/feat-attachments.js (resize
// math, file classification, fenced text-file blocks, outbound content parts).
import { describe, it, expect } from 'vitest';
import '../public/js/feat-attachments.js';

const {
  computeResize, classifyFile, buildFencedBlock, buildOutboundContent, dataUrlBytes,
  MAX_IMAGE_SIDE, IMAGE_QUALITY, THUMB_SIDE, MAX_FILE_BYTES, isVisionModelSlug,
} = globalThis.FeatAttachments;

describe('constants', () => {
  it('uses the agreed limits', () => {
    expect(MAX_IMAGE_SIDE).toBe(1568);
    expect(IMAGE_QUALITY).toBe(0.85);
    expect(THUMB_SIDE).toBe(200);
    expect(MAX_FILE_BYTES).toBe(200 * 1024);
  });
});

describe('computeResize', () => {
  it('downscales landscape images to a 1568px longest side', () => {
    expect(computeResize(4000, 3000)).toEqual({ width: 1568, height: 1176, scale: 1568 / 4000 });
  });

  it('downscales portrait images by the longest side', () => {
    const out = computeResize(1000, 4000);
    expect(out.width).toBe(392);
    expect(out.height).toBe(1568);
  });

  it('leaves smaller images untouched (never upscales)', () => {
    expect(computeResize(800, 600)).toEqual({ width: 800, height: 600, scale: 1 });
    expect(computeResize(1568, 1568)).toEqual({ width: 1568, height: 1568, scale: 1 });
  });

  it('supports the 200px thumbnail size', () => {
    expect(computeResize(4000, 3000, 200)).toEqual({ width: 200, height: 150, scale: 0.05 });
    expect(computeResize(300, 600, 200)).toEqual({ width: 100, height: 200, scale: 200 / 600 });
  });

  it('never rounds a dimension to zero and tolerates bad input', () => {
    expect(computeResize(10000, 1)).toEqual({ width: 1568, height: 1, scale: 1568 / 10000 });
    expect(computeResize(0, 100)).toEqual({ width: 0, height: 0, scale: 1 });
    expect(computeResize('bad', null)).toEqual({ width: 0, height: 0, scale: 1 });
  });
});

describe('classifyFile', () => {
  it('accepts raster image mimes and extensions', () => {
    expect(classifyFile('photo.png', 'image/png')).toBe('image');
    expect(classifyFile('photo.JPG', 'image/jpeg')).toBe('image');
    expect(classifyFile('pic.webp', '')).toBe('image');
    expect(classifyFile('anim.gif', 'image/gif')).toBe('image');
  });

  it('accepts text-like documents and code', () => {
    for (const [name, mime] of [
      ['notes.txt', 'text/plain'],
      ['README.md', ''],
      ['data.csv', 'text/csv'],
      ['config.json', 'application/json'],
      ['app.js', 'text/javascript'],
      ['main.py', ''],
      ['query.sql', ''],
      ['page.html', 'text/html'],
    ]) {
      expect(classifyFile(name, mime)).toBe('text');
    }
  });

  it('rejects unsupported and executable-ish types', () => {
    expect(classifyFile('archive.zip', 'application/zip')).toBe('unsupported');
    expect(classifyFile('tool.exe', 'application/octet-stream')).toBe('unsupported');
    // SVG is read as text source (never uploaded as an image).
    expect(classifyFile('vector.svg', 'image/svg+xml')).toBe('text');
    expect(classifyFile('', '')).toBe('unsupported');
  });
});

describe('buildFencedBlock', () => {
  it('includes the filename, language and content', () => {
    const block = buildFencedBlock('notes.txt', 'hello\nworld');
    expect(block).toContain('File: notes.txt');
    expect(block).toContain('```text');
    expect(block).toContain('hello\nworld');
    expect(block.endsWith('```')).toBe(true);
  });

  it('uses a longer fence when the content contains backticks', () => {
    const block = buildFencedBlock('snippet.md', '```js\nconst x = 1;\n```');
    expect(block).toContain('````markdown');
    expect(block.endsWith('````')).toBe(true);
  });

  it('normalizes CRLF and handles empty content', () => {
    expect(buildFencedBlock('a.json', '{\r\n}')).toContain('File: a.json\n```json\n{\n}');
    const empty = buildFencedBlock('empty.txt', '');
    expect(empty.endsWith('```')).toBe(true);
  });
});

describe('buildOutboundContent', () => {
  const image = { kind: 'image', name: 'cat.png', dataUrl: 'data:image/webp;base64,AAAA' };

  it('includes text files as fenced blocks in the message text', () => {
    const out = buildOutboundContent('Summarize this', [{ kind: 'text', name: 'notes.md', text: '# Title\nBody' }]);
    expect(out.parts).toBeNull();
    expect(out.displayText).toBe('Summarize this');
    expect(out.content).toContain('Summarize this');
    expect(out.content).toContain('File: notes.md');
    expect(out.content).toContain('# Title\nBody');
  });

  it('builds OpenAI content parts with image_url data URLs', () => {
    const out = buildOutboundContent('What is this?', [image]);
    expect(out.parts).toEqual([
      { type: 'text', text: 'What is this?' },
      { type: 'image_url', image_url: { url: image.dataUrl } },
    ]);
    expect(out.displayText).toBe('What is this?');
    expect(out.content).toBe('What is this?');
  });

  it('combines text files and images in one content-parts array', () => {
    const out = buildOutboundContent('Compare', [
      { kind: 'text', name: 'data.csv', text: 'a,b\n1,2' },
      image,
    ]);
    expect(out.parts).toHaveLength(2);
    expect(out.parts[0].type).toBe('text');
    expect(out.parts[0].text).toContain('File: data.csv');
    expect(out.parts[1]).toEqual({ type: 'image_url', image_url: { url: image.dataUrl } });
  });

  it('gives image-only messages a readable fallback text', () => {
    const out = buildOutboundContent('   ', [image]);
    expect(out.parts[0]).toEqual({ type: 'text', text: 'Attached image: cat.png' });
    expect(out.displayText).toBe('');
  });

  it('returns a plain string message when there are no attachments', () => {
    const out = buildOutboundContent(' just text ', []);
    expect(out).toEqual({ content: 'just text', parts: null, displayText: 'just text' });
  });
});

describe('dataUrlBytes & vision fallback', () => {
  it('estimates decoded bytes from a data URL', () => {
    expect(dataUrlBytes('data:image/png;base64,AAAA')).toBe(3);
    expect(dataUrlBytes('data:image/png;base64,AAA=')).toBe(2);
    expect(dataUrlBytes('not-a-data-url')).toBe(0);
  });

  it('defaults smart to vision and fast to text-only', () => {
    expect(isVisionModelSlug('smart')).toBe(true);
    expect(isVisionModelSlug('fast')).toBe(false);
  });
});
