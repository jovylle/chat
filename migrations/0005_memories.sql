-- Item 2.3 — saved memory (logged-in users): short user facts/preferences.
-- Capped at 50 rows per user and 300 chars per row in the Worker (worker/memory.js).
-- Shared DB: every table/index is prefixed `chat_` (see wrangler.jsonc).

CREATE TABLE IF NOT EXISTS chat_memories (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  text       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES chat_users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_chat_memories_user
  ON chat_memories(user_id, created_at);
