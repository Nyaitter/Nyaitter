-- NyaitterHub の絵文字セットとテーマを報告対象に加える。
ALTER TABLE moderation_reports DROP CONSTRAINT IF EXISTS moderation_reports_target_kind_check;
ALTER TABLE moderation_reports ADD CONSTRAINT moderation_reports_target_kind_check
    CHECK (target_kind IN ('user', 'post', 'dm', 'dm_message', 'hub_emoji_set', 'hub_theme'));
