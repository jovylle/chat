// Units for the pure artifact logic in public/js/feat-artifacts.js: language
// detection, fence extraction, srcdoc builder / escaping and the CSP string.
// Runs in a bare vm context (no DOM) so only the exported helpers execute.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const versionsSource = readFileSync(new URL('../public/js/feat-versions.js', import.meta.url), 'utf8');
const source = readFileSync(new URL('../public/js/feat-artifacts.js', import.meta.url), 'utf8');
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(versionsSource, sandbox);
vm.runInContext(source, sandbox);
const {
  ARTIFACT_CSP, normalizeLang, artifactKind, isArtifactLang,
  extractArtifacts, resolveVersions, buildSrcdoc, cspMeta, escapeAttr,
} = sandbox.FeatArtifacts;

describe('artifact language detection', () => {
  it('accepts html, svg and markdown (with common spellings)', () => {
    expect(isArtifactLang('html')).toBe(true);
    expect(isArtifactLang('HTML')).toBe(true);
    expect(isArtifactLang('language-html')).toBe(true);
    expect(isArtifactLang('svg')).toBe(true);
    expect(isArtifactLang('markdown')).toBe(true);
    expect(isArtifactLang('md')).toBe(true);
    expect(artifactKind('language-MD')).toBe('markdown');
    expect(artifactKind('  HTML  ')).toBe('html');
  });

  it('rejects jsx/react/tsx and non-artifact languages', () => {
    expect(isArtifactLang('jsx')).toBe(false);
    expect(isArtifactLang('react')).toBe(false);
    expect(isArtifactLang('tsx')).toBe(false);
    expect(isArtifactLang('javascript')).toBe(false);
    expect(isArtifactLang('js')).toBe(false);
    expect(isArtifactLang('xml')).toBe(false);
    expect(isArtifactLang('plaintext')).toBe(false);
    expect(isArtifactLang('')).toBe(false);
    expect(isArtifactLang(null)).toBe(false);
    expect(isArtifactLang(undefined)).toBe(false);
    expect(artifactKind('jsx')).toBeNull();
    expect(normalizeLang('language-JSX')).toBe('jsx');
  });
});

describe('extractArtifacts', () => {
  it('extracts eligible fences with per-kind slot ids and ignores others', () => {
    const md = [
      'Intro',
      '```jsx',
      'export default () => <div/>;',
      '```',
      '```html',
      '<h1>One</h1>',
      '```',
      '```svg',
      '<svg><circle r="4"/></svg>',
      '```',
      '```react',
      'const X = () => null;',
      '```',
      '```markdown',
      '# Title',
      '- item',
      '```',
      '```html',
      '<h1>Two</h1>',
      '```',
    ].join('\n');
    const out = extractArtifacts(md);
    expect(out.map((a) => a.slot)).toEqual(['html:0', 'svg:0', 'markdown:0', 'html:1']);
    expect(out[0].code).toBe('<h1>One</h1>');
    expect(out[1].code).toBe('<svg><circle r="4"/></svg>');
    expect(out[2].code).toBe('# Title\n- item');
    expect(out[3].code).toBe('<h1>Two</h1>');
  });

  it('handles tilde fences, info strings, indentation, CRLF and unclosed fences', () => {
    const md = '~~~html title="x"\r\n<b>hi</b>\r\n~~~\r\n   ```md\r\n**bold**\r\n```\r\n```svg\r\n<svg/>';
    const out = extractArtifacts(md);
    expect(out.map((a) => a.slot)).toEqual(['html:0', 'markdown:0', 'svg:0']);
    expect(out[0].code).toBe('<b>hi</b>');
    expect(out[1].code).toBe('**bold**');
    expect(out[2].code).toBe('<svg/>');
    expect(extractArtifacts('')).toEqual([]);
    expect(extractArtifacts(null)).toEqual([]);
  });
});

describe('srcdoc builder and CSP', () => {
  it('exposes the exact restrictive CSP string', () => {
    expect(ARTIFACT_CSP).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'"
    );
    expect(cspMeta()).toBe(
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'; img-src data: blob:; font-src data:; connect-src \'none\'">'
    );
  });

  it('escapes attribute values so the CSP meta cannot be broken out of', () => {
    expect(escapeAttr('a & "b" <c>')).toBe('a &amp; &quot;b&quot; &lt;c&gt;');
    expect(cspMeta()).not.toContain('><script');
  });

  it('puts the CSP meta before any artifact content, even a full document', () => {
    const evil = '<!DOCTYPE html><html><head><title>x</title></head><body><script>parent.document</script></body></html>';
    const doc = buildSrcdoc('html', evil);
    const cspAt = doc.indexOf('Content-Security-Policy');
    const contentAt = doc.indexOf('<title>x</title>');
    expect(cspAt).toBeGreaterThan(-1);
    expect(contentAt).toBeGreaterThan(cspAt);
    expect(doc.indexOf(ARTIFACT_CSP)).toBeGreaterThan(-1);
    expect(doc.indexOf('<head>')).toBeLessThan(cspAt);
    expect(doc).toContain('data-artifact-kind="html"');
    expect(doc.endsWith('</body></html>')).toBe(true);
  });

  it('keeps html/svg content raw for rendering and styles markdown output', () => {
    expect(buildSrcdoc('svg', '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>'))
      .toContain('<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>');
    expect(buildSrcdoc('html', '<p>A &amp; B</p>')).toContain('<p>A &amp; B</p>');

    const light = buildSrcdoc('markdown', '<h1>Hi</h1>', 'light');
    const dark = buildSrcdoc('markdown', '<h1>Hi</h1>', 'dark');
    expect(light).toContain('data-artifact-kind="markdown"');
    expect(light).toContain('<h1>Hi</h1>');
    expect(light).toContain('#ffffff');
    expect(dark).toContain('#131828');
    expect(buildSrcdoc('unknown', 'x')).toContain('data-artifact-kind="html"');
    expect(buildSrcdoc('html', null)).toContain('<body></body>');
  });
});

describe('resolveVersions', () => {
  const v1 = '```html\n<div>one</div>\n```';
  const v2 = '```html\n<div>two</div>\n```';

  it('uses DOM code for the active version and extracts other versions by slot', () => {
    const msg = { role: 'assistant', content: v2, versions: [v1, v2], activeVersion: 1 };
    const res = resolveVersions(msg, 'html:0', '<div>two</div>\n');
    expect(res.active).toBe(1);
    expect(res.items).toHaveLength(2);
    expect(res.items[0]).toMatchObject({ index: 0, kind: 'html', code: '<div>one</div>', available: true });
    expect(res.items[1]).toMatchObject({ index: 1, kind: 'html', code: '<div>two</div>\n', available: true });
  });

  it('marks a version as unavailable when the slot is missing', () => {
    const msg = { role: 'assistant', content: v2, versions: [v1, 'plain reply', v2], activeVersion: 2 };
    const res = resolveVersions(msg, 'html:0', '<div>two</div>');
    expect(res.items[1].available).toBe(false);
    expect(res.items[1].code).toBe('');
  });

  it('treats a message without versions or no message as a single item', () => {
    expect(resolveVersions({ role: 'assistant', content: v1 }, 'html:0', 'dom').items)
      .toEqual([{ index: 0, kind: 'html', code: 'dom', available: true }]);
    expect(resolveVersions(null, 'svg:0', '<svg/>').items)
      .toEqual([{ index: 0, kind: 'svg', code: '<svg/>', available: true }]);
  });
});
