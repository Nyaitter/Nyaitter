ALTER TABLE extension_badges ADD COLUMN IF NOT EXISTS summary TEXT NOT NULL DEFAULT '所定の条件を達成したユーザー';
ALTER TABLE extension_badges ADD COLUMN IF NOT EXISTS flavor TEXT;

CREATE OR REPLACE FUNCTION grant_extension_reward() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    UPDATE users u SET reward_badges = u.reward_badges ||
        jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
            'id', b.id, 'type', 'reward', 'name', b.name, 'summary', b.summary, 'flavor', b.flavor)))
    FROM extension_badges b
    WHERE u.id = NEW.user_id AND b.id = NEW.badge_id
      AND NOT (u.reward_badges @> jsonb_build_array(jsonb_build_object('id', b.id)));
    RETURN NULL;
END $$;
