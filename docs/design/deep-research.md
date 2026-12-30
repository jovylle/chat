# Deep research (item 3.5)

Multi-step web research for logged-in users: `POST /api/research` streams SSE
progress and a cited report written from pages the Worker actually read. Server
code in `worker/research.js`; UI in `public/js/feat-deep-research.js` + a CSS
block. No new dependencies, no build step.

## Pipeline (one request, 60 s budget)

1. **Plan** — `fast` alias (non-stream, `max_tokens: 256`) returns 3-5 distinct
   search queries as a strict JSON array. The array is validated, cleaned,
   deduped and capped at 5; invalid/empty output (or a failed call) falls back
   to the question itself (200 chars).
2. **Search** — each query runs in parallel through the existing adapters in
   `worker/web-search.js` (`searchWeb`, first adapter with results wins, 5
   results each). Results are deduped by URL and capped at 12 sources.
3. **Read** — the top 6 source pages are fetched in parallel (guarded, below),
   readable text extracted (scripts/styles/nav/chrome stripped, headings and
   paragraphs kept, whitespace collapsed, 2800 chars/page, 15000 chars total (llm-gateway bot maxInputChars is 20000)
   injected into the model).
4. **Synthesize** — `smart` alias streams a Markdown report (Summary, Key
   findings with `[n]` citations, Caveats and conflicts, Sources) from only
   the extracted pages. If fewer than 2 pages could be read, both the system
   prompt and the user message tell the model to state that limitation near
   the top. The report tokens are forwarded as they arrive.

SSE events (`data: {type,...}`): `plan {queries}`, `search {queries, sources}`,
`read {url, ok, chars}` (one per page as it finishes), `sources {sources:[{title,url}]}`
(all collected sources, max 12 — numbering matches `[n]` citations), `token {delta}`,
`done`, `error {message}`. Fatal setup problems (not logged in, bad body, limit,
unconfigured gateway) are plain JSON 401/400/429/500/503 instead.

The finished turn is persisted to D1 by the Worker through the existing
`persistChatTurn` (same rows/title/token count as `/api/chat`) before `done`
is sent, so reload and multi-device sync behave like a normal reply.

## Limits, abuse and cost control

- **Auth required** (`getSessionUser`); guests get a 401 JSON error and the
  client shows "Log in to use Deep research."
- **5 runs per user per 24 h**, counted in `chat_research_usage`
  (`migrations/0008_research.sql`, prefixed `chat_`, FK cascade). A run is
  claimed after body validation and before any upstream call; older rows are
  pruned on claim. Over limit: 429 with `Retry-After`, `resetAt` and a friendly
  "Try again in 3h 12m" message.
- **60 s overall budget** via one `AbortController` (also linked to the client
  abort/Stop). Each page read has a 5 s timeout.
- **Input caps**: question 2000 chars, history last 4 messages at 2000 chars
  each, 5 queries, 5 results/query, 12 sources, 6 pages, 400 KB/page,
  2800 chars/page, 15000 chars total (llm-gateway bot maxInputChars is 20000) extracts. Two gateway calls per run
  (`fast` tiny + `smart` ≤ 4096 output tokens).
- **Privacy**: questions, history, page text and URLs are never logged; error
  logs carry only status codes or generic error names.

## SSRF / fetch guard (`readResearchPage`)

- `https` only; no credentials (`user:pass@`); hostname must not be an IPv4 or
  IPv6 literal (URL-normalised forms included, e.g. `2130706433`, `0x7f000001`,
  `[::1]`), `localhost`, `*.localhost`, `*.local`, `*.internal`; non-standard
  ports rejected (443 only).
- Redirects are followed manually (`redirect: 'manual'`), max 3 hops, with the
  same URL validation on every hop (relative `Location` resolved first).
- Only `text/html` and `text/plain` are accepted; the body is streamed and
  cancelled at 400 KB; non-2xx, empty extraction or unsupported types count as
  failed reads (reported as `read ok:false`, never fatal).
- Test-only override: `env.ALLOW_LOCAL_RESEARCH_FETCH === '1'` relaxes the
  origin/port checks so the smoke test can serve pages from a local mock
  server. It is never set in production; with it unset every rule is enforced.

## UX

- Trigger: `/research <question>` typed in the composer (Enter/Send). No new
  composer button, so the 390 px row (paperclip, textarea, globe, mic,
  headphones, Send) is unchanged.
- Guest: toast "Log in to use Deep research." with a Log in action; input is
  kept.
- Logged in: the user bubble is added, then an assistant bubble with a live
  checklist (Planning → Searching n queries → Reading k pages → Writing
  report) updated from `plan`/`search`/`read`/`token`. On the first token the
  checklist collapses to a one-line summary ("Deep research · 3 queries ·
  5 sources · 2 of 6 pages read") and the report streams in below with normal
  Markdown rendering, footer, quick replies and Prism highlighting.
- On completion the reply is saved through `updateActiveConversation` with
  `sources` (up to 12), so it persists locally and re-renders the same
  Sources chips row as web search (`FeatWebSearch.sync`). Server sync keeps
  sources locally via the existing `mergeSyncedMessages` hook.
- Errors: 401/429/5xx JSON or an SSE `error` replace the bubble with a short
  message + toast (429 keeps the server's reset wording); Stop keeps partial
  text. Partial reads are disclosed by the model per the prompt rule.
- Light/dark themes use the existing CSS variables; progress/error styles are
  responsive down to 390 px.

## Not included

Fetching PDFs or non-HTML pages, JavaScript rendering, deeper crawl levels,
follow-up question suggestions, streaming the plan queries to the UI, a
dedicated composer toggle button, per-user research history, and changing the
model aliases (always `fast` for planning, `smart` for the report).
