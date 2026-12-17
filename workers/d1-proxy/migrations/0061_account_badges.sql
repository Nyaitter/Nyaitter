ALTER TABLE users ADD COLUMN reward_badges TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(reward_badges) AND json_type(reward_badges) = 'array');

CREATE TRIGGER first_public_post_insert AFTER INSERT ON posts
WHEN NEW.scheduled_at IS NULL AND NOT NEW.lock AND NEW.group_id IS NULL
     AND NEW.reply_to IS NULL AND NEW.repost_to IS NULL
BEGIN
    UPDATE users SET reward_badges = json_insert(reward_badges, '$[#]', 'reward:first_post')
    WHERE id = NEW.user_id AND NOT EXISTS (SELECT 1 FROM json_each(reward_badges) WHERE value = 'reward:first_post')
      AND NOT shadow AND COALESCE(freeze, '') = ''
      AND COALESCE(CASE WHEN json_valid(settings) THEN json_extract(settings, '$.lock') END, 0) IN (0, 'false');
END;

CREATE TRIGGER first_public_post_publish AFTER UPDATE OF scheduled_at ON posts
WHEN OLD.scheduled_at IS NOT NULL AND NEW.scheduled_at IS NULL AND NOT NEW.lock
     AND NEW.group_id IS NULL AND NEW.reply_to IS NULL AND NEW.repost_to IS NULL
BEGIN
    UPDATE users SET reward_badges = json_insert(reward_badges, '$[#]', 'reward:first_post')
    WHERE id = NEW.user_id AND NOT EXISTS (SELECT 1 FROM json_each(reward_badges) WHERE value = 'reward:first_post')
      AND NOT shadow AND COALESCE(freeze, '') = ''
      AND COALESCE(CASE WHEN json_valid(settings) THEN json_extract(settings, '$.lock') END, 0) IN (0, 'false');
END;

UPDATE users SET reward_badges = json_insert(reward_badges, '$[#]', 'reward:first_post')
WHERE NOT EXISTS (SELECT 1 FROM json_each(reward_badges) WHERE value = 'reward:first_post')
  AND NOT shadow AND COALESCE(freeze, '') = ''
  AND COALESCE(CASE WHEN json_valid(settings) THEN json_extract(settings, '$.lock') END, 0) IN (0, 'false')
  AND EXISTS (
      SELECT 1 FROM posts p WHERE p.user_id = users.id
        AND p.scheduled_at IS NULL AND NOT p.lock AND p.group_id IS NULL
        AND p.reply_to IS NULL AND p.repost_to IS NULL
  );
