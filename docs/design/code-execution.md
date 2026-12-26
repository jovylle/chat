# Sandboxed code execution (item 3.2)

## Scope

Fenced code blocks in **assistant** messages whose language is `javascript`/`js` or
`python`/`py` get a **Run** button in the existing code-block header (same hook point as
artifacts: `feat-code-blocks.js` calls `FeatCodeExec.attach(block, pre, rawLang)`). Every
other language stays a plain code block. Implementation is client-only:
`public/js/feat-code-exec.js` (classic script, no build step), a one-line hook in
`feat-code-blocks.js`, and CSS appended to `public/css/app.css`. Nothing is sent to the
Worker; code and output stay in the browser.

## Runtimes

- **JavaScript** runs directly in a sandboxed iframe (`srcdoc`, opaque origin). A
  bootstrap script captures `console.log/info/debug/warn/error/table`, `error` events and
  `unhandledrejection`, and posts output to the parent via `postMessage`.
- **Python** runs on **Pyodide 314.0.8** (latest stable on npm/jsDelivr at build time),
  lazy-loaded on first Run from the pinned path
  `https://cdn.jsdelivr.net/pyodide/v314.0.8/full/` (~10 MB runtime wasm + stdlib, cached
  by the browser). It is loaded inside a classic **Web Worker created from a Blob URL**
  inside the same kind of sandboxed iframe, so killing an infinite loop is deterministic:
  the parent destroys the iframe and the worker is terminated. `stdout`/`stderr` are
  captured through Pyodide's batched stdout/stderr hooks; exceptions are shown as stderr
  and exit 1.
- **Version pinning, no SRI:** the Pyodide URL is pinned to an exact version. Subresource
  integrity is not practical because `loadPyodide()` fetches the wasm, stdlib zip and
  package files dynamically with paths derived at runtime; pinning the loader alone would
  not protect those assets. The CSP below restricts where the runtime (and any Python
  code) can load from to that single jsDelivr origin.
- `matplotlib`, `pandas` and other packages are **not** preloaded. Importing a package
  that is not part of the base runtime raises the normal `ModuleNotFoundError` (shown in
  the output panel). `micropip` is not called automatically; trying to install from PyPI
  fails because CSP blocks non-jsDelivr connections.

## Security model

All model output and user code are hostile.

- Every run gets a fresh `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer">`
  — **only** `allow-scripts`: no `allow-same-origin`, forms, popups, top navigation,
  downloads or modals. The iframe origin is opaque, so `parent.document`, cookies and
  `localStorage` of chat.uft1.com throw `SecurityError`.
- JS CSP: `default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; ...; connect-src 'none'`.
  `'unsafe-eval'` is only so the bootstrap can `eval` the user code inside the sandbox;
  network (`fetch`, XHR, WebSocket, beacons, external scripts/styles/frames) is blocked,
  including requests to the app origin.
- Python CSP: same as JS except `script-src` allows `https://cdn.jsdelivr.net` (loader)
  and `worker-src blob:` (the runtime worker), and `connect-src` is **only**
  `https://cdn.jsdelivr.net` so Pyodide can download its own assets. Python code cannot
  reach the app origin or any other host.
- User code is embedded in `srcdoc` via JSON with `<`, `>`, `&`, U+2028/U+2029 escaped,
  so a `</script>` in a code block cannot break out of the bootstrap; the CSP `<meta>` is
  parsed before any code.
- Messages from the iframe are accepted only when `event.source === iframe.contentWindow`,
  `data.channel === 'chat-code-exec'`, `data.nonce` equals the per-run random nonce, and
  the message shape is valid (strict allowlist). Output is rendered with `textContent`
  only, never `innerHTML`; nothing from messages is evaluated or used as markup.
- Parent destroys the iframe on timeout, Stop, Clear, re-run, or when the code block is
  removed during streaming/re-render; the iframe is never reused across runs.

## Limits

- **10 s wall-clock execution timeout** per run: the parent timer fires even while the
  iframe is in an infinite loop and destroys the iframe (terminating the Python worker),
  marking the run "Timed out after 10s". For Python, the 10 s starts when the runtime
  reports ready; loading the runtime has its own 30 s timeout and a clear error message.
- **Output cap: 20,000 characters** across stdout+stderr+system lines. Once reached, output
  is truncated with a visible marker and further output is dropped (enforced in the
  parent; child messages are also capped per message).
- No persistence of code edits or output; no stdin/`input()`; one run per block at a time.
- Async JS output (timers/promises) is still accepted after synchronous completion until
  the 10 s cleanup destroys the iframe; uncaught async errors flip the exit status to 1.
- Known limit: console output written in the same synchronous turn *before* an unyielding
  infinite loop is not delivered (Chromium does not flush the sandbox's `postMessage`
  until the frame yields). The loop is still killed at 10 s with the timeout notice; output
  from earlier turns / async code is delivered normally.

## UX

- **Run** sits first in the code-block actions (styled like the artifact Open button).
  While running the Run button is disabled and a **Stop** button appears.
- The output panel appears under the code block (`.code-exec-panel`): status line
  ("Loading Python runtime (~10 MB, once)" → "Running…" → "Done"/"Error"/"Timed out after
  10s"/"Stopped"/"Could not load Python runtime"), `exit 0/1 · 1.23s` metadata,
  Collapse/Hide, Clear (stops, clears and hides the panel) and Stop. Re-running replaces
  the previous output. stdout is normal light text, stderr is red, system notices muted;
  the panel uses the dark code-block palette in both light and dark themes (code blocks
  stay dark in light mode). Works at 390 px (actions wrap).
- Streaming re-renders and restored conversations: the Run button is added only in
  `enhancePre` when the block is created, guarded against duplicates, and a MutationObserver
  cleans up runs whose panel was detached. No network or storage work at page load, so
  the textarea stays instant-write.

## Deliberately not included

- No other languages (TS/JSX/Java/C/…), no compilation or bundling.
- No automatic package installation, no numpy/pandas/matplotlib preload, no pip mirror.
- No file system, network APIs, stdin, graphics/canvas output, or background runs.
- No server-side execution, no Worker/D1 changes, no persistence/history/sharing of
  output, no execution of user-authored messages (assistant code blocks only).
