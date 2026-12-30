# Chat Assistant Box

A fast, modern AI chat interface with **streaming** replies, markdown + code
highlighting, a dark/light theme, and a Cloudflare Worker backend that calls our
**llm-gateway**. Vanilla JS, no frontend build step, PWA on Android.

![Chat Assistant Box](./public/chat-assistant-box-screenshot.png)

## Live

- **Web app:** [https://chat.uft1.com](https://chat.uft1.com)
- **Google Play:** Android TWA, package `com.uft1.chat.twa`
- Legacy vanity hosts redirect to the current domain via Cloudflare Redirect Rules
- More projects: [https://jovylle.com](https://jovylle.com)

## Models

Pick a plain alias in the model selector — the Worker only ever sends the alias to
llm-gateway, never a provider model name:

| Alias | Description |
|---|---|
| `fast` (default) | Cheapest option, used by default |
| `smart` | Stronger model for harder prompts |

llm-gateway routes requests to available providers, which may include Google Gemini,
Groq, Cloudflare Workers AI, and OpenRouter free models. Chat text is sent to
llm-gateway for processing.

## Features

- **Streaming chat** – Tokens render progressively as the model generates them
- **Two aliases** – Fast (default, cheapest) and Smart
- **Provider attribution** – Small "via …" label from the gateway's `x-gateway-provider` header
- **Markdown & code** – Replies rendered with `marked.js` + Prism.js highlighting and copy buttons
- **Instant write** – The input is focused and typeable before any network call
- **Drafts per conversation** – Inputs auto-saved locally per chat
- **Quick replies** – Suggested follow-up prompts ("Explain simpler", "Give examples", …)
- **Message edit & resend** – Edit any user message and regenerate from that point
- **Regenerate / stop** – Regenerate the last reply or cancel mid-stream (partial text kept)
- **Read aloud** – Listen to any reply via the Web Speech API
- **Conversation management** – Rename, pin, delete, search via the sidebar
- **Export & import** – Download chat history (JSON/TXT/MD) and restore backups
- **PWA-ready** – Manifest + service worker + install prompt; offline app shell
- **Accessibility** – ARIA labels/roles, keyboard support (Escape clears input)

## Setup

1. **Clone and install**

   ```bash
   git clone https://github.com/jovylle/chat.git
   cd chat
   npm install
   ```

2. **Configure the gateway** — copy the values from `.env.example` into a gitignored
   `.dev.vars` for local dev. In production set the secret with
   `wrangler secret put GATEWAY_TOKEN` and set the plain `GATEWAY_URL` var in
   `wrangler.jsonc` (or the Cloudflare dashboard).

   | Name | Kind | Description |
   |---|---|---|
   | `GATEWAY_TOKEN` | Secret | llm-gateway server bot token; never exposed to the browser |
   | `GATEWAY_URL` | Var | llm-gateway base URL (for example `https://llm-gateway.example.workers.dev`) |
   | `SESSION_SECRET` | Secret | HMAC pepper for accounts/sessions |

3. **Run locally (Wrangler)**

   ```bash
   npm run dev            # wrangler dev → http://localhost:8787
   ```

4. **Deploy** — `npm run deploy` (`wrangler deploy`) uploads the Worker + static assets.
   Set `GATEWAY_URL` in `wrangler.jsonc` to the real gateway URL, run
   `wrangler secret put GATEWAY_TOKEN`, and apply any D1 migrations with
   `npm run db:migrate:remote`. Point `chat.uft1.com` at the Worker (Custom Domain).

## Reuse the API

Other apps can call the same backend the frontend uses — no auth, but browser callers
must come from an allowlisted origin (`ALLOWED_ORIGINS` in `worker/index.js`;
server-side callers are unaffected):

```bash
curl https://chat.uft1.com/api/models   # live { models, defaultModel }
curl -N -X POST https://chat.uft1.com/api/chat \
  -H 'Content-Type: application/json' \
  -d '{"message":"Say hi","model":"fast"}'
```

`POST /api/chat` takes `{ message, history?, model?, systemPrompt?, conversationId? }`
where `model` is `fast` or `smart` (default `fast`), and streams OpenAI-format SSE
(`data: {"choices":[{"delta":{"content":"…"}}]}` … `data: [DONE]`). Pre-stream failures
return JSON `{ error }` with a 4xx/5xx status (401/403/413/429/503 from the gateway are
mapped to short friendly messages; `Retry-After` is forwarded on 429/503). Success
responses include `X-Gateway-Provider` from llm-gateway. Omit `model` for the default.

## Cost / abuse notes

llm-gateway enforces input caps, `max_tokens`, and a daily cap per bot token. The Worker
keeps a generous input-size guard (50K chars) and a CORS origin allowlist, but has **no
per-IP rate limiter** — bot abuse of the public Worker is bounded only by the gateway's
per-token caps.

## Android app (AAB for Google Play)

The app is a PWA packaged as an Android **TWA**. Live URL for PWA Builder /
Bubblewrap: `https://chat.uft1.com`. Package ID: `com.uft1.chat.twa` (matches
`public/.well-known/assetlinks.json`). Signed AABs live in `releases/`. Because the TWA
just loads the live site, a new AAB is only needed for manifest/package changes — not
for frontend/backend updates.

## Project structure

- `public/index.html` – Static SPA + all inline CSS/JS + the `MODELS` alias registry
- `worker/index.js` – Worker entrypoint + `/api/*` router (static via `ASSETS.fetch`)
- `worker/chat.js` – llm-gateway proxy (`fetch` + `tee()`, SSE passthrough)
- `wrangler.jsonc` – Worker config (static assets, `GATEWAY_URL` var, D1/R2 bindings, migrations dir)
- `public/_headers` / `public/_redirects` – security/cache headers, redirect notes
- `migrations/` – D1 SQL migrations (accounts/conversations, Phase 2+)
- `AGENTS.md` / `CONTRIBUTING.md` / `CHANGELOG.md` – docs

## License

MIT · [jovylle](https://github.com/jovylle)
