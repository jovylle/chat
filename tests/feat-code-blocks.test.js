// Units for the pure language/label/extension logic in feat-code-blocks.js.
import { describe, it, expect } from 'vitest';
import '../public/js/feat-code-blocks.js';

const { langExtension, langLabel, COPY_RESET_MS } = globalThis.CodeBlocks;

describe('code block language map', () => {
  it('maps common languages to download extensions', () => {
    expect(langExtension('python')).toBe('py');
    expect(langExtension('language-Python')).toBe('py');
    expect(langExtension('js')).toBe('js');
    expect(langExtension('javascript')).toBe('js');
    expect(langExtension('typescript')).toBe('ts');
    expect(langExtension('tsx')).toBe('tsx');
    expect(langExtension('c++')).toBe('cpp');
    expect(langExtension('csharp')).toBe('cs');
    expect(langExtension('bash')).toBe('sh');
    expect(langExtension('shell')).toBe('sh');
    expect(langExtension('yml')).toBe('yml');
    expect(langExtension('html')).toBe('html');
    expect(langExtension('json')).toBe('json');
    expect(langExtension('sql')).toBe('sql');
    expect(langExtension('dockerfile')).toBe('dockerfile');
  });

  it('falls back to txt for unknown or missing languages', () => {
    expect(langExtension('')).toBe('txt');
    expect(langExtension(null)).toBe('txt');
    expect(langExtension('made-up-lang')).toBe('txt');
  });

  it('labels common aliases and falls back to plain text', () => {
    expect(langLabel('py')).toBe('python');
    expect(langLabel('language-JS')).toBe('javascript');
    expect(langLabel('rust')).toBe('rust');
    expect(langLabel('plaintext')).toBe('Plain text');
    expect(langLabel('')).toBe('Plain text');
  });

  it('exposes the 1.5s copied reset window', () => {
    expect(COPY_RESET_MS).toBe(1500);
  });
});
