CREATE TABLE IF NOT EXISTS reward_badge_notification_epoch (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
INSERT OR IGNORE INTO reward_badge_notification_epoch(id) VALUES (1);

CREATE TABLE IF NOT EXISTS reward_tenure_notification_progress (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    months INTEGER NOT NULL CHECK (months > 0 AND (months < 12 OR months % 12 = 0))
);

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
                    WHEN type = 'object' THEN json_extract(value, '$.name') END AS name
        FROM json_each(NEW.reward_badges)
    ) b
    WHERE b.name IS NOT NULL AND (b.id = 'reward:first_post' OR b.id LIKE 'reward:custom:%')
      AND NOT EXISTS (
          SELECT 1 FROM json_each(OLD.reward_badges) o
          WHERE b.id = CASE o.type WHEN 'text' THEN o.value WHEN 'object' THEN json_extract(o.value, '$.id') END
      )
    GROUP BY b.id;
END;

CREATE TRIGGER IF NOT EXISTS notify_reward_tenure_insert
AFTER INSERT ON reward_tenure_notification_progress
BEGIN
    INSERT INTO notifications (user_id, type, message, target, created_at)
    SELECT NEW.user_id, 'badge_earned', '「' || name || '」を獲得しました!',
           json_object('kind','route','value','#settings/profile/badges?badge=reward%3Amonths_with_nyaitter',
                       'badge',json_object('id','reward:months_with_nyaitter','name',name,'months',NEW.months)),
           strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM (SELECT CASE WHEN NEW.months = 1 THEN '1 Month'
                           WHEN NEW.months < 12 THEN NEW.months || ' Months'
                           WHEN NEW.months = 12 THEN '1 Year'
                           ELSE (NEW.months / 12) || ' Years' END || ' with Nyaitter' AS name);
END;

CREATE TRIGGER IF NOT EXISTS notify_reward_tenure_update
AFTER UPDATE OF months ON reward_tenure_notification_progress WHEN NEW.months > OLD.months
BEGIN
    INSERT INTO notifications (user_id, type, message, target, created_at)
    SELECT NEW.user_id, 'badge_earned', '「' || name || '」を獲得しました!',
           json_object('kind','route','value','#settings/profile/badges?badge=reward%3Amonths_with_nyaitter',
                       'badge',json_object('id','reward:months_with_nyaitter','name',name,'months',NEW.months)),
           strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM (SELECT CASE WHEN NEW.months = 1 THEN '1 Month'
                           WHEN NEW.months < 12 THEN NEW.months || ' Months'
                           WHEN NEW.months = 12 THEN '1 Year'
                           ELSE (NEW.months / 12) || ' Years' END || ' with Nyaitter' AS name);
END;
