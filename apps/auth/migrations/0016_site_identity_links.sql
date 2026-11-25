-- A site identity may belong to only one game account and vice versa.
-- Populated only after proving both the Supabase session and the game session.
CREATE TABLE IF NOT EXISTS site_identity_links (
  game_account_id INTEGER PRIMARY KEY,
  site_user_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
