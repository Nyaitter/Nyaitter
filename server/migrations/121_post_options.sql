ALTER TABLE posts ADD COLUMN post_options jsonb NOT NULL DEFAULT '{}'::jsonb;
