-- Item 3.5 — Deep research usage (logged-in users): 5 runs per user per 24h.
-- One row per claimed run; checked/pruned in worker/research.js.
-- Shared DB: every table/index is prefixed `chat_` (see wrangler.jsonc).

CREATE TABLE IF NOT EXISTS chat_research_usage (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES chat_users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_chat_research_usage_user
  ON chat_research_usage(user_id, created_at);
