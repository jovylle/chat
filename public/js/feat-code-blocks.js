    // Code blocks in assistant messages: a header with the language label, a
    // Copy button (flashes "Copied" for 1.5s) and a Download button (file
    // extension from the language). A MutationObserver enhances every <pre>
    // right after marked.parse renders it, so streaming re-renders and restored
    // conversations get headers without ever duplicating them.
    (function () {
      const COPY_RESET_MS = 1500;

      const EXT_BY_LANG = {
        python: 'py', py: 'py',
        javascript: 'js', js: 'js', node: 'js', mjs: 'mjs', cjs: 'cjs', jsx: 'jsx',
        typescript: 'ts', ts: 'ts', tsx: 'tsx',
        html: 'html', htm: 'html', xml: 'xml', svg: 'svg',
        css: 'css', scss: 'scss', sass: 'sass', less: 'less',
        json: 'json', jsonc: 'json', yaml: 'yml', yml: 'yml', toml: 'toml',
        markdown: 'md', md: 'md',
        bash: 'sh', sh: 'sh', shell: 'sh', zsh: 'sh', console: 'sh',
        powershell: 'ps1', ps1: 'ps1', batch: 'bat', bat: 'bat', cmd: 'bat',
        c: 'c', h: 'h', cpp: 'cpp', 'c++': 'cpp', cxx: 'cpp', hpp: 'hpp',
        csharp: 'cs', cs: 'cs', java: 'java', kotlin: 'kt', kt: 'kt',
        go: 'go', golang: 'go', rust: 'rs', rs: 'rs', ruby: 'rb', rb: 'rb',
        php: 'php', sql: 'sql', swift: 'swift', dart: 'dart', scala: 'scala',
        lua: 'lua', r: 'r', perl: 'pl', pl: 'pl', objectivec: 'm', objc: 'm',
        dockerfile: 'dockerfile', docker: 'dockerfile',
        makefile: 'makefile', make: 'makefile',
        diff: 'diff', patch: 'patch', graphql: 'graphql', gql: 'graphql',
        ini: 'ini', env: 'env', plaintext: 'txt', text: 'txt', txt: 'txt'
      };

      const LABEL_BY_LANG = {
        js: 'javascript', ts: 'typescript', py: 'python', sh: 'bash', shell: 'bash',
        zsh: 'bash', yml: 'yaml', md: 'markdown', 'c++': 'cpp', cs: 'csharp',
        rs: 'rust', kt: 'kotlin', rb: 'ruby', ps1: 'powershell', htm: 'html',
        golang: 'go', objc: 'objective-c', docker: 'dockerfile',
        make: 'makefile', gql: 'graphql', jsx: 'jsx', tsx: 'tsx'
      };

      function normalizeLang(raw) {
        return String(raw || '').trim().toLowerCase().replace(/^language-/, '');
      }

      function langLabel(raw) {
        const lang = normalizeLang(raw);
        if (!lang || lang === 'plaintext' || lang === 'text' || lang === 'txt') return 'Plain text';
        return LABEL_BY_LANG[lang] || lang;
      }

      function langExtension(raw) {
        const lang = normalizeLang(raw);
        return EXT_BY_LANG[lang] || 'txt';
      }

      function detectLanguage(pre) {
        const code = pre.querySelector('code');
        const cls = (code && code.className) || pre.className || '';
        const match = /(?:^|\s)lang(?:uage)?-([^\s]+)/i.exec(cls);
        return match ? normalizeLang(match[1]) : '';
      }

      function codeTextOf(pre) {
        const code = pre.querySelector('code');
        return (code || pre).textContent || '';
      }

      function flashCopied(button) {
        if (button._copyResetTimer) clearTimeout(button._copyResetTimer);
        button.textContent = 'Copied';
        button.classList.add('copied');
        button._copyResetTimer = setTimeout(() => {
          button.textContent = 'Copy';
          button.classList.remove('copied');
          button._copyResetTimer = null;
        }, COPY_RESET_MS);
      }

      function legacyCopy(text) {
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        let ok = false;
        try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
        area.remove();
        return ok;
      }

      function copyCode(button, text) {
        const failed = () => {
          if (typeof showToast === 'function') showToast('Unable to copy code', 'error');
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(
            () => flashCopied(button),
            () => { if (legacyCopy(text)) flashCopied(button); else failed(); }
          );
        } else if (legacyCopy(text)) {
          flashCopied(button);
        } else {
          failed();
        }
      }

      function downloadCode(pre, rawLang) {
        const blob = new Blob([codeTextOf(pre)], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'code.' + langExtension(rawLang);
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }

      function makeButton(className, label, ariaLabel) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'code-block-btn ' + className;
        button.textContent = label;
        button.setAttribute('aria-label', ariaLabel);
        return button;
      }

      function enhancePre(pre) {
        if (pre.closest('.code-block')) return;
        if (!pre.closest('.ai-message-content')) return;
        const rawLang = detectLanguage(pre);

        const block = document.createElement('div');
        block.className = 'code-block';

        const header = document.createElement('div');
        header.className = 'code-block-header';

        const label = document.createElement('span');
        label.className = 'code-block-lang';
        label.textContent = langLabel(rawLang);

        const actions = document.createElement('div');
        actions.className = 'code-block-actions';

        const copyBtn = makeButton('code-block-copy', 'Copy', 'Copy code block');
        copyBtn.addEventListener('click', () => copyCode(copyBtn, codeTextOf(pre)));

        const downloadBtn = makeButton('code-block-download', 'Download', 'Download code block');
        downloadBtn.addEventListener('click', () => downloadCode(pre, rawLang));

        actions.append(copyBtn, downloadBtn);
        header.append(label, actions);

        pre.parentNode.insertBefore(block, pre);
        block.append(header, pre);
        // feat-artifacts.js adds an Open button for html/svg/markdown blocks.
        if (globalThis.FeatArtifacts && typeof globalThis.FeatArtifacts.attach === 'function') {
          globalThis.FeatArtifacts.attach(block, pre, rawLang);
        }
        // feat-code-exec.js adds a Run button for javascript/python blocks.
        if (globalThis.FeatCodeExec && typeof globalThis.FeatCodeExec.attach === 'function') {
          globalThis.FeatCodeExec.attach(block, pre, rawLang);
        }
      }

      function enhance(container) {
        const root = container && container.querySelectorAll ? container : document;
        root.querySelectorAll('.ai-message-content pre').forEach(enhancePre);
      }

      function init() {
        if (typeof document === 'undefined') return;
        const chatBox = document.getElementById('chat-box') || document.body;
        enhance(chatBox);
        if (typeof MutationObserver === 'undefined') return;
        // Runs as a microtask right after marked.parse's innerHTML write, so
        // headers land before the next paint and never stack on re-renders.
        new MutationObserver(() => enhance(chatBox))
          .observe(chatBox, { childList: true, subtree: true });
      }

      globalThis.CodeBlocks = { enhance, langLabel, langExtension, COPY_RESET_MS, EXT_BY_LANG };

      if (typeof document !== 'undefined') {
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
        else init();
      }
    })();
