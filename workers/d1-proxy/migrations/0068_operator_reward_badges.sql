CREATE TABLE IF NOT EXISTS operator_reward_badge_actions (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    badge_id TEXT NOT NULL,
    operation TEXT NOT NULL CHECK (operation IN ('grant','revoke')),
    actor TEXT NOT NULL,
    award TEXT CHECK (award IS NULL OR json_valid(award)),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS operator_reward_badge_actions_user ON operator_reward_badge_actions(user_id, created_at);
CREATE TRIGGER IF NOT EXISTS apply_operator_reward_badge_action
AFTER INSERT ON operator_reward_badge_actions
BEGIN
    UPDATE users SET reward_badges = (
        SELECT json_group_array(json(
            CASE WHEN b.type IN ('object','array') THEN b.value ELSE json_quote(b.value) END
        ))
        FROM (
            SELECT 0 AS extra, CAST(key AS INTEGER) AS pos, type, value
            FROM json_each(users.reward_badges)
            WHERE CASE type
                WHEN 'text' THEN value IS NOT NEW.badge_id
                WHEN 'object' THEN json_extract(value, '$.id') IS NOT NEW.badge_id
                              AND json_extract(value, '$.revoked_reward') IS NOT NEW.badge_id
                ELSE 1 END
            UNION ALL
            SELECT 1, 0, 'object', json_object('revoked_reward', NEW.badge_id) WHERE NEW.operation = 'revoke'
            UNION ALL
            SELECT 1, 0, 'object', NEW.award WHERE NEW.operation = 'grant' AND NEW.award IS NOT NULL
            ORDER BY extra, pos
        ) AS b
    ) WHERE users.id = NEW.user_id;
END;

DROP TRIGGER IF EXISTS first_public_post_insert;
DROP TRIGGER IF EXISTS first_public_post_publish;
CREATE TRIGGER first_public_post_insert AFTER INSERT ON posts
WHEN NEW.scheduled_at IS NULL AND NOT NEW.lock AND NEW.group_id IS NULL
     AND NEW.reply_to IS NULL AND NEW.repost_to IS NULL
BEGIN
    UPDATE users SET reward_badges = json_insert(reward_badges, '$[#]', 'reward:first_post')
    WHERE id = NEW.user_id AND NOT EXISTS (SELECT 1 FROM json_each(reward_badges) WHERE value = 'reward:first_post')
      AND NOT EXISTS (SELECT 1 FROM json_each(reward_badges)
          WHERE CASE WHEN type = 'object' THEN json_extract(value, '$.revoked_reward') END = 'reward:first_post')
      AND NOT shadow AND COALESCE(freeze, '') = ''
      AND COALESCE(CASE WHEN json_valid(settings) THEN json_extract(settings, '$.lock') END, 0) IN (0, 'false');
END;

CREATE TRIGGER first_public_post_publish AFTER UPDATE OF scheduled_at ON posts
WHEN OLD.scheduled_at IS NOT NULL AND NEW.scheduled_at IS NULL AND NOT NEW.lock
     AND NEW.group_id IS NULL AND NEW.reply_to IS NULL AND NEW.repost_to IS NULL
BEGIN
    UPDATE users SET reward_badges = json_insert(reward_badges, '$[#]', 'reward:first_post')
    WHERE id = NEW.user_id AND NOT EXISTS (SELECT 1 FROM json_each(reward_badges) WHERE value = 'reward:first_post')
      AND NOT EXISTS (SELECT 1 FROM json_each(reward_badges)
          WHERE CASE WHEN type = 'object' THEN json_extract(value, '$.revoked_reward') END = 'reward:first_post')
      AND NOT shadow AND COALESCE(freeze, '') = ''
      AND COALESCE(CASE WHEN json_valid(settings) THEN json_extract(settings, '$.lock') END, 0) IN (0, 'false');
END;
