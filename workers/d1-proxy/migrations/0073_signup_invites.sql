-- 新規登録招待コード（PostgreSQL 112_signup_invites.sql 相当）。
CREATE TABLE IF NOT EXISTS signup_invites (
	code_hash TEXT PRIMARY KEY,
	issuer_user_id INTEGER,
	issued_at TEXT NOT NULL,
	expires_at TEXT NOT NULL,
	redeemed_at TEXT
);

CREATE INDEX IF NOT EXISTS signup_invites_issuer_issued_at
	ON signup_invites (issuer_user_id, issued_at DESC)
	WHERE issuer_user_id IS NOT NULL;
