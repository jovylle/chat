# Roadmap: chat.uft1.com toward ChatGPT / Claude.ai / Gemini parity

Goal: near feature parity with chatgpt.com, claude.ai and gemini.google.com, in batches.
Hard constraints (from AGENTS.md): no frontend build step, instant-write textarea,
zero runtime deps in the Worker, `chat_` table prefix in the shared D1.

Status is tracked by the checkboxes. A feature is done only when: code merged to master,
`npm test` passes, it works in a real browser check, and it is deployed and visible on
https://chat.uft1.com. Update this file in the same commit.

## Step 0: make parallel work possible
- [x] 0.1 Split `public/index.html` (inline CSS+JS, ~3,500 lines) into `public/css/app.css`
      and several classic (non-module) scripts under `public/js/`, loaded in order, no
      behavior change. Update `sw.js` precache list. Page must look and work identical.

## Batch 1: frontend features
- [x] 1.1 Edit a sent message and resend (truncates the thread after it)
- [x] 1.2 Response versions on regenerate (‹ 1/3 ›)
- [x] 1.3 Thumbs up/down feedback on replies (stored locally; sent to server if logged in)
- [x] 1.4 Code blocks: copy button, language label, download
- [x] 1.5 Conversation search (title + message text)
- [x] 1.6 Folders for conversations
- [x] 1.7 Keyboard shortcuts (new chat, focus input, search, stop) plus a help sheet
- [x] 1.8 LaTeX and Mermaid rendering (lazy-loaded)
- [x] 1.9 Voice dictation into the input (Web Speech API, hidden if unsupported)
- [x] 1.10 Auto-generated conversation titles
- [x] 1.11 Stop and Continue generating

## Batch 2: backend features
- [x] 2.1 Image and file attachments (R2 `ATTACHMENTS`), vision models
- [x] 2.2 Web search tool
- [x] 2.3 Saved memory
- [ ] 2.4 Projects (shared instructions and files per project)
- [x] 2.5 Read-only share links

## Batch 3: larger features (design first)
- [ ] 3.1 Artifacts / Canvas side panel
- [ ] 3.2 Sandboxed code execution
- [ ] 3.3 Image generation
- [ ] 3.4 Voice mode
- [ ] 3.5 Deep research
