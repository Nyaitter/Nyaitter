-- NyaitterHub の絵文字セットとテーマ。
CREATE TABLE IF NOT EXISTS hub_emoji_sets (
	id TEXT PRIMARY KEY,
	owner_id INTEGER NOT NULL,
	created_at BIGINT NOT NULL,
	data JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS hub_themes (
	id TEXT PRIMARY KEY,
	owner_id INTEGER NOT NULL,
	created_at BIGINT NOT NULL,
	data JSONB NOT NULL
);
