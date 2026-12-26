// Sandboxed code execution (item 3.2). Assistant code blocks in javascript/js or
// python/py get a Run button in the code-block header; code runs only inside an
// opaque-origin iframe with sandbox="allow-scripts" and output is posted back to
// the parent with a per-run nonce. Python uses Pyodide (pinned version) loaded
// in a Blob-URL worker inside the sandbox. Nothing leaves the browser. See
// docs/design/code-execution.md. Pure helpers are exported on
// globalThis.FeatCodeExec for Node unit tests.
(function () {
  'use strict';

  const CHANNEL = 'chat-code-exec';
  const SANDBOX = 'allow-scripts';
  const MAX_OUTPUT = 20000;
  const TIMEOUT_MS = 10000;
  const LOAD_TIMEOUT_MS = 30000;
  const TRUNCATION_MARK = '\n… [output truncated at ' + MAX_OUTPUT + ' characters]';
  const PYODIDE_VERSION = '314.0.8';
  const PYODIDE_BASE = 'https://cdn.jsdelivr.net/pyodide/v' + PYODIDE_VERSION + '/full/';
  const LANG_BY_ALIAS = { javascript: 'javascript', js: 'javascript', python: 'python', py: 'python' };

  const JS_CSP = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'";
  const PYTHON_CSP = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' https://cdn.jsdelivr.net; connect-src https://cdn.jsdelivr.net; worker-src blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src 'none'; object-src 'none'; frame-src 'none'";

  function normalizeLang(raw) {
    return String(raw == null ? '' : raw).trim().toLowerCase()
      .replace(/^language-/, '').split(/\s+/)[0] || '';
  }

  // 'javascript' | 'python' | null
  function execLang(raw) {
    return LANG_BY_ALIAS[normalizeLang(raw)] || null;
  }

  function escapeAttr(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // JS literal safe to embed inside a <script> element.
  function scriptJson(value) {
    return JSON.stringify(value == null ? '' : value)
      .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
      .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  }

  function makeNonce() {
    const bytes = new Uint8Array(16);
    if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
      globalThis.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    let out = '';
    for (let j = 0; j < bytes.length; j++) out += (bytes[j] < 16 ? '0' : '') + bytes[j].toString(16);
    return out;
  }

  function jsBootstrapSource(nonce, code) {
    return [
      '(function(){',
      'var NONCE=' + scriptJson(nonce) + ';',
      'var CODE=' + scriptJson(code) + ';',
      'var CHANNEL=' + scriptJson(CHANNEL) + ';',
      'var MAX=' + MAX_OUTPUT + ';',
      'function post(m){m.channel=CHANNEL;m.nonce=NONCE;try{parent.postMessage(m,"*")}catch(e){}}',
      'function errText(e){try{return (e&&e.name?e.name:"Error")+(e&&e.message?": "+e.message:"")}catch(x){return "Error"}}',
      'function fmt(v){',
      'if(typeof v==="string")return v;',
      'if(v===undefined)return "undefined";',
      'if(v===null)return "null";',
      'if(typeof v==="function")return String(v);',
      'if(typeof v==="object"){',
      'if(v instanceof Error)return errText(v);',
      'try{var seen=[];var s=JSON.stringify(v,function(k,val){if(typeof val==="object"&&val!==null){if(seen.indexOf(val)!==-1)return "[Circular]";seen.push(val);}return val;});if(typeof s==="string")return s;}catch(e){}',
      'try{return String(v);}catch(e){}',
      'return "[object]";',
      '}',
      'return String(v);',
      '}',
      'function send(type,text,uncaught){',
      'text=String(text);if(text.length>MAX)text=text.slice(0,MAX);',
      'var m={type:type,text:text};if(uncaught)m.uncaught=true;post(m);',
      '}',
      '["log","info","debug","warn","error","table"].forEach(function(level){',
      'console[level]=function(){',
      'var args=Array.prototype.slice.call(arguments).map(fmt).join(" ");',
      'send((level==="warn"||level==="error")?"stderr":"stdout",args+"\\n");',
      '};',
      '});',
      'window.addEventListener("error",function(e){',
      'var msg=e&&e.error?errText(e.error):(e&&e.message?e.message:"Script error");',
      'if(e&&e.lineno)msg+=" (line "+e.lineno+")";',
      'send("stderr","Uncaught "+msg+"\\n",true);',
      '});',
      'window.addEventListener("unhandledrejection",function(e){',
      'send("stderr","Uncaught (in promise) "+fmt(e&&e.reason)+"\\n",true);',
      '});',
      'var ok=true;',
      'try{(0,eval)(CODE);}catch(err){ok=false;send("stderr","Uncaught "+errText(err)+"\\n",true);}',
      'post({type:"done",ok:ok});',
      '})();'
    ].join('\n');
  }

  function pythonWorkerSource(nonce, code) {
    return [
      '(function(){',
      'var NONCE=' + scriptJson(nonce) + ';',
      'var CODE=' + scriptJson(code) + ';',
      'var BASE=' + scriptJson(PYODIDE_BASE) + ';',
      'var CHANNEL=' + scriptJson(CHANNEL) + ';',
      'var MAX=' + MAX_OUTPUT + ';',
      'function post(m){m.channel=CHANNEL;m.nonce=NONCE;postMessage(m);}',
      'function errMsg(e){try{return e&&e.message?e.message:String(e)}catch(x){return "error"}}',
      'function send(type,text,uncaught){',
      'text=String(text);if(text.length>MAX)text=text.slice(0,MAX);',
      'var m={type:type,text:text};if(uncaught)m.uncaught=true;post(m);',
      '}',
      'function fail(msg){post({type:"fatal",message:"Failed to load Python runtime: "+msg+". Check your connection and try again."});}',
      'try{importScripts(BASE+"pyodide.js");}catch(e){fail(errMsg(e));return;}',
      'if(typeof loadPyodide!=="function"){fail("loader missing");return;}',
      'loadPyodide({indexURL:BASE}).then(function(pyodide){',
      'post({type:"ready"});',
      'pyodide.setStdout({batched:function(line){send("stdout",String(line)+"\\n");}});',
      'pyodide.setStderr({batched:function(line){send("stderr",String(line)+"\\n");}});',
      'return pyodide.runPythonAsync(CODE).then(function(result){',
      'if(result!==undefined&&result!==null){',
      'try{var s=String(result);if(s&&s!=="None")send("stdout",s+"\\n");}catch(e){}',
      'try{if(typeof result.destroy==="function")result.destroy();}catch(e){}',
      '}',
      'post({type:"done",ok:true});',
      '},function(err){',
      'send("stderr",errMsg(err)+"\\n",true);',
      'post({type:"done",ok:false});',
      '});',
      '},function(err){fail(errMsg(err));});',
      '})();'
    ].join('\n');
  }

  function pythonBootstrapSource(nonce, code) {
    return [
      '(function(){',
      'var NONCE=' + scriptJson(nonce) + ';',
      'var SRC=' + scriptJson(pythonWorkerSource(nonce, code)) + ';',
      'var CHANNEL=' + scriptJson(CHANNEL) + ';',
      'function post(m){try{parent.postMessage(m,"*")}catch(e){}}',
      'try{',
      'var url=URL.createObjectURL(new Blob([SRC],{type:"text/javascript"}));',
      'var worker=new Worker(url);',
      'worker.onmessage=function(ev){',
      'var d=ev&&ev.data;',
      'if(d&&d.channel===CHANNEL&&d.nonce===NONCE)post(d);',
      '};',
      'worker.onerror=function(ev){',
      'post({channel:CHANNEL,nonce:NONCE,type:"fatal",message:"Failed to load Python runtime: "+(ev&&ev.message?ev.message:"worker error")+". Check your connection and try again."});',
      '};',
      '}catch(e){',
      'post({channel:CHANNEL,nonce:NONCE,type:"fatal",message:"Could not start Python runtime: "+(e&&e.message?e.message:String(e))});',
      '}',
      '})();'
    ].join('\n');
  }

  // Full document for the sandboxed iframe. CSP meta is early in <head>, before
  // any script; code is only embedded as an escaped JS string literal.
  function buildSrcdoc(lang, code, nonce) {
    const safeLang = execLang(lang) || (normalizeLang(lang) === 'python' ? 'python' : 'javascript');
    const csp = safeLang === 'python' ? PYTHON_CSP : JS_CSP;
    const source = safeLang === 'python'
      ? pythonBootstrapSource(nonce, code)
      : jsBootstrapSource(nonce, code);
    return '<!DOCTYPE html><html data-code-exec="' + safeLang + '"><head><meta charset="utf-8">' +
      '<meta http-equiv="Content-Security-Policy" content="' + escapeAttr(csp) + '">' +
      '</head><body><script>' + source + '</script></body></html>';
  }

  // Validate one iframe message: source must be that run's iframe window and the
  // payload must carry the matching channel + nonce and a known shape.
  function validateMessage(data, source, expectedSource, nonce) {
    if (!expectedSource || !source || source !== expectedSource) return null;
    if (!nonce || typeof nonce !== 'string') return null;
    if (!data || typeof data !== 'object') return null;
    if (data.channel !== CHANNEL || data.nonce !== nonce) return null;
    const type = data.type;
    if (type === 'stdout' || type === 'stderr') {
      if (typeof data.text !== 'string') return null;
      return { type: type, text: data.text, uncaught: data.uncaught === true };
    }
    if (type === 'done') {
      if (typeof data.ok !== 'boolean') return null;
      return { type: 'done', ok: data.ok };
    }
    if (type === 'ready') return { type: 'ready' };
    if (type === 'fatal') {
      if (typeof data.message !== 'string') return null;
      return { type: 'fatal', message: data.message };
    }
    return null;
  }

  function createOutputState(maxChars) {
    const max = (typeof maxChars === 'number' && maxChars > 0) ? Math.floor(maxChars) : MAX_OUTPUT;
    return { max: max, entries: [], length: 0, truncated: false };
  }

  // Append output while keeping total text (including truncation marker) <= max.
  // Returns the appended text ('' once the cap is reached).
  function appendCapped(state, kind, chunk) {
    if (!state || state.truncated) return '';
    const k = kind === 'stderr' ? 'stderr' : (kind === 'system' ? 'system' : 'stdout');
    const raw = String(chunk == null ? '' : chunk);
    if (!raw) return '';
    const mark = TRUNCATION_MARK.length > state.max ? TRUNCATION_MARK.slice(0, state.max) : TRUNCATION_MARK;
    const room = state.max - mark.length - state.length;
    let text = raw;
    let truncatedNow = false;
    if (text.length > room) {
      text = room > 0 ? text.slice(0, room) : '';
      truncatedNow = true;
    }
    if (text) {
      const last = state.entries[state.entries.length - 1];
      if (last && last.kind === k) last.text += text;
      else state.entries.push({ kind: k, text: text });
      state.length += text.length;
    }
    if (truncatedNow) {
      state.truncated = true;
      const tail = state.entries[state.entries.length - 1];
      if (tail && tail.kind === 'system') tail.text += mark;
      else state.entries.push({ kind: 'system', text: mark });
      state.length += mark.length;
    }
    return text;
  }

  const STATUS_TEXT = {
    loading: 'Loading Python runtime (~10 MB, once)',
    running: 'Running…',
    done: 'Done',
    error: 'Error',
    timeout: 'Timed out after 10s',
    stopped: 'Stopped',
    'load-error': 'Could not load Python runtime'
  };

  globalThis.FeatCodeExec = {
    CHANNEL: CHANNEL,
    SANDBOX: SANDBOX,
    MAX_OUTPUT: MAX_OUTPUT,
    TIMEOUT_MS: TIMEOUT_MS,
    LOAD_TIMEOUT_MS: LOAD_TIMEOUT_MS,
    TRUNCATION_MARK: TRUNCATION_MARK,
    PYODIDE_VERSION: PYODIDE_VERSION,
    PYODIDE_BASE: PYODIDE_BASE,
    JS_CSP: JS_CSP,
    PYTHON_CSP: PYTHON_CSP,
    normalizeLang: normalizeLang,
    execLang: execLang,
    makeNonce: makeNonce,
    buildSrcdoc: buildSrcdoc,
    validateMessage: validateMessage,
    createOutputState: createOutputState,
    appendCapped: appendCapped
  };

  if (typeof document === 'undefined' || typeof window === 'undefined') return;

  // --- Browser-only UI -----------------------------------------------------

  const activeRuns = new Map(); // nonce -> run

  function now() {
    return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  }

  function elapsed(run) {
    return ((now() - (run.execStart || run.startedAt)) / 1000).toFixed(2) + 's';
  }

  function preLang(pre) {
    const code = pre.querySelector('code');
    const cls = (code && code.className) || pre.className || '';
    const m = /(?:^|\s)lang(?:uage)?-([^\s]+)/i.exec(cls);
    return m ? m[1] : '';
  }

  function codeTextOf(pre) {
    const code = pre.querySelector('code');
    return (code || pre).textContent || '';
  }

  function setStatus(ui, key) {
    ui.panel.dataset.status = key;
    ui.statusEl.textContent = STATUS_TEXT[key] || key;
  }

  function setMeta(ui, text) {
    ui.metaEl.textContent = text || '';
  }

  function applyCollapsed(ui) {
    ui.outputEl.hidden = ui.collapsed;
    ui.collapseBtn.textContent = ui.collapsed ? 'Show' : 'Hide';
    ui.collapseBtn.setAttribute('aria-expanded', ui.collapsed ? 'false' : 'true');
  }

  function syncOutput(ui) {
    const entries = ui.state.entries;
    const out = ui.outputEl;
    while (out.childNodes.length > entries.length) out.lastChild.remove();
    for (let i = 0; i < entries.length; i++) {
      let node = out.childNodes[i];
      if (!node) {
        node = document.createElement('span');
        out.appendChild(node);
      }
      const cls = 'code-exec-line code-exec-' + entries[i].kind;
      if (node.className !== cls) node.className = cls;
      if (node.textContent !== entries[i].text) node.textContent = entries[i].text;
    }
    out.scrollTop = out.scrollHeight;
  }

  function appendOutput(run, kind, text) {
    const ui = run.ui;
    appendCapped(ui.state, kind, text);
    syncOutput(ui);
  }

  function destroyRun(run) {
    if (run.execTimer) { clearTimeout(run.execTimer); run.execTimer = null; }
    if (run.loadTimer) { clearTimeout(run.loadTimer); run.loadTimer = null; }
    activeRuns.delete(run.nonce);
    if (run.iframe) {
      try { run.iframe.remove(); } catch (e) {}
      run.iframe = null;
    }
  }

  function finishRun(ui, run, statusKey, metaText) {
    run.active = false;
    destroyRun(run);
    setStatus(ui, statusKey);
    setMeta(ui, metaText);
    ui.stopBtn.hidden = true;
    if (ui.btn) ui.btn.disabled = false;
  }

  function stopRun(ui, statusKey, silent) {
    const run = ui.run;
    if (!run) return;
    const wasActive = run.active;
    run.active = false;
    run.finished = true;
    destroyRun(run);
    if (!silent && wasActive) {
      setStatus(ui, statusKey || 'stopped');
      setMeta(ui, 'stopped · ' + elapsed(run));
      ui.stopBtn.hidden = true;
      if (ui.btn) ui.btn.disabled = false;
    }
  }

  function onTimeout(run) {
    if (!run.active) return;
    const ui = run.ui;
    if (run.finished) {
      // Already completed; this was only the cleanup deadline for async JS.
      run.active = false;
      destroyRun(run);
      if (ui.run === run) ui.run = null;
      return;
    }
    run.active = false;
    run.finished = true;
    destroyRun(run);
    appendOutput(run, 'system', '\n[Execution timed out after 10 seconds — sandbox stopped]\n');
    setStatus(ui, 'timeout');
    setMeta(ui, 'timed out · ' + elapsed(run));
    ui.stopBtn.hidden = true;
    if (ui.btn) ui.btn.disabled = false;
  }

  function onLoadTimeout(run) {
    if (!run.active || run.execStart) return;
    finishRun(run.ui, run, 'load-error', 'exit 1 · ' + elapsed(run));
    appendOutput(run, 'stderr', 'Loading the Python runtime timed out after 30s. Check your connection and try again.\n');
  }

  function handleMessage(run, msg) {
    if (!run.active) return;
    const ui = run.ui;
    if (msg.type === 'stdout' || msg.type === 'stderr') {
      appendOutput(run, msg.type, msg.text);
      if (msg.uncaught && run.finished && run.ok) {
        run.ok = false;
        setStatus(ui, 'error');
        setMeta(ui, 'exit 1 · ' + elapsed(run));
      }
      return;
    }
    if (msg.type === 'ready') {
      if (run.execStart) return;
      if (run.loadTimer) { clearTimeout(run.loadTimer); run.loadTimer = null; }
      run.execStart = now();
      setStatus(ui, 'running');
      run.execTimer = setTimeout(function () { onTimeout(run); }, TIMEOUT_MS);
      return;
    }
    if (msg.type === 'fatal') {
      run.active = false;
      run.finished = true;
      destroyRun(run);
      appendOutput(run, 'stderr', msg.message + '\n');
      setStatus(ui, 'load-error');
      setMeta(ui, 'exit 1 · ' + elapsed(run));
      ui.stopBtn.hidden = true;
      if (ui.btn) ui.btn.disabled = false;
      return;
    }
    if (msg.type === 'done') {
      if (run.finished) return;
      run.finished = true;
      run.ok = msg.ok;
      const meta = 'exit ' + (msg.ok ? 0 : 1) + ' · ' + elapsed(run);
      if (msg.ok) {
        setStatus(ui, 'done');
        setMeta(ui, meta);
      } else {
        setStatus(ui, 'error');
        setMeta(ui, meta);
      }
      if (ui.btn) ui.btn.disabled = false;
      if (run.lang === 'python') {
        run.active = false;
        destroyRun(run);
      }
      // JS keeps its iframe for late async output; the 10s timer cleans it up.
      ui.stopBtn.hidden = true;
    }
  }

  function onWindowMessage(event) {
    const data = event.data;
    if (!data || typeof data !== 'object' || data.channel !== CHANNEL) return;
    const run = activeRuns.get(data.nonce);
    if (!run || !run.iframe) return;
    const msg = validateMessage(data, event.source, run.iframe.contentWindow, run.nonce);
    if (!msg) return;
    handleMessage(run, msg);
  }

  function resetOutput(ui) {
    stopRun(ui, 'stopped', true);
    ui.run = null;
    ui.state = createOutputState();
    ui.outputEl.replaceChildren();
    ui.collapsed = false;
    applyCollapsed(ui);
  }

  function clearRun(ui) {
    stopRun(ui, 'stopped', true);
    ui.run = null;
    ui.state = createOutputState();
    ui.outputEl.replaceChildren();
    ui.panel.hidden = true;
    ui.stopBtn.hidden = true;
    ui.collapsed = false;
    applyCollapsed(ui);
    if (ui.btn) ui.btn.disabled = false;
  }

  function ensureUi(block, lang, btn) {
    if (block._execUi) {
      block._execUi.btn = btn;
      return block._execUi;
    }
    const panel = document.createElement('div');
    panel.className = 'code-exec-panel';
    panel.hidden = true;
    panel.innerHTML =
      '<div class="code-exec-header">' +
        '<span class="code-exec-status" role="status"></span>' +
        '<span class="code-exec-meta"></span>' +
        '<div class="code-exec-actions">' +
          '<button type="button" class="code-exec-btn code-exec-stop" hidden>Stop</button>' +
          '<button type="button" class="code-exec-btn code-exec-collapse" aria-expanded="true">Hide</button>' +
          '<button type="button" class="code-exec-btn code-exec-clear">Clear</button>' +
        '</div>' +
      '</div>' +
      '<div class="code-exec-output" role="log" aria-live="polite" tabindex="0"></div>';
    block.appendChild(panel);
    const ui = {
      panel: panel,
      statusEl: panel.querySelector('.code-exec-status'),
      metaEl: panel.querySelector('.code-exec-meta'),
      stopBtn: panel.querySelector('.code-exec-stop'),
      collapseBtn: panel.querySelector('.code-exec-collapse'),
      clearBtn: panel.querySelector('.code-exec-clear'),
      outputEl: panel.querySelector('.code-exec-output'),
      run: null,
      lang: lang,
      btn: btn,
      collapsed: false,
      state: createOutputState()
    };
    ui.collapseBtn.addEventListener('click', function () {
      ui.collapsed = !ui.collapsed;
      applyCollapsed(ui);
    });
    ui.clearBtn.addEventListener('click', function () { clearRun(ui); });
    ui.stopBtn.addEventListener('click', function () { stopRun(ui, 'stopped', false); });
    block._execUi = ui;
    return ui;
  }

  function runBlock(block, pre, lang, btn) {
    const ui = ensureUi(block, lang, btn);
    resetOutput(ui);
    ui.panel.hidden = false;
    ui.stopBtn.hidden = false;
    btn.disabled = true;
    setStatus(ui, lang === 'python' ? 'loading' : 'running');
    setMeta(ui, '');

    const nonce = makeNonce();
    const run = {
      nonce: nonce,
      lang: lang,
      ui: ui,
      active: true,
      finished: false,
      ok: null,
      startedAt: now(),
      execStart: lang === 'python' ? null : now(),
      execTimer: null,
      loadTimer: null,
      iframe: null
    };
    ui.run = run;

    const iframe = document.createElement('iframe');
    iframe.className = 'code-exec-frame';
    iframe.setAttribute('sandbox', SANDBOX);
    iframe.setAttribute('referrerpolicy', 'no-referrer');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.setAttribute('title', 'Code execution sandbox');
    iframe.tabIndex = -1;
    run.iframe = iframe;
    activeRuns.set(nonce, run);
    ui.panel.appendChild(iframe);
    if (lang === 'python') {
      run.loadTimer = setTimeout(function () { onLoadTimeout(run); }, LOAD_TIMEOUT_MS);
    } else {
      run.execTimer = setTimeout(function () { onTimeout(run); }, TIMEOUT_MS);
    }
    iframe.srcdoc = buildSrcdoc(lang, codeTextOf(pre), nonce);
  }

  // Called by feat-code-blocks.js after it wraps a <pre> in a .code-block.
  function attach(block, pre, rawLang) {
    if (!block || !pre) return;
    if (block.querySelector('.code-block-run')) return;
    const lang = execLang(rawLang);
    if (!lang) return;
    const actions = block.querySelector('.code-block-header .code-block-actions');
    if (!actions) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'code-block-btn code-block-run';
    btn.textContent = 'Run';
    btn.setAttribute('aria-label', 'Run ' + lang + ' code');
    btn.addEventListener('click', function () { runBlock(block, pre, lang, btn); });
    actions.insertBefore(btn, actions.firstChild);
    block.dataset.execLang = lang;
  }

  function scanExisting() {
    document.querySelectorAll('.ai-message-content .code-block > pre').forEach(function (pre) {
      const block = pre.closest('.code-block');
      const raw = preLang(pre);
      if (block && execLang(raw) && !block.querySelector('.code-block-run')) attach(block, pre, raw);
    });
  }

  function cleanupDetachedRuns() {
    if (!activeRuns.size) return;
    activeRuns.forEach(function (run) {
      const panel = run.ui && run.ui.panel;
      if (!panel || !panel.isConnected) {
        run.active = false;
        run.finished = true;
        destroyRun(run);
        if (run.ui && run.ui.run === run) run.ui.run = null;
      }
    });
  }

  function init() {
    window.addEventListener('message', onWindowMessage);
    scanExisting();
    if (typeof MutationObserver === 'undefined') return;
    new MutationObserver(function () {
      cleanupDetachedRuns();
      scanExisting();
    }).observe(document.body, { childList: true, subtree: true });
  }

  Object.assign(globalThis.FeatCodeExec, { attach: attach });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
