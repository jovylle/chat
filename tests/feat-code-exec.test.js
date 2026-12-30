// Units for the pure code-execution logic in public/js/feat-code-exec.js:
// language detection, output capping, nonce/message validation and srcdoc /
// CSP builders. Runs in a bare vm context (no DOM) so only the exported
// helpers execute.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/js/feat-code-exec.js', import.meta.url), 'utf8');
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(source, sandbox);
const {
  CHANNEL, SANDBOX, MAX_OUTPUT, TIMEOUT_MS, TRUNCATION_MARK, PYODIDE_VERSION, PYODIDE_BASE,
  JS_CSP, PYTHON_CSP, execLang, makeNonce, buildSrcdoc, validateMessage,
  createOutputState, appendCapped,
} = sandbox.FeatCodeExec;

describe('code execution language detection', () => {
  it('accepts javascript/js and python/py in common spellings', () => {
    expect(execLang('javascript')).toBe('javascript');
    expect(execLang('js')).toBe('javascript');
    expect(execLang('language-JS')).toBe('javascript');
    expect(execLang('  JavaScript  ')).toBe('javascript');
    expect(execLang('python')).toBe('python');
    expect(execLang('py')).toBe('python');
    expect(execLang('language-PY')).toBe('python');
    expect(execLang('python title="x"')).toBe('python');
  });

  it('rejects other languages and empty input', () => {
    expect(execLang('typescript')).toBeNull();
    expect(execLang('ts')).toBeNull();
    expect(execLang('jsx')).toBeNull();
    expect(execLang('tsx')).toBeNull();
    expect(execLang('bash')).toBeNull();
    expect(execLang('html')).toBeNull();
    expect(execLang('')).toBeNull();
    expect(execLang(null)).toBeNull();
    expect(execLang(undefined)).toBeNull();
  });
});

describe('srcdoc and CSP builders', () => {
  it('pins Pyodide to an exact version on jsDelivr', () => {
    expect(PYODIDE_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(PYODIDE_BASE).toBe('https://cdn.jsdelivr.net/pyodide/v' + PYODIDE_VERSION + '/full/');
  });

  it('uses allow-scripts only and the configured limits', () => {
    expect(SANDBOX).toBe('allow-scripts');
    expect(SANDBOX).not.toContain('allow-same-origin');
    expect(MAX_OUTPUT).toBe(20000);
    expect(TIMEOUT_MS).toBe(10000);
  });

  it('puts the CSP meta in head before any script and blocks network for JS', () => {
    const html = buildSrcdoc('js', 'console.log(1)', 'abc123');
    const cspAt = html.indexOf('Content-Security-Policy');
    const scriptAt = html.indexOf('<script>');
    const headAt = html.indexOf('<head>');
    expect(headAt).toBeGreaterThanOrEqual(0);
    expect(cspAt).toBeGreaterThan(headAt);
    expect(scriptAt).toBeGreaterThan(cspAt);
    expect(html).toContain('data-code-exec="javascript"');
    expect(html).toContain('connect-src \'none\'');
    expect(html).toContain("script-src 'unsafe-inline' 'unsafe-eval'");
    expect(html).toContain('abc123');
    expect(JS_CSP).toContain("default-src 'none'");
    expect(JS_CSP).not.toContain('cdn.jsdelivr.net');
  });

  it('limits Python CSP connect-src to jsDelivr and allows the Blob worker', () => {
    const html = buildSrcdoc('python', 'print(1)', 'nonce9');
    expect(html).toContain('data-code-exec="python"');
    expect(html).toContain('worker-src blob:');
    expect(html).toContain('https://cdn.jsdelivr.net/pyodide/v' + PYODIDE_VERSION + '/full/');
    expect(PYTHON_CSP).toContain('connect-src https://cdn.jsdelivr.net;');
    expect(PYTHON_CSP).toContain("script-src 'unsafe-inline' 'unsafe-eval' https://cdn.jsdelivr.net;");
    expect(PYTHON_CSP).not.toContain("connect-src 'none'");
  });

  it('cannot be broken out of with a </script> in the user code', () => {
    const evil = '</script><script>parent.alert(1)</script>';
    for (const lang of ['js', 'python']) {
      const html = buildSrcdoc(lang, evil, 'n0nce');
      const closers = html.match(/<\/script/gi) || [];
      expect(closers.length).toBe(1);
      expect(html).not.toContain(evil);
      // Python embeds the code inside the worker source string, so the escape
      // is nested one level deeper (\u003c inside the JSON string literal).
      if (lang === 'js') expect(html).toContain('\\u003c/script\\u003e');
      else expect(html).toContain('\\\\u003c/script');
    }
  });

  it('handles null/undefined code without throwing', () => {
    expect(() => buildSrcdoc('js', null, 'n')).not.toThrow();
    expect(() => buildSrcdoc('py', undefined, 'n')).not.toThrow();
  });
});

describe('output capping', () => {
  it('caps total output at 20,000 characters including the truncation marker', () => {
    const state = createOutputState();
    appendCapped(state, 'stdout', 'a'.repeat(15000));
    appendCapped(state, 'stderr', 'b'.repeat(15000));
    expect(state.truncated).toBe(true);
    expect(state.length).toBeLessThanOrEqual(MAX_OUTPUT);
    expect(state.length).toBe(MAX_OUTPUT);
    const all = state.entries.map((e) => e.text).join('');
    expect(all.length).toBe(MAX_OUTPUT);
    expect(all.endsWith(TRUNCATION_MARK)).toBe(true);
    expect(state.entries[state.entries.length - 1].kind).toBe('system');
    // Further output is dropped.
    expect(appendCapped(state, 'stdout', 'more')).toBe('');
    expect(state.entries.map((e) => e.text).join('')).toBe(all);
  });

  it('merges consecutive same-kind chunks and keeps kinds separate', () => {
    const state = createOutputState(1000);
    appendCapped(state, 'stdout', 'one\n');
    appendCapped(state, 'stdout', 'two\n');
    appendCapped(state, 'stderr', 'oops\n');
    expect(state.entries).toEqual([
      { kind: 'stdout', text: 'one\ntwo\n' },
      { kind: 'stderr', text: 'oops\n' },
    ]);
    expect(state.length).toBe(13);
    expect(state.truncated).toBe(false);
  });

  it('ignores empty chunks and normalizes unknown kinds to stdout', () => {
    const state = createOutputState(1000);
    expect(appendCapped(state, 'stdout', '')).toBe('');
    expect(appendCapped(state, 'stdout', null)).toBe('');
    expect(appendCapped(state, 'weird', 'x')).toBe('x');
    expect(state.entries).toEqual([{ kind: 'stdout', text: 'x' }]);
  });

  it('handles tiny caps without exceeding them', () => {
    const state = createOutputState(50);
    appendCapped(state, 'stderr', 'z'.repeat(500));
    expect(state.length).toBeLessThanOrEqual(50);
    expect(state.truncated).toBe(true);
    const tiny = createOutputState(10);
    appendCapped(tiny, 'stdout', 'hello world');
    expect(tiny.length).toBeLessThanOrEqual(10);
    expect(tiny.truncated).toBe(true);
  });
});

describe('nonce and message validation', () => {
  const nonce = '0123456789abcdef0123456789abcdef';
  const iframeWin = { name: 'iframe' };
  const valid = (extra) => Object.assign({ channel: CHANNEL, nonce }, extra);

  it('creates unique 32-char hex nonces', () => {
    const a = makeNonce();
    const b = makeNonce();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(b).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
  });

  it('accepts valid messages from the expected iframe window only', () => {
    expect(validateMessage(valid({ type: 'stdout', text: 'hi\n' }), iframeWin, iframeWin, nonce))
      .toEqual({ type: 'stdout', text: 'hi\n', uncaught: false });
    expect(validateMessage(valid({ type: 'stderr', text: 'bad\n', uncaught: true }), iframeWin, iframeWin, nonce))
      .toEqual({ type: 'stderr', text: 'bad\n', uncaught: true });
    expect(validateMessage(valid({ type: 'done', ok: true }), iframeWin, iframeWin, nonce))
      .toEqual({ type: 'done', ok: true });
    expect(validateMessage(valid({ type: 'done', ok: false }), iframeWin, iframeWin, nonce))
      .toEqual({ type: 'done', ok: false });
    expect(validateMessage(valid({ type: 'ready' }), iframeWin, iframeWin, nonce))
      .toEqual({ type: 'ready' });
    expect(validateMessage(valid({ type: 'fatal', message: 'nope' }), iframeWin, iframeWin, nonce))
      .toEqual({ type: 'fatal', message: 'nope' });
  });

  it('rejects wrong source, missing source, wrong nonce, wrong channel and bad shapes', () => {
    const good = valid({ type: 'stdout', text: 'hi' });
    expect(validateMessage(good, { name: 'other' }, iframeWin, nonce)).toBeNull();
    expect(validateMessage(good, null, iframeWin, nonce)).toBeNull();
    expect(validateMessage(good, iframeWin, null, nonce)).toBeNull();
    expect(validateMessage(valid({ type: 'stdout', text: 'hi', nonce: 'bad' }), iframeWin, iframeWin, nonce)).toBeNull();
    expect(validateMessage(valid({ type: 'stdout', text: 'hi', channel: 'other' }), iframeWin, iframeWin, nonce)).toBeNull();
    expect(validateMessage(good, iframeWin, iframeWin, '')).toBeNull();
    expect(validateMessage(good, iframeWin, iframeWin, 'other-nonce')).toBeNull();
    expect(validateMessage(null, iframeWin, iframeWin, nonce)).toBeNull();
    expect(validateMessage('string', iframeWin, iframeWin, nonce)).toBeNull();
    expect(validateMessage(valid({ type: 'exec', text: 'x' }), iframeWin, iframeWin, nonce)).toBeNull();
    expect(validateMessage(valid({ type: 'stdout', text: 123 }), iframeWin, iframeWin, nonce)).toBeNull();
    expect(validateMessage(valid({ type: 'done', ok: 'yes' }), iframeWin, iframeWin, nonce)).toBeNull();
    expect(validateMessage(valid({ type: 'fatal', message: 5 }), iframeWin, iframeWin, nonce)).toBeNull();
  });
});
