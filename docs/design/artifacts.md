# Artifacts / Canvas side panel (item 3.1)

## Scope

Fenced code blocks in **assistant** messages whose language is `html`, `svg`, or
`markdown` (alias `md`) get an **Open** button in the existing code-block header.
`jsx`, `react`, `tsx` and every other language are deliberately **not** artifacts and
get no button — they stay plain code blocks.

The button opens a right-hand panel with:

- **Preview | Code** tabs (role=tablist, arrow keys move between tabs).
- **Copy** and **Download** for the current artifact (`artifact.html|svg|md`).
- **Close**; `Escape` also closes and focus returns to the code block's Open button.
- **Version** dropdown when the stored message has more than one response version
  (regenerate). The artifact is matched across versions by slot (`kind:ordinal`, e.g.
  `html:0`, the first HTML block); a version that has no block in that slot shows a
  short "not included in version N" notice instead of guessing.

Implementation is `public/js/feat-artifacts.js` (classic script, no build step) plus a
one-line hook in `feat-code-blocks.js` (`FeatArtifacts.attach(block, pre, rawLang)`)
and CSS appended to `public/css/app.css`.

## Security model

All model output is treated as hostile.

- HTML/SVG artifacts render in an `<iframe sandbox="allow-scripts">` — **only**
  `allow-scripts`: no `allow-same-origin`, no top navigation, no forms, no popups,
  no downloads. The iframe origin is opaque, so `parent.document`, cookies and
  `localStorage` of chat.uft1.com throw `SecurityError`.
- The iframe document is delivered via `srcdoc`, built by `buildSrcdoc()`: a CSP
  `<meta>` is the first thing in `<head>`, before any artifact bytes:
  `default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'`.
  Inline scripts/styles still run; `fetch`, XHR, WebSocket, external scripts/styles,
  frames and media are blocked, and no request can reach the app origin.
- Markdown artifacts are parsed with the app's own `marked` (lazy-loaded CDN build).
  The resulting HTML is rendered **inside the same sandboxed iframe** (with a small
  theme-aware stylesheet), never injected into the app document, because marked
  passes raw HTML through. Math inside a markdown artifact is not KaTeX-rendered
  inside the iframe (it shows the TeX source).
- Code tab uses `textContent` (+ Prism only for known grammars), never `innerHTML`.
- CSP meta tags cannot loosen our policy (multiple policies intersect), and the
  wrapper's meta always parses first.

Verified in headless Chromium: a script inside the HTML artifact that tries
`parent.document`, `localStorage` and `fetch` fails all three.

## UX and state

- Desktop: fixed right panel `min(560px, 48vw)`; while open the chat container reserves
  that width and the fixed input bar stops at the panel edge.
- Mobile (`<= 768px`, tested at 390px): full-screen sheet (`inset: 0`).
- Light and dark themes use the existing CSS tokens; HTML/SVG preview canvas is white
  (unstyled SVG/HTML stays readable), markdown preview follows the app theme and
  re-renders on theme toggle.
- Panel state (open, which message/artifact slot, active tab, selected version) is kept
  in memory per conversation id — a `Map`, never `localStorage`/D1. Switching
  conversations hides the panel or restores that conversation's open artifact; reloading
  the page forgets it. The `switchConversation` global is wrapped once to restore
  after messages render.
- Textarea stays instant-write: this script does no network or storage work on load.

## Deliberately not included

- No JSX/React/TSX compilation or bundling, no npm imports inside previews.
- No editing in the panel (no live code editor / split view / hot reload).
- No server-side storage, sharing, or persistence of artifacts or panel state.
- No sandboxed code execution, image generation, or voice (items 3.2–3.4).
- No cross-message artifact library; one artifact per code block.
- No network in previews: CDN scripts, remote images, fonts and `fetch` are blocked
  by design.
- Known limit: the pure fence scanner used for other response versions handles
  top-level fences (up to 3 spaces) and tilde fences, not fences nested inside
  blockquotes/lists; the active version always uses the exact DOM code text.
