-- Item 2.1 — image attachments metadata (bytes live in R2 binding ATTACHMENTS).
-- Ownership is enforced per session user on GET /api/attachments/:id.
-- Shared DB: every table/index is prefixed `chat_` / `idx_chat_`.

CREATE TABLE IF NOT EXISTS chat_attachments (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL,
  r2_key       TEXT NOT NULL UNIQUE,
  filename     TEXT,
  content_type TEXT NOT NULL,
  size         INTEGER NOT NULL,
  created_at   INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES chat_users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_chat_attachments_user
  ON chat_attachments(user_id, created_at);
