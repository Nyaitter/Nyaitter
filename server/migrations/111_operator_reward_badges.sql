-- 操作記録はアカウント削除後も残す。現在の付与・取り消しはユーザー行で管理する。
CREATE TABLE IF NOT EXISTS operator_reward_badge_actions (
    id UUID PRIMARY KEY,
    user_id INTEGER NOT NULL,
    badge_id TEXT NOT NULL,
    operation TEXT NOT NULL CHECK (operation IN ('grant','revoke')),
    actor TEXT NOT NULL,
    award JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS operator_reward_badge_actions_user ON operator_reward_badge_actions(user_id, created_at);

CREATE OR REPLACE FUNCTION apply_operator_reward_badge_action() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    UPDATE users AS u SET reward_badges =
        (SELECT coalesce(jsonb_agg(entry ORDER BY pos), '[]'::jsonb)
         FROM jsonb_array_elements(u.reward_badges) WITH ORDINALITY AS b(entry,pos)
         WHERE entry IS DISTINCT FROM to_jsonb(NEW.badge_id)
           AND entry->>'id' IS DISTINCT FROM NEW.badge_id
           AND entry->>'revoked_reward' IS DISTINCT FROM NEW.badge_id)
        || CASE WHEN NEW.operation = 'revoke' THEN jsonb_build_array(jsonb_build_object('revoked_reward',NEW.badge_id))
                WHEN NEW.award IS NOT NULL THEN jsonb_build_array(NEW.award) ELSE '[]'::jsonb END
    WHERE u.id = NEW.user_id;
    RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER apply_operator_reward_badge_action
AFTER INSERT ON operator_reward_badge_actions FOR EACH ROW EXECUTE FUNCTION apply_operator_reward_badge_action();

CREATE OR REPLACE FUNCTION award_first_public_post() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND OLD.scheduled_at IS NULL THEN RETURN NULL; END IF;
    UPDATE users
       SET reward_badges = reward_badges || '["reward:first_post"]'::jsonb
     WHERE id = NEW.user_id AND NOT (reward_badges ? 'reward:first_post')
       AND NOT (reward_badges @> '[{"revoked_reward":"reward:first_post"}]'::jsonb)
       AND NOT shadow AND COALESCE("freeze", '') = ''
       AND COALESCE(settings->>'lock', 'false') = 'false';
    RETURN NULL;
END $$;
