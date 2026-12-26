# Chat memories (session continuation)

## 2026-10-23 — Muse Spark 1.3 via OpenCode Go (default model)
- Goal: chat.uft1.com front + reusable API, default **Muse Spark 1.3 Contributor** (Go $10/mo, ~45.3k req/5h).
- Verified against live docs (`/v2/docs/console/models`, `/v2/docs/console/go`):
  - Go endpoint: `https://opencode.ai/inference/go/openai/v1/responses`, model id
    `muse-spark-1.3-contributor`, AI SDK `@ai-sdk/openai` (Responses API, NOT chat/completions).
  - Pay-as-you-go Console mirror: `https://opencode.ai/inference/openai/v1/responses` with `muse-spark-1.3`
    (not wired; Go contributor tier is the default because of the abundant quota).
  - Go wants a stable per-conversation session id (`x-opencode-session`) — Worker sends
    `conversationId` when present; clients should keep sending it.
- Implementation (this repo):
  - `worker/chat.js`: `opencode-go` in `PROVIDERS` (`api: 'responses'`), Spark in `MODELS`
    (now `{provider, vision, label}`), `DEFAULT_MODEL = muse-spark-1.3-contributor`,
    `handleModels` returns `{providers, models, defaultModel}`,
    `translateResponsesStream` converts Responses SSE → chat-completion SSE before `tee()`
    (persist hook + client parser unchanged). Units in `worker/chat.test.js` (11 pass).
  - `public/index.html`: `PROVIDER_APIS` wire-type map, Spark in `MODELS` + `DEFAULT_MODEL`,
    custom-key path posts to `/responses` with `{model, input}` for Spark,
    `fetchModelAvailability` rebuilds dropdown from live API list after textarea focus.
  - Secret: the Go provider API key env var (removed in the later gateway migration).
- Still open at the time: set the Go provider secret, then smoke-test on prod. Re-check slugs at
  `/v2/docs/console/models/` when touching models — provider names drift.
- Gotcha (hit 2026-10-23): Go **requires** `x-opencode-session` on every request —
  without it, `POST .../responses` 400s with `MissingSessionID`. Worker always sends it
  now (`conversationId`, else generated UUID). If auth fails in the user's shell, check for
  a stale `CLOUDFLARE_API_TOKEN` env var — `wrangler login` (OAuth) works.
- Gotcha (hit 2026-10-24): `wrangler dev` on localhost rewrites/drops the request `Origin`
  header before the Worker sees it — verify CORS behavior on prod, not dev. Unit tests
  (`worker/cors.test.js`) + prod curl are the source of truth.
- 2026-10-24 follow-up (all live on prod): CORS allowlist (`withCors` in `worker/index.js`,
  single chokepoint — no per-handler CORS code), `glm-5.3-flash` as 7th model (per-model
  `api` override; Spark stays the only `responses` model), per-turn usage log
  (`Chat usage: {model, provider, inChars, outChars}` via `waitUntil`). 18/18 vitest.

## 2026-12-17 — Health check + lineup reset (OpenAI + OpenCode Go only)
- Live probe of `POST https://chat.uft1.com/api/chat` showed only `gpt-4o-mini` working.
  All others failed: 410 (`muse-spark-1.3-contributor`, `gemini-2.5-flash`, `glm-4.6`),
  403 (`glm-5.3-flash`), or 401 (`deepseek-v4-flash`, `qwen-flash`).
- New lineup: `gpt-6-luna` (default; OpenAI Responses API, $0.10/$0.50 per 1M, the
  cheapest Luna — current on platform.openai.com/docs/models) and
  `deepseek-v4.1-flash` (OpenCode Go, chat-completions wire; live from
  `https://opencode.ai/inference/go/v1/models`, release 2026-12-14). Providers
  `gemini`, `deepseek`, `qwen`, `glm` removed from backend + frontend registries.
- OpenAI returns 410 for newer models on `/chat/completions`; GPT-6 Luna must use
  `/responses` (`api: 'responses'` in MODELS). Go models work on chat-completions;
  keep `api: 'chat'` on DeepSeek and still send `x-opencode-session`.
- Tests updated (all pass); sw cache bumped v4 → v5. Still needs `wrangler deploy` on
  prod before this goes live.

## 2026-12-17 — Worker now calls llm-gateway (supersedes direct provider calls)
- Current architecture: the Cloudflare Worker calls our OpenAI-compatible
  **llm-gateway** at `POST {GATEWAY_URL}/v1/chat/completions` with
  `Authorization: Bearer {GATEWAY_TOKEN}` and `{model, messages, stream, max_tokens}`.
  Chat text sent to llm-gateway may be processed using Google Gemini, Groq, Cloudflare
  Workers AI and OpenRouter free models.
- Model picker offers only aliases `fast` (default) and `smart`; the Worker rejects any
  other `model` (including old provider model names) with 400. `GET /api/models` returns
  `{models, defaultModel}` (no providers availability map).
- Removed provider registry / direct calls (OpenAI Responses, OpenCode Go, Responses SSE
  translation) and browser custom API key / per-provider settings. No provider keys in
  config, docs, tests or browser.
- Success responses pass `x-gateway-provider` through as `X-Gateway-Provider`; the UI
  shows a small "via …" label. Gateway 401/403/413/429/503 and network failures map to
  short friendly messages; `Retry-After` is forwarded on 429/503. `GATEWAY_TOKEN` is a
  server-only Worker secret and must never appear in repo/tests/logs/responses/browser;
  `GATEWAY_URL` is a plain Worker var (placeholder in `wrangler.jsonc` must be replaced).
- Kept Worker input guard (50K chars), CORS allowlist, streaming `tee()` + usage log +
  persistence hook. **Risk:** Worker still has no per-IP rate limiter; the public Worker
  can be hit by anyone up to the gateway's per-token daily cap.
- Tests use a fake gateway via mocked `fetch` with fake token values; sw cache bumped to
  v6. Still needs owner to set `GATEWAY_URL`, `wrangler secret put GATEWAY_TOKEN`, then
  `npm run deploy`.
