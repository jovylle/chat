-- Item 2.4 — Projects: a named group with shared instructions and up to 5
-- text knowledge files (logged-in users). Guests keep projects in localStorage.
-- Caps enforced in worker/projects.js (name 80, instructions 4000 chars,
-- 5 files, 100KB per file, 150KB injected context).
-- Shared DB: every table/index is prefixed `chat_` (see wrangler.jsonc).

CREATE TABLE IF NOT EXISTS chat_projects (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL,
  name         TEXT NOT NULL,
  instructions TEXT NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES chat_users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_chat_projects_user
  ON chat_projects(user_id, updated_at);

CREATE TABLE IF NOT EXISTS chat_project_files (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  name       TEXT NOT NULL,
  content    TEXT NOT NULL,
  size       INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (project_id) REFERENCES chat_projects(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES chat_users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_chat_project_files_project
  ON chat_project_files(project_id, created_at);
