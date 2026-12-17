DROP TRIGGER IF EXISTS notify_new_reward_badges;
CREATE TRIGGER IF NOT EXISTS notify_new_reward_badges
AFTER UPDATE OF reward_badges ON users
WHEN OLD.reward_badges IS NOT NEW.reward_badges
BEGIN
    INSERT INTO notifications (user_id, type, message, target, created_at)
    SELECT NEW.id, 'badge_earned', '「' || min(b.name) || '」を獲得しました!',
           json_object('kind', 'route', 'value', '#settings/profile/badges?badge=' || replace(b.id, ':', '%3A'),
                       'badge', json_object('id', b.id, 'name', min(b.name))),
           strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM (
        SELECT CASE type WHEN 'text' THEN value WHEN 'object' THEN json_extract(value, '$.id') END AS id,
               CASE WHEN value = 'reward:first_post' THEN '_Poster_'
                    WHEN value = 'reward:nyax_user' THEN 'NyaXUser'
                    WHEN type = 'object' THEN CASE json_extract(value, '$.id')
                        WHEN 'reward:first_post' THEN '_Poster_'
                        WHEN 'reward:nyax_user' THEN 'NyaXUser'
                        ELSE json_extract(value, '$.name') END END AS name
        FROM json_each(NEW.reward_badges)
    ) b
    WHERE b.name IS NOT NULL AND (b.id IN ('reward:first_post', 'reward:nyax_user') OR b.id LIKE 'reward:custom:%')
      AND NOT EXISTS (
          SELECT 1 FROM json_each(OLD.reward_badges) o
          WHERE b.id = CASE o.type WHEN 'text' THEN o.value WHEN 'object' THEN json_extract(o.value, '$.id') END
      )
    GROUP BY b.id;
END;
