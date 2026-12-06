-- AutoMod の報告は報告者ID 0を使うため、報告者への外部キー制約を外す。
ALTER TABLE moderation_reports DROP CONSTRAINT IF EXISTS moderation_reports_reporter_user_id_fkey;
