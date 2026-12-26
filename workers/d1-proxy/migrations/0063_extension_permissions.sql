-- 発行者と実行キーを台帳に残す。バッジ定義は作成後に変更しない。
CREATE TABLE IF NOT EXISTS extension_badges (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS extension_badge_grants (
    badge_id TEXT NOT NULL REFERENCES extension_badges(id),
    user_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    granted_by TEXT NOT NULL,
    granted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (badge_id, user_id)
);

-- 外部アプリが指定できるのは認証方式のみ。証明・認証情報はここに入れない。
CREATE TABLE IF NOT EXISTS extension_link_requests (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    provider TEXT NOT NULL,
    actor TEXT NOT NULL,
    access_token_id TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at TEXT NOT NULL,
    consumed_at TEXT
);

CREATE INDEX IF NOT EXISTS extension_link_requests_user ON extension_link_requests(user_id);
CREATE INDEX IF NOT EXISTS extension_badge_grants_user ON extension_badge_grants(user_id);

-- 台帳とユーザーへの付与を同じトランザクションで行う。
CREATE TRIGGER IF NOT EXISTS grant_extension_reward AFTER INSERT ON extension_badge_grants
BEGIN
    UPDATE users
    SET reward_badges = json_insert(reward_badges, '$[#]', json_object(
        'id', NEW.badge_id, 'type', 'reward', 'name', (SELECT name FROM extension_badges WHERE id = NEW.badge_id)))
    WHERE id = NEW.user_id AND NOT EXISTS (
        SELECT 1 FROM json_each(reward_badges)
        WHERE CASE WHEN type = 'object' THEN json_extract(value, '$.id') END = NEW.badge_id
    );
END;
