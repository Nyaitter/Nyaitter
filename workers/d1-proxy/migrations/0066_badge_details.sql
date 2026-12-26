ALTER TABLE extension_badges ADD COLUMN summary TEXT NOT NULL DEFAULT '所定の条件を達成したユーザー';
ALTER TABLE extension_badges ADD COLUMN flavor TEXT;

DROP TRIGGER IF EXISTS grant_extension_reward;
CREATE TRIGGER grant_extension_reward AFTER INSERT ON extension_badge_grants
BEGIN
    UPDATE users
    SET reward_badges = json_insert(reward_badges, '$[#]',
        json((SELECT json_patch(json_object('id', b.id, 'type', 'reward', 'name', b.name, 'summary', b.summary),
                           json_object('flavor', b.flavor))
         FROM extension_badges b WHERE b.id = NEW.badge_id)))
    WHERE users.id = NEW.user_id AND NOT EXISTS (
        SELECT 1 FROM json_each(reward_badges)
        WHERE CASE WHEN type = 'object' THEN json_extract(value, '$.id') END = NEW.badge_id
    );
END;
