CREATE TABLE IF NOT EXISTS ai_recommendation_runtime (
    id boolean PRIMARY KEY DEFAULT true CHECK (id),
    state jsonb NOT NULL DEFAULT '{}'
);

INSERT INTO ai_recommendation_runtime (id) VALUES (true) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS post_recommendation_features (
    post_id integer PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
    generation text NOT NULL,
    revision text NOT NULL,
    feature jsonb,
    expires_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS post_recommendation_features_expiry_idx
    ON post_recommendation_features (expires_at DESC, post_id DESC);

CREATE OR REPLACE FUNCTION invalidate_post_recommendation_features() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM post_recommendation_features WHERE post_id = NEW.id;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS invalidate_post_recommendation_features ON posts;
CREATE TRIGGER invalidate_post_recommendation_features
AFTER UPDATE OF content, lock, group_id, scheduled_at, mask, age_rating, reply_to, repost_to ON posts
FOR EACH ROW
WHEN ((OLD.content, OLD.lock, OLD.group_id, OLD.scheduled_at, OLD.mask, OLD.age_rating, OLD.reply_to, OLD.repost_to)
    IS DISTINCT FROM
      (NEW.content, NEW.lock, NEW.group_id, NEW.scheduled_at, NEW.mask, NEW.age_rating, NEW.reply_to, NEW.repost_to))
EXECUTE FUNCTION invalidate_post_recommendation_features();

CREATE OR REPLACE FUNCTION invalidate_author_recommendation_features() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM post_recommendation_features f USING posts p WHERE f.post_id = p.id AND p.user_id = NEW.id;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS invalidate_author_recommendation_features ON users;
CREATE TRIGGER invalidate_author_recommendation_features
AFTER UPDATE OF settings, shadow, "freeze", account_operation, auth_provider ON users
FOR EACH ROW
WHEN ((OLD.settings -> 'lock', OLD.shadow, OLD."freeze", OLD.account_operation, OLD.auth_provider)
    IS DISTINCT FROM
      (NEW.settings -> 'lock', NEW.shadow, NEW."freeze", NEW.account_operation, NEW.auth_provider))
EXECUTE FUNCTION invalidate_author_recommendation_features();
