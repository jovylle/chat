# Changelog

All notable changes to Chat Assistant Box are documented here. This project loosely
follows [Keep a Changelog](https://keepachangelog.com/) and
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed
- **Worker now calls our llm-gateway; the model picker offers Fast (`fast`, default) and
  Smart (`smart`).** Removed the provider registry and provider-specific code (OpenAI
  Responses, OpenCode Go, key lookups) and all browser-side custom API key / per-provider
  settings. The Worker sends `{model, messages, stream, max_tokens}` to
  `POST {GATEWAY_URL}/v1/chat/completions` with the server-only `GATEWAY_TOKEN` secret,
  passes `x-gateway-provider` through as `X-Gateway-Provider` (shown as a small "via …"
  label), and maps gateway 401/403/413/429/503 and network errors to short friendly
  messages (forwarding `Retry-After` on 429/503). Chat text sent to llm-gateway may be
  processed using Google Gemini, Groq, Cloudflare Workers AI and OpenRouter free models.
  `GATEWAY_URL` is a plain Worker var; provider keys and dead providers are gone from
  config and docs. Service worker cache bumped to v6.
- **Migrated to Cloudflare.** One **Cloudflare Worker** now serves both the static PWA
  (Workers Static Assets) and the `/api/*` backend; Netlify is retired. Dev is
  `wrangler dev`; deploy is `wrangler deploy`. New `wrangler.jsonc`, `worker/index.js`
  (router), `worker/chat.js` (gateway proxy). D1 (`DB`) and R2 (`ATTACHMENTS`) bindings
  wired for accounts/sync/attachments phases.
- Backend is a dependency-free Worker: plain `fetch` to llm-gateway with upstream
  OpenAI-format SSE passed through unchanged (via `ReadableStream.tee()`), and a single
  frontend `parseOpenAIStreamEvent` consumer.
- API endpoints moved from `/.netlify/functions/chat` to `/api/chat` + `/api/models`.
- Config moved from `netlify.toml` to `wrangler.jsonc` + `public/_headers` /
  `public/_redirects`; SPA fallback via `not_found_handling`; host redirects via
  Cloudflare Redirect Rules.
- `max_tokens` raised from 1024 to 4096.
- Font Awesome now loads non-blocking so it no longer delays first paint.
- Service worker cache bumped to `chat-assistant-box-shell-v6`; `/api/*` is never cached.
- **DB tables renamed with a `chat_` prefix** for the shared-DB convention;
  `wrangler.jsonc` D1 binding points at `projectmate-issues` with
  `migrations_table: d1_migrations_chat`.

### Added
- **Reusable chat API.** `README.md` documents the `/api/models` + `/api/chat` contract
  (request shape, SSE event format, aliases) so other apps can call the same backend.
- **CORS allowlist.** `GET/POST /api/*` reflects ACAO only for allowlisted origins
  (`ALLOWED_ORIGINS` in `worker/index.js`); browsers on other origins are blocked,
  server-side callers unaffected. Covered by `worker/cors.test.js`.
- **Usage logging.** Every chat turn logs `{model, provider, inChars, outChars}`
  server-side via `waitUntil` (≈ tokens ÷ 4) for cost visibility.
- **Optional accounts (username + password).** Register / log in / log out from a header
  account button; email optional. Passwords hashed with PBKDF2-HMAC-SHA256 (WebCrypto,
  per-user salt, `SESSION_SECRET` pepper); opaque session token in an HttpOnly + Secure +
  SameSite=Lax cookie (only the token hash is stored). **Guest mode is unchanged** and
  the account check is async — it never blocks instant write. New `worker/auth.js`,
  `worker/db.js`, `migrations/0001_init.sql`.
- **Cross-device conversation sync.** Logged-in users' conversations and chat messages
  persist to D1 and sync across devices (create/rename/pin/delete + streamed replies). A
  `ConversationStore` facade routes writes to the server when logged in and keeps
  localStorage as the per-user offline cache. First login offers to **import your local
  guest chats** (de-duped by id). New `worker/conversations.js`,
  `migrations/0002_conversations.sql`, endpoints `/api/auth/*`, `/api/conversations/*`,
  `/api/sync/import`.
- **Unit tests** (`vitest`) for auth/hashing, CORS, and the gateway proxy (fake gateway
  `fetch`, error mapping, alias validation, token non-disclosure) (`npm test`).
- **Streaming responses.** Tokens render progressively as the model generates them (SSE
  streaming), with Stop/regenerate preserving partial text.
- **Config-driven `MODELS` alias registry** (frontend + backend) — dropdowns and routing
  generated from one list; only `fast` and `smart` are accepted.
- **Generous input guard** on the Worker (rejects absurdly large payloads).
- New docs: `AGENTS.md` (renamed from `agents.md`, refreshed), `README.md` refresh,
  `CONTRIBUTING.md`, and this `CHANGELOG.md`.
- **Shared multi-project D1 database.** Chat runs on one shared D1 instance
  (`projectmate-issues`, binding `DB`) co-inhabited by other projects. Every chat table
  and index is namespaced `chat_` (`chat_users`, `chat_sessions`, `chat_conversations`,
  `chat_messages`, `idx_chat_*`) and chat tracks migrations independently via
  `migrations_table: d1_migrations_chat`, so projects coexist without collisions.

### Removed
- **Provider registry and direct provider calls** (`PROVIDERS`, per-provider key env vars, Responses-API translation) and
  browser-side custom API key handling.
- **Netlify** entirely — `netlify.toml`, `netlify/functions/`, and `deno.lock`.
- Runtime dependencies `openai`, `express`, and `uuid`.
- **Anthropic / Claude entirely** — the `@anthropic-ai/sdk` dependency, the
  Claude API env var, the Claude models, and the browser `x-api-key` branch.
- Dead `groq` dropdown option and legacy `gpt-3.5-turbo*` models.

### Fixed
- **Registration/login failed in production** with `NotSupportedError: Pbkdf2 failed:
  iteration counts above 100000 are not supported`. Lowered PBKDF2 iterations from 150000
  to the runtime maximum of 100000 (`worker/db.js`); `wrangler dev` allowed the higher
  count so this only surfaced on deploy.
- Corrected the Android package ID in docs to `com.uft1.chat.twa`.

## [1.2] — Android release
- Updated launcher name; published signed AAB (`releases/chat-assistant-box-1.2.aab`).
- Ensured Android installs open fullscreen.

## [1.1] — Android release
- First signed AAB for Google Play.
- Ensured `.well-known/assetlinks.json` returns JSON for app-links verification.
