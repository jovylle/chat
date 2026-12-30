# Chat Assistant Box — Agent Guide

> AI-readable codebase guide for any agent (Claude, GPT, Gemini, Copilot, etc.).
> Keep this file up to date when adding features or changing conventions.

## What this project is

**Chat Assistant Box** is a multi-turn AI chat web app hosted at [https://chat.uft1.com](https://chat.uft1.com).

- Static frontend (vanilla JS/HTML/CSS) served from `public/`
- One **Cloudflare Worker** (`worker/`) that serves the static app *and* the `/api/*`
  backend, calling our **llm-gateway** with **streaming** responses
- Optional **username/password accounts** with cross-device conversation sync (D1);
  **guest mode** (no login, all state in `localStorage`) is always preserved
- PWA-ready (manifest + service worker) with a Google Play Android TWA (AAB in `releases/`)

No frontend framework. No frontend build step. What's in `public/` is what ships. The
frontend is `public/index.html` (HTML shell only), `public/css/app.css`, and classic
(non-module) scripts in `public/js/`, loaded with `defer` in a fixed order from
`index.html`. Core files come first (`models-and-state`, `storage-and-sync`, `chat-stream`,
`render-and-markdown`), then `feat-*.js` feature files, then `ui-events.js` (init). Only
the **Worker** is bundled (by wrangler/esbuild).

---

## Tech stack

| Layer | Technology |
|---|---|
| Frontend | Vanilla JS, HTML5, CSS (no framework; `public/css/app.css` + classic scripts in `public/js/`) |
| Markdown rendering | `marked.js` (lazy-loaded from CDN on first message) |
| Syntax highlighting | `prism.js` (local, `public/prism.js` + `public/prism.css`) |
| Icons | Font Awesome 6.5 (CDN, loaded non-blocking) |
| Backend | Cloudflare Worker (ES modules, `worker/`), **zero runtime deps** |
| AI gateway | Plain `fetch` to llm-gateway's OpenAI-compatible `/v1/chat/completions`; chat text may be processed by Google Gemini, Groq, Cloudflare Workers AI and OpenRouter free models |
| Database | Cloudflare **D1** (SQLite) — binding `DB`, **shared** DB `projectmate-issues`; chat's tables are `chat_*` (accounts, conversations, messages) |
| Object storage | Cloudflare **R2** — binding `ATTACHMENTS` (image/file attachments, Phase 4) |
| Hosting | Cloudflare Workers + **Static Assets** (one Worker serves app + API) |
| Mobile | PWA → Android TWA via PWA Builder / Bubblewrap |

---

## Project structure

```
chat/
├── AGENTS.md                  # this file
├── README.md                  # user-facing overview
├── CONTRIBUTING.md            # local dev + how to add a model alias
├── CHANGELOG.md               # release history
├── .env.example               # documents required secrets (see also .dev.vars)
├── .dev.vars                  # LOCAL secrets for `wrangler dev` (gitignored)
├── package.json               # scripts (wrangler dev/deploy) + devDeps (wrangler)
├── wrangler.jsonc             # Worker config: assets, bindings (DB/R2), migrations
├── twa-manifest.json          # Trusted Web Activity manifest for Android build
├── worker/                    # Cloudflare Worker (bundled by wrangler, zero deps)
│   ├── index.js               # Entrypoint + /api/* router; ASSETS.fetch fallback
│   ├── chat.js                # llm-gateway proxy: MODELS aliases, fetch + tee()
│   ├── auth.js                # /api/auth/* register/login/logout/me
│   ├── conversations.js       # /api/conversations/* CRUD + /api/sync/import + persist
│   ├── db.js                  # ids, PBKDF2 hashing, session tokens, cookies, lookup
│   └── crypto.test.js         # vitest units for hashing / tokens
├── migrations/                # D1 SQL migrations 0001-0008 (init, conversations, feedback,
│                              #   attachments, shares, memories, projects, image_gen, research)
├── tests/                     # vitest units for frontend pure logic (worker tests live in worker/)
├── docs/                      # ROADMAP.md (all 22 items done) and docs/design/*.md notes
├── public/                    # Static frontend (served by Static Assets, verbatim)
│   ├── index.html             # Single-page app shell, script/style tags only (load order matters)
│   ├── css/app.css            # All app styles (feature blocks are appended at the end)
│   ├── js/                    # Classic scripts: core files + feat-*.js (see Frontend architecture)
│   ├── share.html             # Public read-only share page, served at /s/<id>
│   ├── styles.css             # Legacy styles
│   ├── sw.js                  # Service worker (app-shell precache; never caches /api/*)
│   ├── manifest.webmanifest   # PWA manifest
│   ├── prism.js / prism.css   # Local syntax highlighting (long-cached)
│   ├── _headers               # Security + cache headers (ported from netlify.toml)
│   ├── _redirects             # SPA/redirect notes (host redirects → CF Redirect Rules)
│   ├── .well-known/assetlinks.json  # Android app-links verification (served as JSON)
│   └── privacy-policy/        # Static privacy policy page
└── releases/                  # Signed Android AAB files for Google Play
```

---

## Request flow

```
Request → Worker (worker/index.js)
  /api/*   → handled by the Worker (wrangler `run_worker_first: ["/api/*"]`)
  else     → env.ASSETS.fetch(request)  (serves public/ verbatim; SPA fallback)
```

`run_worker_first` is scoped to `/api/*` only, so static-asset hits never invoke the
Worker (keeps invocation counts low). Non-asset unknown paths fall back to `index.html`
via `not_found_handling: "single-page-application"`.

---

## Gateway & model aliases

The Worker never calls an LLM provider directly. It sends chat text to our
**llm-gateway**, an OpenAI-compatible endpoint that may use Google Gemini, Groq,
Cloudflare Workers AI and OpenRouter free models. The browser only ever sees the model
aliases below, never provider model names or the gateway token.

- Endpoint: `POST {GATEWAY_URL}/v1/chat/completions`
- Header: `Authorization: Bearer {GATEWAY_TOKEN}`
- Body: `{ model, messages, stream, max_tokens }`
- `MODELS` map in `worker/chat.js` accepts only `fast` (default, cheapest) and `smart`.
  Any other `model` (including old provider model names) is rejected with 400 before
  any upstream call.
- `GET /api/models` returns `{ models: [{ slug, label }], defaultModel: "fast" }`; the
  frontend rebuilds its dropdown from it async after textarea focus (the inline list in
  `public/index.html` is only the first-paint fallback).
- Success replies carry `x-gateway-provider`, `x-gateway-model`, `x-gateway-step`. The
  Worker passes `x-gateway-provider` through as `X-Gateway-Provider` and the UI shows a
  small "via …" label.
- Upstream SSE (`data: {choices[0].delta.content}` … `data: [DONE]`) is passed through
  unchanged. A JSON success response is passed through for `stream: false` (or converted
  to SSE if a stream was requested).

---

## Secrets & bindings

**Secrets** (local: `.dev.vars`; prod: `wrangler secret put <NAME>`):

| Name | Kind | Description |
|---|---|---|
| `GATEWAY_TOKEN` | Secret | llm-gateway server bot token. Server-only: never in the repo, tests, logs or browser. |
| `GATEWAY_URL` | Var | llm-gateway base URL (`vars` in `wrangler.jsonc` or dashboard; placeholder must be replaced before deploy). |
| `SESSION_SECRET` | Secret | HMAC pepper for password hashing / sessions (Phase 2+) |

If `GATEWAY_URL` or `GATEWAY_TOKEN` is missing the Worker returns a friendly 500 without
calling upstream. There are no provider API keys in the Worker or browser.

**Bindings** (in `wrangler.jsonc`): `ASSETS` (static), `DB` (D1), `ATTACHMENTS` (R2, Phase 4).

---

## Running locally

```bash
npm install
npm run dev            # wrangler dev — serves app + API at localhost:8787
```

`wrangler dev` reads secrets from `.dev.vars` and uses a **local** D1 SQLite. Apply
migrations locally before testing DB features:

```bash
npm run db:migrate:local     # wrangler d1 migrations apply projectmate-issues --local
```

---

## Shared D1 database (multi-project convention)

Chat does **not** own its own D1 database. It co-inhabits one **shared** D1 instance
(`projectmate-issues`, binding `DB`) alongside other projects (projectmate, …). To keep
projects from colliding in the same database:

- **Table + index prefix per project.** Chat prefixes *every* table and *every* index with
  `chat_` (`chat_users`, `chat_sessions`, `chat_conversations`, `chat_messages`;
  `idx_chat_*`). SQLite index names are global per-database, so indexes must be prefixed
  too — not just tables. (Phase 4's attachments table will be `chat_attachments`.)
- **Separate migration bookkeeping.** Chat's d1 binding sets
  `"migrations_table": "d1_migrations_chat"` in `wrangler.jsonc`, so
  `wrangler d1 migrations apply` tracks chat's migrations independently of any other
  project's `d1_migrations` in the same DB.
- **Foreign keys reference only same-project tables.**

Another project can point its own `DB` binding at `projectmate-issues` with its own prefix
and its own `migrations_table` without touching chat's rows.

---

## The Worker — `worker/`

### `worker/index.js` — entrypoint + router

- Non-`/api/*` → `env.ASSETS.fetch(request)`.
- `OPTIONS /api/*` → CORS preflight.
- `GET /api/models` → model alias list.
- `POST /api/chat` → llm-gateway streaming proxy.
- (Phase 2+) `/api/auth/*`, `/api/conversations/*`, `/api/attachments/*`.

### `worker/chat.js` — llm-gateway proxy

**`GET /api/models`** — alias list:

```json
{
  "models": [{ "slug": "fast", "label": "Fast" }, { "slug": "smart", "label": "Smart" }],
  "defaultModel": "fast"
}
```

**`POST /api/chat`** — chat request:

```json
{
  "message": "string (required)",
  "history": [{ "role": "user|assistant", "content": "string" }],
  "model": "fast | smart (default fast; anything else is rejected 400)",
  "systemPrompt": "optional override for system instructions",
  "conversationId": "optional for persisted conversations"
}
```

The Worker calls `POST {GATEWAY_URL}/v1/chat/completions` with
`Authorization: Bearer {GATEWAY_TOKEN}` and body
`{ model, messages, stream: true, max_tokens: 4096 }` (messages = system prompt, history,
user message). It never falls back to calling providers directly. Client aborts (Stop)
forward to the gateway `fetch` via `AbortController`.

**Streaming response (SSE)** — `Content-Type: text/event-stream`, with
`X-Gateway-Provider` passed through when the gateway sends `x-gateway-provider`. The raw
OpenAI-format SSE (`choices[0].delta.content` … `data: [DONE]`) is passed through
unchanged; `stream: false` returns the gateway's JSON response. Pre-stream failures
(validation, missing config, gateway errors, network errors) return JSON `{ error }` with
a 4xx/5xx status. Gateway statuses map to short friendly messages: 401 misconfigured
token, 403 bot disabled / alias not allowed, 413 input too long, 429 daily/per-minute
limit (with `Retry-After` forwarded and included in the message), 503 every model busy or
gateway off (with `Retry-After`), network failure 502. Raw gateway error bodies and the
token are never exposed to the browser or logged.

**`tee()` for persistence:** the upstream SSE body is split with `ReadableStream.tee()` —
one branch streams to the client, the other is accumulated (via `ctx.waitUntil`) so a
`persist` hook can save the assistant message to D1 for logged-in users. In Phase 1 the
hook is `null` and the second branch is cancelled. **Never let the accumulate branch
block or delay the client stream.**

**Guards & CORS:** generous input guard (message + history) over ~50K chars is rejected
with 413. The gateway enforces input caps, `max_tokens`, and a daily cap per bot token.
**The Worker has no per-IP rate limiter** — the public Worker can be called by anyone
within the gateway's per-token caps; add Worker-side rate limiting if abuse appears.
CORS is an origin allowlist (`ALLOWED_ORIGINS` in `worker/index.js`: chat.uft1.com, the
workers.dev staging host, localhost dev) — the entrypoint reflects an allowlisted `Origin`
via `withCors()` and otherwise omits ACAO so browsers block cross-origin reads.
Non-browser callers (curl, servers) send no `Origin` and are unaffected. Browser apps on
a new origin must be added to the set.

---

## Frontend architecture

Frontend logic lives in `public/js/*.js` (classic scripts sharing globals; inline `onclick`
handlers in generated HTML call global functions, keep them global) and styles in
`public/css/app.css`. Features, one file each, hooked into the core with tiny calls:

| File | Feature |
|---|---|
| `feat-shortcuts` | keyboard shortcuts + help sheet |
| `feat-search` | conversation search (replaces `renderConversationList`) |
| `feat-folders` | conversation folders (local only) |
| `feat-code-blocks` | code block header: language, copy, download; hook for artifacts/run |
| `feat-artifacts` | side panel preview for html/svg/markdown in a sandboxed iframe |
| `feat-code-exec` | Run button for JS and Python (Pyodide) in a sandbox, 10 s kill |
| `feat-math-diagrams` | KaTeX and Mermaid, lazy-loaded from jsdelivr (pinned + SRI) |
| `feat-edit-resend` | edit a sent message and resend |
| `feat-versions` | response versions on regenerate (extra versions are local only) |
| `feat-feedback`, `feat-continue` | thumbs up/down (`/api/feedback`), Continue after Stop/length |
| `feat-auto-titles` | LLM titles via `purpose: 'title'` |
| `feat-dictation`, `feat-voice-mode` | speech input; hands-free voice loop |
| `feat-attachments` | image/file attachments (R2 + vision) |
| `feat-memory` | saved memory (`/api/memories`) |
| `feat-projects` | Projects with instructions + knowledge files |
| `feat-share` | read-only share links (`/api/shares`, `/s/<id>`) |
| `feat-web-search` | web search toggle, sources row (`X-Web-Sources` header) |
| `feat-image-gen` | `/image` via Workers AI (`/api/images/generate`) |
| `feat-deep-research` | `/research` (`/api/research`, SSE progress + cited report) |

Design notes for the bigger ones are in `docs/design/`. The first line of the matching
`worker/*.js` file documents its API.

### Key frontend behaviors

- **Instant write (hard constraint):** the textarea is `autofocus` + explicitly
  `.focus()`ed on load with **zero blocking network/auth work**. `GET /api/models` and
  (Phase 2+) `GET /api/auth/me` are fired **async, after** focus. Never gate first paint
  or input interactivity on a request.
- **MODELS registry** drives the model dropdowns (`#model-select`,
  `#header-model-selector`) with plain `Fast` / `Smart` labels — no hardcoded `<option>`s
  and no provider names. Only `fast` and `smart` are accepted from `GET /api/models`.
- **Streaming render:** `streamAssistantResponse()` reads the SSE stream, appends deltas
  into the loading bubble (throttled `marked.parse`), then finalizes markdown + Prism
  highlight + footer/quick-replies on completion. `parseOpenAIStreamEvent` is the single
  consumer. When the response carries `X-Gateway-Provider`, the message footer shows a
  small `via <provider>` label.
- There is no browser-side provider configuration or API-key handling; the browser only
  talks to this Worker's `/api/*` endpoints.
- **Stop:** reuses the shared `AbortController`; partial streamed text is kept.
- **Conversations / drafts / theme** stored in `localStorage` (guest). Logged-in users
  (Phase 3) sync via `/api/conversations/*`; local stays the offline cache.
- **PWA:** `sw.js` precaches the app shell and **never** caches `/api/*`; bump
  `CACHE_NAME` when app-shell files change.

---

## Deployment

Deploy the Worker (static assets upload automatically):

```bash
npm run deploy            # wrangler deploy
# first time only (shared DB already exists — do NOT create a new one):
# 1. set GATEWAY_URL in wrangler.jsonc (replaces the placeholder)
wrangler secret put GATEWAY_TOKEN       # plus SESSION_SECRET if not set yet
npm run db:migrate:remote               # apply chat's migrations into the shared prod D1
```

**Custom domain / DNS cutover:** add `chat.uft1.com` as a Worker Custom Domain (or a
route `chat.uft1.com/*`). Stage on `*.workers.dev` first; cut `chat.uft1.com` only after
a smoke test. Keep `assetlinks.json` byte-identical so the TWA stays verified.

**Legacy host redirects** (`quickchatgpt.uft1.com`, `gptfree.uft1.com`,
`chatgpt.uft1.com` → `chat.uft1.com`) are configured as Cloudflare **Redirect Rules** in
the dashboard (see `public/_redirects` for the exact rules). The old
`quickchatgpt.netlify.app` host is retired.

---

## Android / Google Play

The PWA is packaged as an Android **TWA** (AAB) using PWA Builder or Bubblewrap.

- Live URL: `https://chat.uft1.com`
- **Package ID: `com.uft1.chat.twa`** (matches `public/.well-known/assetlinks.json`
  and `twa-manifest.json`) — fingerprint unchanged across the CF migration.
- Signed AABs stored in `releases/` (manual step, not CI).
- The TWA just loads the live site — a new AAB is only needed for manifest/package
  changes, **not** for the Netlify→Cloudflare migration (site-only change). Verify the
  TWA still opens fullscreen post-cutover.

---

## Conventions & gotchas

- No frontend TypeScript, no frontend build step — edits to `public/` go live as-is.
- Only the **Worker** is bundled (wrangler/esbuild). Keep it dependency-free.
- **Adding a frontend feature:** new `public/js/feat-<name>.js`, CSS appended to the end of
  `public/css/app.css`, a `<script defer>` line in `index.html`, the file in the `sw.js`
  precache list, and a bump of `CACHE_NAME` in `sw.js`. Script load order matters
  (for example `feat-versions`, `feat-math-diagrams` and `feat-artifacts` must load
  before `ui-events.js`/`feat-code-blocks.js` as they are today).
- **Merging parallel branches:** when two branches both append to the end of `app.css`,
  git conflicts and can drop a shared closing `}`. After every merge check
  `count('{') == count('}')` in `app.css`, `node --check` every `public/js/*.js` and
  `sw.js`, exactly one `const CACHE_NAME`, then run `npm test`.
- **Release order:** apply remote D1 migrations first (`npx wrangler d1 migrations apply
  projectmate-issues --remote`), then `npm run deploy`. The deploy copy is this repo, not
  `~/deploy/chat`.
- **Gateway limits:** the llm-gateway bot allows 20000 input characters per request, so
  anything that injects text (web search, projects, deep research extracts) must stay under it.
- **Search quality:** without a `BRAVE_API_KEY` secret, web search and deep research fall
  back to DuckDuckGo HTML (unreliable from Workers) and Wikipedia (poor relevance).
- Keep the frontend and backend `MODELS` alias registries in sync (`fast`, `smart`); never send provider model names to the gateway.
- **D1:** shared multi-project DB — prefix **every** table and index with `chat_`; use
  `migrations_table: d1_migrations_chat`; prepared statements only; INTEGER for bool/time;
  add indexes; `ON DELETE CASCADE`; binary → R2 never D1 (1 MB row limit); apply migrations
  `--remote` for prod.
- **PBKDF2:** the production Workers runtime caps iterations at **100000** (>100000 throws
  `NotSupportedError` even though `wrangler dev` allows more) — see `worker/db.js`.
- **Passwords:** PBKDF2-HMAC-SHA256 via WebCrypto only (no bcrypt/argon2 in Workers).
- **Cookies:** session cookie is HttpOnly + Secure + SameSite=Lax; store the token
  **hash**, not the token.
- `sw.js` must never cache `/api/*` (breaks streaming + session cookies).

---

## Roadmap (phased)

All phases are done: Cloudflare migration, accounts, server sync, attachments, and the
ChatGPT/Claude/Gemini parity roadmap in `docs/ROADMAP.md` (22 items, all ticked). New work
goes into new roadmap items; keep the one-file-per-feature pattern.

## Areas to improve

- Token usage tracking / cost visibility (per-request char counts logged server-side;
  promote to real token counts from stream `usage` payloads if needed).
- Self-host the Font Awesome icons actually used to drop the CDN dependency entirely.
- Expand the test harness (vitest + @cloudflare/vitest-pool-workers) beyond auth/DB units.
