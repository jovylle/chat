-- Item 1.3 — thumbs up/down feedback on assistant replies (logged-in users).
-- One row per (user, conversation, message index), upserted on change; a
-- cleared rating deletes the row. Shared DB: `chat_` prefix on every table
-- and index (see wrangler.jsonc).

CREATE TABLE IF NOT EXISTS chat_feedback (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  message_index   INTEGER NOT NULL,
  rating          TEXT NOT NULL CHECK (rating IN ('up', 'down')),
  reason          TEXT,
  detail          TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES chat_users(id) ON DELETE CASCADE,
  FOREIGN KEY (conversation_id) REFERENCES chat_conversations(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_feedback_user_conversation_message
  ON chat_feedback(user_id, conversation_id, message_index);
