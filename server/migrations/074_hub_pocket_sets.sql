-- NyaitterHub の Pocket（ピッカーに入れた絵文字セット）をユーザーごとに保持する。
CREATE TABLE IF NOT EXISTS hub_pocket_sets (
	user_id INTEGER NOT NULL,
	set_id TEXT NOT NULL,
	created_at BIGINT NOT NULL,
	PRIMARY KEY (user_id, set_id)
);
