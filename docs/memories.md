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
  - Secret: `MY_OPENCODE_GO_API` (`.env.example`, AGENTS.md). Get key: Console → subscribe Go → API key.
- Still open: `wrangler secret put MY_OPENCODE_GO_API` needs the Console key value, then smoke
  `POST /api/chat {model: muse-spark-1.3-contributor}` on prod. Re-check slugs at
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
