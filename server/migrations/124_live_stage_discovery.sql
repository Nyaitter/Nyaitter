CREATE INDEX IF NOT EXISTS idx_spaces_public_live_created
    ON spaces (created_at DESC, id DESC)
    WHERE visibility = 'public'
      AND (CASE WHEN stage_settings IS JSON OBJECT THEN stage_settings::jsonb @> '{"version":1,"status":"live"}'::jsonb ELSE false END);
