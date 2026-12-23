-- NyaitterHub の絵文字セットとテーマ。
CREATE TABLE IF NOT EXISTS hub_emoji_sets (
	id TEXT PRIMARY KEY,
	owner_id INTEGER NOT NULL,
	created_at INTEGER NOT NULL,
	data TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_hub_emoji_sets_owner_created
	ON hub_emoji_sets (owner_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_hub_emoji_sets_created
	ON hub_emoji_sets (created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS hub_themes (
	id TEXT PRIMARY KEY,
	owner_id INTEGER NOT NULL,
	created_at INTEGER NOT NULL,
	data TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_hub_themes_owner_created
	ON hub_themes (owner_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_hub_themes_created
	ON hub_themes (created_at DESC, id DESC);
