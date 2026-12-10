-- DM のキーコードで包んだ秘密鍵と、解錠の証明に使うチャレンジを保持する。版は保存のたびに進む。
ALTER TABLE dm_e2e_keys ADD COLUMN wrapped_private_key TEXT;
ALTER TABLE dm_e2e_keys ADD COLUMN salt TEXT;
ALTER TABLE dm_e2e_keys ADD COLUMN kdf_params TEXT;
ALTER TABLE dm_e2e_keys ADD COLUMN version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE dm_e2e_keys ADD COLUMN challenge TEXT;
ALTER TABLE dm_e2e_keys ADD COLUMN verifier TEXT;
ALTER TABLE dm_e2e_keys ADD COLUMN prev_verifier TEXT;
ALTER TABLE dm_e2e_keys ADD COLUMN rotation_expires_at TEXT;


-- 解錠の証明と失敗回数をセッションごとに持つ。アカウント全体の行は session_hash = ''。
CREATE TABLE IF NOT EXISTS dm_e2e_session_state (
	user_id INTEGER NOT NULL,
	session_hash TEXT NOT NULL,
	failures INTEGER NOT NULL DEFAULT 0,
	locked INTEGER NOT NULL DEFAULT 0,
	pending_verifier TEXT,
	pending_expires_at TEXT,
	proved_version INTEGER NOT NULL DEFAULT 0,
	updated_at TEXT DEFAULT (datetime('now')),
	PRIMARY KEY (user_id, session_hash)
);

-- 会話ごとの鍵を、版ごとに各メンバー向けに包んで保持する。
CREATE TABLE IF NOT EXISTS dm_conversation_key_versions (
	dm_id TEXT NOT NULL,
	version INTEGER NOT NULL,
	created_by INTEGER,
	claim TEXT,
	created_at TEXT DEFAULT (datetime('now')),
	PRIMARY KEY (dm_id, version)
);

CREATE TABLE IF NOT EXISTS dm_conversation_keys (
	dm_id TEXT NOT NULL,
	version INTEGER NOT NULL,
	user_id INTEGER NOT NULL,
	wrapped_key TEXT NOT NULL,
	wrapper_public_key TEXT NOT NULL,
	recipient_public_key TEXT NOT NULL,
	created_at TEXT DEFAULT (datetime('now')),
	PRIMARY KEY (dm_id, version, user_id)
);
