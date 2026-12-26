-- Item 2.5 — read-only share links.
-- One row per share link: a frozen JSON snapshot of the conversation at share
-- time. Revoking sets revoked_at (public reads filter it out); rows cascade
-- with their owner or conversation. Shared DB: `chat_` prefix on every table
-- and index (see wrangler.jsonc).

CREATE TABLE IF NOT EXISTS chat_shares (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  title           TEXT,
  snapshot_json   TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  revoked_at      INTEGER,
  FOREIGN KEY (user_id) REFERENCES chat_users(id) ON DELETE CASCADE,
  FOREIGN KEY (conversation_id) REFERENCES chat_conversations(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_chat_shares_user
  ON chat_shares(user_id, created_at DESC);
