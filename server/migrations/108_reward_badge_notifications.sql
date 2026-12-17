CREATE TABLE IF NOT EXISTS reward_badge_notification_epoch (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    started_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO reward_badge_notification_epoch(id) VALUES (1) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS reward_tenure_notification_progress (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    months INTEGER NOT NULL CHECK (months > 0 AND (months < 12 OR months % 12 = 0))
);

CREATE OR REPLACE FUNCTION notify_new_reward_badges() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO notifications (user_id, type, message, target)
    SELECT NEW.id, 'badge_earned', '「' || min(b.name) || '」を獲得しました!',
           jsonb_build_object('kind', 'route', 'value', '#settings/profile/badges?badge=' || replace(b.id, ':', '%3A'),
                              'badge', jsonb_build_object('id', b.id, 'name', min(b.name)))
    FROM (
        SELECT CASE jsonb_typeof(value) WHEN 'string' THEN value #>> '{}' ELSE value->>'id' END AS id,
               CASE WHEN value = '"reward:first_post"'::jsonb THEN '_Poster_' ELSE value->>'name' END AS name
        FROM jsonb_array_elements(NEW.reward_badges)
    ) b
    WHERE b.name IS NOT NULL AND (b.id = 'reward:first_post' OR b.id LIKE 'reward:custom:%')
      AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(OLD.reward_badges) o(value)
          WHERE b.id = CASE jsonb_typeof(o.value) WHEN 'string' THEN o.value #>> '{}' ELSE o.value->>'id' END
      )
    GROUP BY b.id;
    RETURN NULL;
END $$;

CREATE OR REPLACE TRIGGER notify_new_reward_badges
AFTER UPDATE OF reward_badges ON users
FOR EACH ROW WHEN (OLD.reward_badges IS DISTINCT FROM NEW.reward_badges)
EXECUTE FUNCTION notify_new_reward_badges();
