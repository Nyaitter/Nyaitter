-- 付与済みの実績は本人が書き換えられる表示設定とは別に保存する。
ALTER TABLE users ADD COLUMN IF NOT EXISTS reward_badges JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(reward_badges) = 'array');

CREATE OR REPLACE FUNCTION award_first_public_post() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND OLD.scheduled_at IS NULL THEN RETURN NULL; END IF;
    UPDATE users
       SET reward_badges = reward_badges || '["reward:first_post"]'::jsonb
     WHERE id = NEW.user_id AND NOT (reward_badges ? 'reward:first_post')
       AND NOT shadow AND COALESCE("freeze", '') = ''
       AND COALESCE(settings->>'lock', 'false') = 'false';
    RETURN NULL;
END $$;

CREATE OR REPLACE TRIGGER award_first_public_post
AFTER INSERT OR UPDATE OF scheduled_at ON posts FOR EACH ROW
WHEN (NEW.scheduled_at IS NULL AND NOT NEW.lock AND NEW.group_id IS NULL
      AND NEW.reply_to IS NULL AND NEW.repost_to IS NULL)
EXECUTE FUNCTION award_first_public_post();

-- 過去の対象ポストが一件でも残っていれば付与する。削除時の取り消しは行わない。
UPDATE users u
   SET reward_badges = reward_badges || '["reward:first_post"]'::jsonb
 WHERE NOT (reward_badges ? 'reward:first_post')
   AND NOT u.shadow AND COALESCE(u."freeze", '') = ''
   AND COALESCE(u.settings->>'lock', 'false') = 'false'
   AND EXISTS (
       SELECT 1 FROM posts p WHERE p.user_id = u.id
         AND p.scheduled_at IS NULL AND NOT p.lock AND p.group_id IS NULL
         AND p.reply_to IS NULL AND p.repost_to IS NULL
   );
