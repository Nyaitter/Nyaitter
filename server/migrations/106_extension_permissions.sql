-- 発行者と実行キーを台帳に残す。バッジ定義は作成後に変更しない。
CREATE TABLE IF NOT EXISTS extension_badges (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS extension_badge_grants (
    badge_id TEXT NOT NULL REFERENCES extension_badges(id),
    user_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    granted_by TEXT NOT NULL,
    granted_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (badge_id, user_id)
);

-- 外部アプリが指定できるのは認証方式のみ。証明・認証情報はここに入れない。
CREATE TABLE IF NOT EXISTS extension_link_requests (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    provider TEXT NOT NULL,
    actor TEXT NOT NULL,
    access_token_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS extension_link_requests_user ON extension_link_requests(user_id);
CREATE INDEX IF NOT EXISTS extension_badge_grants_user ON extension_badge_grants(user_id);

-- 台帳とユーザーへの付与を同じトランザクションで行う。
CREATE OR REPLACE FUNCTION grant_extension_reward() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    UPDATE users u SET reward_badges = u.reward_badges ||
        jsonb_build_array(jsonb_build_object('id', b.id, 'type', 'reward', 'name', b.name))
    FROM extension_badges b
    WHERE u.id = NEW.user_id AND b.id = NEW.badge_id
      AND NOT (u.reward_badges @> jsonb_build_array(jsonb_build_object('id', b.id)));
    RETURN NULL;
END $$;

CREATE OR REPLACE TRIGGER grant_extension_reward
AFTER INSERT ON extension_badge_grants FOR EACH ROW EXECUTE FUNCTION grant_extension_reward();
