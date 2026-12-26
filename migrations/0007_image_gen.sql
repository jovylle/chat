-- Item 3.3 — image generation usage (rolling 24h per-user cap of 20 images).
-- One row per successful generation; rows older than the 24h window are
-- ignored by the query (worker/image-gen.js). Prompts are never stored here.
-- Shared DB: every table/index is prefixed `chat_` / `idx_chat_`.

CREATE TABLE IF NOT EXISTS chat_image_gen_usage (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES chat_users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_chat_image_gen_usage_user
  ON chat_image_gen_usage(user_id, created_at);
