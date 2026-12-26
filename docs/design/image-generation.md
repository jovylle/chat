# Design: Image generation (item 3.3)

## Provider

- **Cloudflare Workers AI** through the native `AI` binding (`"ai": { "binding": "AI" }`
  in `wrangler.jsonc`) — no runtime dependency and no extra API key to manage.
- Model: **`@cf/black-forest-labs/flux-1-schnell`**. Request
  `env.AI.run(model, { prompt, steps })`; response `{ image: "<base64>" }` (JPEG,
  1024×1024). `prompt` ≤ 2048 chars at the model; we cap at 1000. `steps` is
  optional, default 4, clamped to 1–8 (the documented maximum).
- If the `AI` binding is missing, `POST /api/images/generate` returns **501** and
  the rest of the app is unaffected.
- Local smoke tests use a test-only override, `IMAGE_GEN_MOCK=1` (never set in
  `wrangler.jsonc` / production), which swaps the model call for a fixed PNG and a
  400 ms delay so the skeleton is observable.

## Cost and abuse limits

- **Auth required**: only logged-in accounts can generate (guests see a "Log in to
  generate images" notice and never hit the endpoint).
- **20 images per user per rolling 24 h**, counted in D1 table
  `chat_image_gen_usage` (one row per generated image; `created_at` + 24 h window).
  A slot is reserved before the model call and rolled back when generation fails,
  so failed calls don't count. Over the cap → **429** with `limit`, `remaining`,
  `resetAt`, `Retry-After`, and a client message with the reset countdown.
- Prompt validation: required, trimmed, **max 1000 characters** → 400.
- Pricing (Workers AI, 1024×1024 = 4 tiles): $0.0000528/tile + $0.0001056/step.
  Default 4 steps ≈ **$0.00063/image** (~$0.00106 at 8 steps). Worst case per
  user: 20/day ≈ $0.013; the Worker's free 10,000 neurons/day ≈ 170 images/day.
  Cloudflare dashboard spend limits remain the outer guard.
- **Prompts are never logged or stored**: only the image prompt is sent to the model
  and (as `/image <prompt>` user text) to the user's own conversation; error logs
  contain only the error class name.

## Storage

- With R2 (`ATTACHMENTS` binding, existing `chat-attachments` bucket): the JPEG bytes
  are written to `chat/<userId>/<uuid>` and a row is inserted in `chat_attachments`
  (same layout as `worker/attachments.js`), returning
  `{ id, url: "/api/attachments/<id>", remaining, limit, resetAt, contentType }`.
  Existing `GET /api/attachments/:id` enforces ownership and serves the image.
- Without R2: the response is `{ dataUrl, remaining, limit, resetAt, contentType }`
  and the client stores a 512 px thumbnail data URL locally instead of the full image.
- When R2 is present and a `conversationId` is sent, the worker appends the turn to
  `chat_messages` (user `/image <prompt>`, assistant `![generated image](/api/attachments/<id>)`)
  so synced accounts keep the image on reload and other devices. The client message
  object carries `images: [{ kind: 'image', name, mime, prompt, id | thumb }]`,
  mirroring `feat-attachments.js`; `pullAll` keeps the local copy of generated-image
  replies (newest regenerate + local thumbnail/prompt).

## UX

- Trigger: type `/image <prompt>` in the composer (Enter/Send; intercepted before
  `/api/chat`) or press the image-sparkle button left of the textarea — it prefixes
  `/image ` and sends when there is text (on ≤480 px it sits inside the textarea's
  left padding beside the paperclip so the 390 px layout keeps `[textarea][mic][Send]`).
- Flow: user bubble (`/image <prompt>`) → assistant skeleton (square shimmer block
  with "Generating image…") → generated image in a rounded frame with **Download**
  and **Regenerate** buttons. Regenerate replaces the image in place and updates the
  stored message; Download uses an `<a download>` link.
- Errors are inline in the assistant bubble: 429 shows limit + reset countdown,
  501 "not configured", 401 offers Log in, other failures offer Retry. Guests get a
  notice with a Log in button that opens the account modal.
- Themes: all colors come from the existing CSS variables, with a light-theme
  shimmer variant and a `prefers-reduced-motion` fallback.

## Not included

- Image editing / inpainting / img2img, aspect-ratio or size options, seed control,
  negative prompts (flux-1-schnell only accepts prompt + steps).
- Guest generation, quotas across accounts/IPs, admin dashboards.
- A cleanup job for old `chat_image_gen_usage` rows (queries ignore rows outside the
  24 h window) and for orphaned R2 objects.
- Server-side update on Regenerate: the worker only appends the first image of a turn;
  the device that regenerates keeps the newest image locally (merged on sync) while a
  fresh device shows the first image served from the conversation copy.
- Prompt moderation beyond the provider's built-in filters.
