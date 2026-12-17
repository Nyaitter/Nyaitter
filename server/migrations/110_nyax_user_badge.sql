CREATE OR REPLACE FUNCTION notify_new_reward_badges() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO notifications (user_id, type, message, target)
    SELECT NEW.id, 'badge_earned', '「' || min(b.name) || '」を獲得しました!',
           jsonb_build_object('kind', 'route', 'value', '#settings/profile/badges?badge=' || replace(b.id, ':', '%3A'),
                              'badge', jsonb_build_object('id', b.id, 'name', min(b.name)))
    FROM (
        SELECT CASE jsonb_typeof(value) WHEN 'string' THEN value #>> '{}' ELSE value->>'id' END AS id,
               CASE
                   WHEN value = '"reward:first_post"'::jsonb OR value->>'id' = 'reward:first_post' THEN '_Poster_'
                   WHEN value = '"reward:nyax_user"'::jsonb OR value->>'id' = 'reward:nyax_user' THEN 'NyaXUser'
                   ELSE value->>'name'
               END AS name
        FROM jsonb_array_elements(NEW.reward_badges)
    ) b
    WHERE b.name IS NOT NULL AND (b.id IN ('reward:first_post', 'reward:nyax_user') OR b.id LIKE 'reward:custom:%')
      AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(OLD.reward_badges) o(value)
          WHERE b.id = CASE jsonb_typeof(o.value) WHEN 'string' THEN o.value #>> '{}' ELSE o.value->>'id' END
      )
    GROUP BY b.id;
    RETURN NULL;
END $$;
