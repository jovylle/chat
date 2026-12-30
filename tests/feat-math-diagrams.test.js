// Units for the pure math detection / escape logic in
// public/js/feat-math-diagrams.js (the browser part is smoke-tested separately).
import { describe, it, expect } from 'vitest';
import '../public/js/feat-math-diagrams.js';

const { transformMath, isMermaidLang } = globalThis.MathDiagrams;

describe('transformMath: delimiters', () => {
  it('replaces inline $...$ with an inline math placeholder', () => {
    const out = transformMath('Euler: $e^{i\\pi} + 1 = 0$ done');
    expect(out).toContain('class="math-pending" data-tex="e^{i\\pi} + 1 = 0"');
    expect(out).not.toContain('data-display');
    expect(out).toContain('>e^{i\\pi} + 1 = 0</span>');
    expect(out.startsWith('Euler: ')).toBe(true);
    expect(out.endsWith(' done')).toBe(true);
  });

  it('replaces $$...$$ (single and multi-line) with a display placeholder', () => {
    const out = transformMath('$$\n  a^2 + b^2 = c^2\n$$');
    expect(out).toBe(
      '<span class="math-pending math-display" data-tex="a^2 + b^2 = c^2" data-display="1">a^2 + b^2 = c^2</span>'
    );
  });

  it('replaces \\(...\\) inline and \\[...\\] display', () => {
    const inline = transformMath('so \\(x + y\\) is');
    expect(inline).toContain('class="math-pending" data-tex="x + y"');
    expect(inline).not.toContain('data-display');

    const block = transformMath('\\[\n  \\int_0^1 x^2 \\, dx\n\\]');
    expect(block).toContain('class="math-pending math-display"');
    expect(block).toContain('data-tex="\\int_0^1 x^2 \\, dx"');
    expect(block).toContain('data-display="1"');
  });

  it('handles several math spans on one line', () => {
    const out = transformMath('$a$ and $b$');
    expect(out).toContain('data-tex="a"');
    expect(out).toContain('data-tex="b"');
    expect(out).toContain(' and ');
  });
});

describe('transformMath: TeX and HTML escaping', () => {
  it('keeps backslashes and markdown characters intact in data-tex', () => {
    const out = transformMath('$$\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}$$');
    expect(out).toContain('data-tex="\\begin{pmatrix} a &amp; b \\\\ c &amp; d \\end{pmatrix}"');

    const stars = transformMath('$a * b_1 * c$');
    expect(stars).toContain('data-tex="a * b_1 * c"');
    expect(stars).toContain('>a * b_1 * c</span>');
  });

  it('escapes < > & " in attribute and text so the placeholder tag is safe', () => {
    const out = transformMath('$a < b & "c" > d$');
    expect(out).toContain('data-tex="a &lt; b &amp; &quot;c&quot; &gt; d"');
    expect(out).toContain('>a &lt; b &amp; "c" &gt; d</span>');
    expect(out).not.toContain('</span>c');
  });

  it('encodes newlines in display TeX inside the attribute', () => {
    const out = transformMath('$$\na\nb\n$$');
    expect(out).toContain('data-tex="a&#10;b"');
  });
});

describe('transformMath: leaves code alone', () => {
  it('ignores fenced ``` code blocks', () => {
    const src = 'before $a$\n```js\nconst p = "$5 and $10";\nconst t = `\\(x\\)`;\n```\nafter $b$';
    const out = transformMath(src);
    expect(out).toContain('const p = "$5 and $10";');
    expect(out).toContain('const t = `\\(x\\)`;');
    expect(out).toContain('data-tex="a"');
    expect(out).toContain('data-tex="b"');
  });

  it('ignores ~~~ fences and mermaid blocks with dollar signs', () => {
    const src = '~~~\n$notmath$\n~~~\n```mermaid\ngraph TD; A["$x$"]-->B\n```';
    expect(transformMath(src)).toBe(src);
  });

  it('ignores inline code spans, including multi-backtick and multi-line spans', () => {
    const src = 'use `$x$` and ``a ` $y$`` and ``\n$z$\n`` here $m$';
    const out = transformMath(src);
    expect(out).toContain('use `$x$` and ``a ` $y$``');
    expect(out).toContain('$z$');
    expect(out).toContain('data-tex="m"');
  });

  it('does not treat escaped delimiters as math', () => {
    const src = 'costs \\$5 and \\$6, \\\\(not math\\\\) and \\\\[not math\\\\]';
    expect(transformMath(src)).toBe(src);
  });

});

describe('transformMath: non-math dollars and unclosed delimiters', () => {
  it('leaves currency amounts alone', () => {
    expect(transformMath('It costs $5 and $10.')).toBe('It costs $5 and $10.');
    expect(transformMath('between $5-$10 today')).toBe('between $5-$10 today');
    expect(transformMath('$ 5 $')).toBe('$ 5 $');
  });

  it('does not span inline $...$ across a newline', () => {
    expect(transformMath('$a\nb$')).toBe('$a\nb$');
  });

  it('leaves unclosed delimiters untouched', () => {
    expect(transformMath('$x')).toBe('$x');
    expect(transformMath('$$x')).toBe('$$x');
    expect(transformMath('\\(x')).toBe('\\(x');
    expect(transformMath('\\[x')).toBe('\\[x');
    expect(transformMath('$$$$')).toBe('$$$$');
  });

  it('handles a closing \\) after a TeX line break run', () => {
    const out = transformMath('\\(a \\\\ b\\)');
    expect(out).toContain('data-tex="a \\\\ b"');
  });
});

describe('isMermaidLang', () => {
  it('matches marked mermaid classes only', () => {
    expect(isMermaidLang('language-mermaid')).toBe(true);
    expect(isMermaidLang('foo lang-mermaid bar')).toBe(true);
    expect(isMermaidLang('language-MERMAID')).toBe(true);
    expect(isMermaidLang('language-mermaidish')).toBe(false);
    expect(isMermaidLang('language-js')).toBe(false);
    expect(isMermaidLang('')).toBe(false);
    expect(isMermaidLang(undefined)).toBe(false);
  });
});
