# Contributing to Chat Assistant Box

Thanks for helping out! The frontend is deliberately simple: **vanilla JS, no build
step, no bundler.** What's in `public/` is what ships. Only the **Worker** (`worker/`) is
bundled (by wrangler/esbuild). Please keep it that way.

## Local development

```bash
npm install
npm run dev            # wrangler dev → serves app + API at http://localhost:8787
```

Copy the values from `.env.example` into a `.dev.vars` at the repo root (git-ignored):
`GATEWAY_URL` for your llm-gateway base URL, `GATEWAY_TOKEN` for its server bot token, and
`SESSION_SECRET`. Never commit real tokens. `wrangler dev` runs the Worker against
llm-gateway and a **local** D1 SQLite. Apply DB migrations locally first:

```bash
npm run db:migrate:local
```

> **Shared D1 database.** Chat co-inhabits one shared D1 instance (`projectmate-issues`,
> binding `DB`) with other projects. Every chat table and index is prefixed `chat_`
> (`chat_users`, `chat_sessions`, `chat_conversations`, `chat_messages`, `idx_chat_*`), and
> chat tracks its own migrations via `migrations_table: d1_migrations_chat` in
> `wrangler.jsonc`. Prefix any new table **and** index; FKs reference only `chat_*` tables.

The test harness uses `vitest` (`npm test`). `worker/chat.test.js` mocks `fetch` with a
fake llm-gateway and fake token values — never call the real gateway or embed real tokens.
Also verify changes manually in `wrangler dev`: send a message on `fast` and `smart`,
confirm tokens stream in, Stop cancels mid-stream, and markdown/code render on completion.

## Code conventions

- **Everything frontend lives inline in `public/index.html`** (one big `<script>` and
  `<style>`).
- Match the surrounding style: same naming, comment density, and idioms.
- No frontend TypeScript, no frameworks, no npm build. Edits to `public/` go live as-is.
- The Worker (`worker/*.js`) is **ESM** with **zero runtime deps** — keep it that way
  (use WebCrypto, plain `fetch`, D1/R2 bindings; don't add SDKs).
- The Worker only calls llm-gateway (`POST {GATEWAY_URL}/v1/chat/completions` with
  `Authorization: Bearer {GATEWAY_TOKEN}` and `{ model, messages, stream, max_tokens }`).
  Do not add direct provider calls or provider API keys.
- When you change app-shell files in `public/`, bump `CACHE_NAME` in `public/sw.js` so
  the PWA shell updates.

## Adding or changing a model alias

The browser and Worker only use gateway aliases (`fast`, `smart`), never provider model
names. Changing a model behind an alias is a gateway-side change.

To add or rename an alias, update both registries and `GET /api/models` stays in sync:

1. **Frontend** — `public/index.html`, the `MODELS` array:

   ```js
   { slug: 'new-alias', label: 'Plain Label' },
   ```

2. **Backend** — `worker/chat.js`, the `MODELS` map:

   ```js
   'new-alias': { label: 'Plain Label' },
   ```

The Worker rejects any `model` outside `MODELS` with 400 before calling upstream. Only
add an alias that llm-gateway actually supports. Model choice and custom instructions are
stored in `localStorage`; the browser holds no provider settings or API keys.

## Environment / secrets

- Never commit real tokens. `.dev.vars` is git-ignored; `.env.example` documents the names.
  `GATEWAY_URL` is a plain Worker var (`wrangler.jsonc` or dashboard). `GATEWAY_TOKEN` is
  a server-only secret set with `wrangler secret put GATEWAY_TOKEN`; it must not appear in
  the repo, tests, logs, responses or browser code. Use fake values in tests.
- Chat text is sent to llm-gateway, which may use Google Gemini, Groq, Cloudflare Workers
  AI and OpenRouter free models.
- **Spend/abuse safety is the gateway's job.** The gateway enforces input caps,
  `max_tokens`, and a daily cap per bot token. The Worker has a generous 50K-char input
  guard and CORS allowlist, but **no per-IP rate limiter** — don't assume one exists.

## Deploy flow

`npm run deploy` (`wrangler deploy`) uploads the Worker and static assets together. Set
`GATEWAY_URL` in `wrangler.jsonc` (replace the placeholder), set `GATEWAY_TOKEN` with
`wrangler secret put GATEWAY_TOKEN`, and deploy. The Android TWA loads the live site, so a
code change ships to mobile users automatically — a new AAB in `releases/` is only needed
for manifest/package changes. When you add a D1 migration, run `npm run db:migrate:remote`
after deploying.

## Commit & PR

- Keep commits focused; describe the "why".
- If you touched aliases, note the verified gateway aliases in the PR description.
- Update `CHANGELOG.md` under an "Unreleased" heading for user-visible changes.
