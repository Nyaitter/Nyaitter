-- Only defined system IDs may occupy the reserved namespace.
ALTER TABLE users ADD CONSTRAINT users_id_namespace_check CHECK (
  (id > 0 AND COALESCE(auth_provider, '') <> 'system')
  OR (id = -1 AND COALESCE(auth_provider, '') = 'system' AND name = 'Unknown_User' AND COALESCE(handle_id, '') = 'Unknown_User'
      AND scid IS NULL AND external_id IS NULL AND uuid IS NULL AND nyaitter_address IS NULL
      AND NOT admin AND NOT verify AND account_operation IS NULL)
);
INSERT INTO users (id, name, handle, handle_id, auth_provider)
VALUES (-1, 'Unknown_User', '#-1', 'Unknown_User', 'system');

CREATE FUNCTION protect_system_user_identity() RETURNS trigger AS $$
BEGIN
  IF OLD.id < 0 AND (TG_OP = 'DELETE' OR NEW.id IS DISTINCT FROM OLD.id) THEN
    RAISE EXCEPTION 'System user identity is reserved';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER users_protect_system_identity
BEFORE UPDATE OF id OR DELETE ON users
FOR EACH ROW EXECUTE FUNCTION protect_system_user_identity();

ALTER TABLE sessions ADD CONSTRAINT sessions_ordinary_user CHECK (user_id > 0);
ALTER TABLE user_auth_providers ADD CONSTRAINT auth_providers_ordinary_user CHECK (user_id > 0);
ALTER TABLE retired_user_ids ADD CONSTRAINT retired_user_ids_ordinary_user CHECK (id > 0);

CREATE OR REPLACE FUNCTION award_first_public_post() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND OLD.scheduled_at IS NULL THEN RETURN NULL; END IF;
    UPDATE users
       SET reward_badges = reward_badges || '["reward:first_post"]'::jsonb
     WHERE id = NEW.user_id AND id > 0 AND NOT (reward_badges ? 'reward:first_post')
       AND NOT (reward_badges @> '[{"revoked_reward":"reward:first_post"}]'::jsonb)
       AND NOT shadow AND COALESCE("freeze", '') = ''
       AND COALESCE(settings->>'lock', 'false') = 'false';
    RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION notify_new_reward_badges() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.id <= 0 THEN RETURN NULL; END IF;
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
