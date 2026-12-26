CREATE UNIQUE INDEX IF NOT EXISTS idx_moderation_reports_open_appeal_application
  ON moderation_reports (reporter_user_id, assignment_type)
  WHERE status <> 'resolved' AND assignment_type IN ('freeze_appeal', 'verification_application');
