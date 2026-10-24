# Changelog

All notable changes to Chat Assistant Box are documented here. This project loosely
follows [Keep a Changelog](https://keepachangelog.com/) and
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- **Muse Spark 1.3 (default model) via OpenCode Go.** New `opencode-go` provider
  (`MY_OPENCODE_GO_API`, `https://opencode.ai/inference/go/openai/v1`) serving
  `muse-spark-1.3-contributor` as the default model. Spark speaks the OpenAI
  **Responses API**, so the Worker translates its `response.output_text.delta` SSE
  into chat-completion SSE (`translateResponsesStream`) — the frontend parser is
  unchanged. `GET /api/models` now returns the live `{models, defaultModel}` list
  and the frontend rebuilds its dropdown from it (async, after textarea focus).
- **Reusable chat API.** `README.md` documents the `/api/models` + `/api/chat` contract
  (request shape, SSE event format, `conversationId` affinity) so other apps can call
  the same backend; verified live including default-model fallback.
- **CORS allowlist.** `GET/POST /api/*` reflects ACAO only for allowlisted origins
  (`ALLOWED_ORIGINS` in `worker/index.js`); browsers on other origins are blocked,
  server-side callers unaffected. Covered by `worker/cors.test.js`.
- **Second Go model.** `glm-5.3-flash` (chat-completions wire on the same Go key) in both
  registries; wire API is now per-model (`api` field, model wins over provider default).
- **Usage logging.** Every chat turn logs `{model, provider, inChars, outChars}` server-side
  via `waitUntil` (≈ tokens ÷ 4) for cost visibility.
- **Migrated to Cloudflare.** One **Cloudflare Worker** now serves both the static PWA
  (Workers Static Assets) and the `/api/*` backend; Netlify is retired. Dev is
  `wrangler dev`; deploy is `wrangler deploy`. New `wrangler.jsonc`, `worker/index.js`
  (router), `worker/chat.js` (proxy). D1 (`DB`) and R2 (`ATTACHMENTS`) bindings wired for
  upcoming accounts/sync/attachments phases.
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
- **Unit tests** (`vitest`) for the security-sensitive auth: PBKDF2 hashing, session
  token hashing, and the title helper (`npm test`).
- **Streaming responses.** Tokens now render progressively as the model generates
  them (SSE streaming). Big perceived-speed win.
- **New model lineup** — fast "Flash-tier" models across providers: GPT-4o Mini
  (default), Gemini 2.5 Flash, DeepSeek V4 Flash, Qwen Flash, GLM 4.6.
- **Config-driven `MODELS` registry** (frontend + backend) — dropdowns and routing are
  generated from one list; adding a model is a one-line change.
- **Provider availability probe** (`GET /api/models`) — models whose server-side key
  isn't configured are disabled in the dropdown instead of erroring.
- **Generous input guard** on the Worker (rejects absurdly large payloads).
- New docs: `AGENTS.md` (renamed from `agents.md`, refreshed), `README.md` refresh,
  `CONTRIBUTING.md`, and this `CHANGELOG.md`.
- **Shared multi-project D1 database.** Chat now runs on one shared D1 instance
  (`projectmate-issues`, binding `DB`) co-inhabited by other projects. Every chat table
  and index is namespaced `chat_` (`chat_users`, `chat_sessions`, `chat_conversations`,
  `chat_messages`, `idx_chat_*`) and chat tracks migrations independently via
  `migrations_table: d1_migrations_chat`, so projects coexist without collisions.

### Changed
- **DB tables renamed with a `chat_` prefix** for the shared-DB convention (see Added);
  `wrangler.jsonc` D1 binding points at `projectmate-issues` with
  `migrations_table: d1_migrations_chat`.
- Backend rewritten as a dependency-free Worker: plain `fetch` to each provider with the
  **upstream OpenAI-format SSE passed through unchanged** (via `ReadableStream.tee()`),
  replacing the `openai` SDK and the old `{delta}` re-emit protocol. The frontend now
  uses a single `parseOpenAIStreamEvent` for both the proxy and custom-key paths.
- API endpoints moved from `/.netlify/functions/chat` to `/api/chat` + `/api/models`.
- Config moved from `netlify.toml` to `wrangler.jsonc` + `public/_headers` /
  `public/_redirects`; SPA fallback via `not_found_handling`; host redirects via
  Cloudflare Redirect Rules.
- `max_tokens` raised from 1024 to 4096.
- Font Awesome now loads non-blocking so it no longer delays first paint.
- Service worker cache bumped to `chat-assistant-box-shell-v3`; `/api/*` is never cached.

### Removed
- **Netlify** entirely — `netlify.toml`, `netlify/functions/` (including the dead
  `pokedex.js` / `hello-world.js`), and `deno.lock`.
- Runtime dependencies `openai`, `express`, and `uuid`.
- **Anthropic / Claude entirely** — the `@anthropic-ai/sdk` dependency, the
  `MY_CLAUDE_API` env var, the Claude models, and the browser `x-api-key` branch.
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
