CREATE TABLE IF NOT EXISTS github_contributor_checks (
  actor_id TEXT PRIMARY KEY CHECK (length(actor_id) BETWEEN 1 AND 20 AND actor_id NOT GLOB '*[^0-9]*'),
  eligible INTEGER NOT NULL DEFAULT 0,
  checked_at INTEGER,
  retry_after INTEGER NOT NULL DEFAULT 0
);
