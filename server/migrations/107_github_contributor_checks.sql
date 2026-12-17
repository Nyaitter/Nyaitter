CREATE TABLE IF NOT EXISTS github_contributor_checks (
  actor_id TEXT PRIMARY KEY CHECK (actor_id ~ '^[1-9][0-9]{0,19}$'),
  eligible BOOLEAN NOT NULL DEFAULT FALSE,
  checked_at BIGINT,
  retry_after BIGINT NOT NULL DEFAULT 0
);
