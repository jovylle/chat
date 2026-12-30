    // LaTeX math (KaTeX) and Mermaid diagrams in assistant messages (item 1.8).
    // Both libraries load from jsdelivr only when a finalized message needs
    // them. Math is shielded from markdown before marked.parse (so TeX such as
    // \\, *, _ or \( survives) and rendered once the message is final; mermaid
    // fenced blocks get a diagram with a source toggle and a code fallback.
    (function () {
      const KATEX_VERSION = '0.19.1';
      const KATEX_JS = 'https://cdn.jsdelivr.net/npm/katex@' + KATEX_VERSION + '/dist/katex.min.js';
      const KATEX_CSS = 'https://cdn.jsdelivr.net/npm/katex@' + KATEX_VERSION + '/dist/katex.min.css';
      const KATEX_JS_SRI = 'sha384-a1WQdjRj162i159OYq041X6I4K8NenkrI09LlPmiHg0YOb7CR+wJOraXwK9abpnE';
      const KATEX_CSS_SRI = 'sha384-WwGtaC6ywCHxA5cstpj/3+xIZvTez8dq2IcBQaXRkenHZ7FVVq1ZROtURwfbtTlG';

      const MERMAID_VERSION = '12.4.1';
      const MERMAID_JS = 'https://cdn.jsdelivr.net/npm/mermaid@' + MERMAID_VERSION + '/dist/mermaid.min.js';
      const MERMAID_JS_SRI = 'sha384-z0cuOi4jvuyyFKlaE/uufTDT1IuX+FasUgwIYWcQpTQbzihEruzZs4waB7YMxREO';

      // --- Pure math detection / protection (unit tested) -------------------

      function escapeHtml(text) {
        return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      }

      function escapeAttr(text) {
        return escapeHtml(text).replace(/"/g, '&quot;').replace(/\r/g, '&#13;').replace(/\n/g, '&#10;');
      }

      function countRun(src, i, ch) {
        let j = i;
        while (j < src.length && src[j] === ch) j++;
        return j - i;
      }

      function mathSpan(tex, display) {
        return '<span class="math-pending' + (display ? ' math-display' : '') + '" data-tex="' +
          escapeAttr(tex) + '"' + (display ? ' data-display="1"' : '') + '>' + escapeHtml(tex) + '</span>';
      }

      function matchFenceOpen(src, i) {
        let j = i;
        let spaces = 0;
        while (spaces < 3 && src[j] === ' ') { j++; spaces++; }
        const ch = src[j];
        if (ch !== '`' && ch !== '~') return null;
        const len = countRun(src, j, ch);
        if (len < 3) return null;
        const eol = src.indexOf('\n', j + len);
        const infoEnd = eol === -1 ? src.length : eol;
        if (ch === '`' && src.slice(j + len, infoEnd).indexOf('`') !== -1) return null;
        return { ch: ch, len: len, bodyStart: eol === -1 ? src.length : eol + 1 };
      }

      function findFenceClose(src, fence) {
        const n = src.length;
        let i = fence.bodyStart;
        while (i < n) {
          const eol = src.indexOf('\n', i);
          const lineEnd = eol === -1 ? n : eol;
          let j = i;
          let spaces = 0;
          while (spaces < 3 && src[j] === ' ') { j++; spaces++; }
          if (src[j] === fence.ch) {
            const run = countRun(src, j, fence.ch);
            if (run >= fence.len && /^[ \t]*$/.test(src.slice(j + run, lineEnd))) {
              return eol === -1 ? n : eol + 1;
            }
          }
          i = eol === -1 ? n : eol + 1;
        }
        return n;
      }

      function findBacktickClose(src, from, len) {
        const n = src.length;
        let j = from;
        while (j < n) {
          if (src[j] === '`') {
            const run = countRun(src, j, '`');
            if (run === len) return j + run;
            j += run;
          } else {
            j++;
          }
        }
        return -1;
      }

      // Closing \( or \[ : the final backslash of an odd-length run before ) or ].
      function findLatexClose(src, from, kind) {
        const n = src.length;
        let j = from;
        while (j < n) {
          if (src[j] === '\\') {
            const run = countRun(src, j, '\\');
            if (run % 2 === 1 && src[j + run] === kind) {
              return { start: j + run - 1, end: j + run + 1 };
            }
            j += run;
          } else {
            j++;
          }
        }
        return -1;
      }

      function findInlineDollarClose(src, from) {
        const n = src.length;
        let j = from;
        while (j < n) {
          const c = src[j];
          if (c === '\n' || c === '\r') return -1;
          if (c === '\\') {
            const run = countRun(src, j, '\\');
            j += run;
            if (run % 2 === 1 && j < n && src[j] !== '\n' && src[j] !== '\r') j++;
            continue;
          }
          if (c === '$') {
            if (src[j + 1] === '$') return -1;
            const prev = src[j - 1];
            const next = src[j + 1];
            if (j > from && !/\s/.test(prev) && !(next >= '0' && next <= '9')) return j;
            return -1;
          }
          j++;
        }
        return -1;
      }

      // Replace math spans outside code blocks / inline code with placeholder
      // spans that survive marked.parse and are rendered later by KaTeX.
      function transformMath(src) {
        if (typeof src !== 'string' || !src) return src;
        const n = src.length;
        const out = [];
        let i = 0;
        let lineStart = true;
        while (i < n) {
          const ch = src[i];
          if (lineStart) {
            const fence = matchFenceOpen(src, i);
            if (fence) {
              const end = findFenceClose(src, fence);
              out.push(src.slice(i, end));
              i = end;
              lineStart = i === 0 || src[i - 1] === '\n';
              continue;
            }
            lineStart = false;
          }
          if (ch === '\n') {
            out.push(ch);
            i++;
            lineStart = true;
            continue;
          }
          if (ch === '`') {
            const run = countRun(src, i, '`');
            const close = findBacktickClose(src, i + run, run);
            if (close !== -1) {
              out.push(src.slice(i, close));
              i = close;
            } else {
              out.push(src.slice(i, i + run));
              i += run;
            }
            continue;
          }
          if (ch === '\\') {
            const next = src[i + 1];
            if (next === '\\') {
              out.push('\\\\');
              i += 2;
              continue;
            }
            if (next === '(') {
              const close = findLatexClose(src, i + 2, ')');
              if (close !== -1) {
                out.push(mathSpan(src.slice(i + 2, close.start), false));
                i = close.end;
                continue;
              }
            }
            if (next === '[') {
              const close = findLatexClose(src, i + 2, ']');
              if (close !== -1) {
                out.push(mathSpan(src.slice(i + 2, close.start).trim(), true));
                i = close.end;
                continue;
              }
            }
            if (next === undefined) {
              out.push(ch);
              i++;
            } else {
              out.push(ch + next);
              i += 2;
            }
            continue;
          }
          if (ch === '$') {
            if (src[i + 1] === '$') {
              const close = src.indexOf('$$', i + 2);
              if (close !== -1) {
                const tex = src.slice(i + 2, close).trim();
                if (tex) {
                  out.push(mathSpan(tex, true));
                  i = close + 2;
                  continue;
                }
              }
              out.push('$$');
              i += 2;
              continue;
            }
            const next = src[i + 1];
            if (next && !/\s/.test(next) && next !== '$') {
              const close = findInlineDollarClose(src, i + 1);
              if (close !== -1) {
                out.push(mathSpan(src.slice(i + 1, close), false));
                i = close + 1;
                continue;
              }
            }
            out.push(ch);
            i++;
            continue;
          }
          out.push(ch);
          i++;
        }
        return out.join('');
      }

      function isMermaidLang(className) {
        return /(?:^|\s)lang(?:uage)?-mermaid(?=\s|$)/i.test(String(className || ''));
      }

      globalThis.MathDiagrams = { transformMath, isMermaidLang, KATEX_VERSION, MERMAID_VERSION };

      if (typeof document === 'undefined') return;

      // --- Marked hook: shield math before markdown parsing -----------------

      function patchMarkedParse() {
        const marked = globalThis.marked;
        // marked.parse is a getter-only property on the CDN build, so wrap the
        // marked object itself instead of assigning to it.
        if (!marked || typeof marked.parse !== 'function' || globalThis.__mathDiagramsMarkedPatched) return;
        const origParse = marked.parse;
        const parse = function (src, options) {
          if (typeof src === 'string' && (src.indexOf('$') !== -1 || src.indexOf('\\(') !== -1 || src.indexOf('\\[') !== -1)) {
            src = transformMath(src);
          }
          return origParse.call(marked, src, options);
        };
        globalThis.marked = new Proxy(marked, {
          get(target, prop) {
            if (prop === 'parse') return parse;
            return Reflect.get(target, prop, target);
          }
        });
        globalThis.__mathDiagramsMarkedPatched = true;
      }

      function patchLoadMarked() {
        if (globalThis.__mathDiagramsLoadMarked) return;
        const origLoad = globalThis.loadMarked;
        if (typeof origLoad !== 'function') return;
        globalThis.loadMarked = async function () {
          await origLoad.apply(this, arguments);
          patchMarkedParse();
        };
        globalThis.__mathDiagramsLoadMarked = true;
        patchMarkedParse();
      }

      // --- Lazy CDN loaders -------------------------------------------------

      const loading = {};

      function loadScript(src, integrity) {
        if (loading[src]) return loading[src];
        loading[src] = new Promise((resolve, reject) => {
          const script = document.createElement('script');
          script.src = src;
          script.integrity = integrity;
          script.crossOrigin = 'anonymous';
          script.onload = () => resolve();
          script.onerror = () => {
            delete loading[src];
            script.remove();
            reject(new Error('Failed to load ' + src));
          };
          document.head.appendChild(script);
        });
        return loading[src];
      }

      let katexPromise = null;

      function loadKatex() {
        if (globalThis.katex) return Promise.resolve(globalThis.katex);
        if (katexPromise) return katexPromise;
        if (!document.getElementById('katex-stylesheet')) {
          const link = document.createElement('link');
          link.id = 'katex-stylesheet';
          link.rel = 'stylesheet';
          link.href = KATEX_CSS;
          link.integrity = KATEX_CSS_SRI;
          link.crossOrigin = 'anonymous';
          document.head.appendChild(link);
        }
        katexPromise = loadScript(KATEX_JS, KATEX_JS_SRI).then(
          () => globalThis.katex,
          (err) => { katexPromise = null; throw err; }
        );
        return katexPromise;
      }

      function loadMermaid() {
        if (globalThis.mermaid) return Promise.resolve(globalThis.mermaid);
        return loadScript(MERMAID_JS, MERMAID_JS_SRI).then(() => globalThis.mermaid);
      }

      function currentTheme() {
        return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
      }

      // --- Math rendering ---------------------------------------------------

      function mathFallback(el, tex, display) {
        el.className = 'math-fallback';
        el.textContent = display ? '$$' + tex + '$$' : '$' + tex + '$';
      }

      function enhanceMath(content) {
        if (content.dataset.mathState === 'loading') return;
        const pending = content.querySelectorAll('.math-pending');
        if (!pending.length) return;
        content.dataset.mathState = 'loading';
        pending.forEach((el) => {
          el.classList.remove('math-pending');
          el.classList.add('math-waiting');
        });
        const fail = () => {
          if (!content.isConnected) return;
          content.querySelectorAll('.math-waiting').forEach((el) => {
            const tex = el.getAttribute('data-tex') || '';
            const display = el.hasAttribute('data-display');
            el.classList.remove('math-waiting');
            mathFallback(el, tex, display);
          });
          delete content.dataset.mathState;
        };
        loadKatex().then((katex) => {
          if (!content.isConnected) return;
          content.querySelectorAll('.math-waiting').forEach((el) => {
            const tex = el.getAttribute('data-tex') || '';
            const display = el.hasAttribute('data-display');
            el.classList.remove('math-waiting');
            el.classList.add('math-rendered');
            if (display) el.classList.add('math-display');
            try {
              katex.render(tex, el, { displayMode: display, throwOnError: false });
            } catch (e) {
              el.classList.remove('math-rendered', 'math-display');
              mathFallback(el, tex, display);
            }
          });
          delete content.dataset.mathState;
        }, fail);
      }

      // --- Mermaid rendering ------------------------------------------------

      let mermaidSeq = 0;
      let mermaidChain = Promise.resolve();
      let mermaidTheme = null;

      async function renderMermaidSvg(mermaid, source) {
        const theme = currentTheme();
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          suppressErrorRendering: true,
          theme: theme === 'light' ? 'default' : 'dark'
        });
        mermaidTheme = theme;
        const id = 'mermaid-svg-' + (++mermaidSeq);
        try {
          const result = await mermaid.render(id, source);
          return result && result.svg;
        } finally {
          // mermaid can leave temporary/error nodes behind when parsing fails
          ['d' + id, id].forEach((strayId) => {
            const stray = document.getElementById(strayId);
            if (stray) stray.remove();
          });
        }
      }

      function applyMermaidView(codeBlock) {
        const r = codeBlock._mermaid;
        if (!r) return;
        const showSource = r.failed || r.view === 'source';
        r.diagram.hidden = showSource;
        r.pre.classList.toggle('mermaid-source-hidden', !showSource);
        r.toggle.textContent = showSource ? 'Diagram' : 'Source';
        r.toggle.setAttribute('aria-label', showSource ? 'Show diagram' : 'Show diagram source');
      }

      async function renderMermaidBlock(codeBlock, gen) {
        const r = codeBlock._mermaid;
        if (!r || r.gen !== gen || !codeBlock.isConnected) return;
        try {
          const mermaid = await loadMermaid();
          const svg = await renderMermaidSvg(mermaid, r.source);
          if (!svg) throw new Error('Empty diagram');
          if (r.gen !== gen || !codeBlock.isConnected) return;
          r.diagram.innerHTML = svg;
          r.failed = false;
          r.errorEl.hidden = true;
          r.toggle.hidden = false;
        } catch (err) {
          if (r.gen !== gen || !codeBlock.isConnected) return;
          r.failed = true;
          r.diagram.innerHTML = '';
          r.errorEl.hidden = false;
          r.errorEl.textContent = 'Could not render this Mermaid diagram. Showing the source code instead.';
          r.toggle.hidden = true;
        }
        applyMermaidView(codeBlock);
      }

      function queueMermaidRender(codeBlock, showLoading) {
        const r = codeBlock._mermaid;
        r.gen = (r.gen || 0) + 1;
        const gen = r.gen;
        if (showLoading) {
          r.diagram.innerHTML = '<div class="mermaid-loading">Rendering diagram…</div>';
          applyMermaidView(codeBlock);
        }
        mermaidChain = mermaidChain
          .then(() => renderMermaidBlock(codeBlock, gen))
          .catch(() => {});
      }

      function enhanceMermaid(code) {
        const pre = code.parentElement;
        if (!pre) return;
        // feat-code-blocks.js wraps the <pre>; wait for its pass if it is late.
        const codeBlock = pre.closest('.code-block');
        if (!codeBlock || codeBlock._mermaid) return;

        const diagram = document.createElement('div');
        diagram.className = 'mermaid-diagram';
        diagram.setAttribute('role', 'img');
        diagram.setAttribute('aria-label', 'Mermaid diagram');

        const errorEl = document.createElement('div');
        errorEl.className = 'mermaid-error';
        errorEl.hidden = true;

        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'code-block-btn mermaid-toggle';

        const header = codeBlock.querySelector('.code-block-header');
        const actions = header && header.querySelector('.code-block-actions');
        if (!actions || !pre.parentNode) return;
        actions.insertBefore(toggle, actions.firstChild);
        pre.parentNode.insertBefore(diagram, pre);
        pre.parentNode.insertBefore(errorEl, pre);

        codeBlock._mermaid = {
          pre: pre,
          diagram: diagram,
          errorEl: errorEl,
          toggle: toggle,
          source: code.textContent || '',
          view: 'diagram',
          failed: false,
          gen: 0
        };
        codeBlock.dataset.mermaid = '1';

        toggle.addEventListener('click', () => {
          const r = codeBlock._mermaid;
          if (!r || r.failed) return;
          r.view = r.view === 'source' ? 'diagram' : 'source';
          applyMermaidView(codeBlock);
        });

        queueMermaidRender(codeBlock, true);
      }

      function rerenderAllMermaid() {
        document.querySelectorAll('#chat-box .code-block[data-mermaid="1"]').forEach((codeBlock) => {
          const r = codeBlock._mermaid;
          if (!r || r.failed) return;
          queueMermaidRender(codeBlock, false);
        });
      }

      // --- Scan / observe ---------------------------------------------------

      function enhance(container) {
        const root = container && container.querySelectorAll ? container : document;
        root.querySelectorAll('.ai-message-content').forEach((content) => {
          // No footer yet = still streaming; wait for the final render.
          if (!content.querySelector('.ai-message-footer')) return;
          if (content.querySelector('.math-pending')) enhanceMath(content);
          content.querySelectorAll('pre > code').forEach((code) => {
            if (isMermaidLang(code.className)) enhanceMermaid(code);
          });
        });
      }

      function init() {
        patchLoadMarked();
        const chatBox = document.getElementById('chat-box') || document.body;
        enhance(chatBox);
        if (typeof MutationObserver === 'undefined') return;
        // Same microtask-after-marked.parse timing as feat-code-blocks.js.
        new MutationObserver(() => enhance(chatBox))
          .observe(chatBox, { childList: true, subtree: true });
        const root = document.documentElement;
        if (root) {
          new MutationObserver(() => {
            if (currentTheme() === mermaidTheme) return;
            if (!document.querySelector('#chat-box .code-block[data-mermaid="1"]')) return;
            rerenderAllMermaid();
          }).observe(root, { attributes: true, attributeFilter: ['data-theme'] });
        }
      }

      globalThis.MathDiagrams.enhance = enhance;

      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
      else init();
    })();
