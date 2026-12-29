CREATE INDEX IF NOT EXISTS idx_posts_public_profile_count ON posts (user_id)
  WHERE group_id IS NULL AND scheduled_at IS NULL
    AND COALESCE(post_options->>'visibility', 'public') = 'public'
    AND COALESCE(post_options->'visibilityTargets', '[]'::jsonb) = '[]'::jsonb;

CREATE INDEX IF NOT EXISTS idx_posts_public_profile_media_count ON posts (user_id)
  WHERE group_id IS NULL AND scheduled_at IS NULL
    AND COALESCE(post_options->>'visibility', 'public') = 'public'
    AND COALESCE(post_options->'visibilityTargets', '[]'::jsonb) = '[]'::jsonb
    AND jsonb_typeof(attachments) = 'array'
    AND (attachments @> '[{"type":"image"}]'::jsonb OR attachments @> '[{"type":"video"}]'::jsonb);

CREATE INDEX IF NOT EXISTS translations_candidate_covering_idx
  ON translations (target_language, norm_length, source_language)
  INCLUDE (id, bigram_count);
DROP INDEX IF EXISTS translations_fuzzy_idx;
