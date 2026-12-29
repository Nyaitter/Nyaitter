-- 投稿・メディアのプロフィール件数を投稿の変更と同じトランザクションで維持する。
CREATE TABLE user_profile_post_counts (
  user_id bigint PRIMARY KEY,
  post_count bigint NOT NULL CHECK (post_count >= 0),
  media_count bigint NOT NULL CHECK (media_count >= 0 AND media_count <= post_count)
);

CREATE FUNCTION profile_count_visible(g uuid, s timestamptz, opts jsonb)
RETURNS boolean LANGUAGE SQL IMMUTABLE PARALLEL SAFE AS $$
  SELECT g IS NULL AND s IS NULL
     AND COALESCE(opts->>'visibility', 'public') = 'public'
     AND COALESCE(opts->'visibilityTargets', '[]'::jsonb) = '[]'::jsonb
$$;

CREATE FUNCTION profile_count_media(a jsonb)
RETURNS boolean LANGUAGE SQL IMMUTABLE PARALLEL SAFE AS $$
  SELECT COALESCE(jsonb_typeof(a) = 'array'
     AND (a @> '[{"type":"image"}]'::jsonb OR a @> '[{"type":"video"}]'::jsonb), false)
$$;

INSERT INTO user_profile_post_counts(user_id,post_count,media_count)
SELECT user_id, count(*), count(*) FILTER (WHERE profile_count_media(attachments))
FROM posts WHERE profile_count_visible(group_id,scheduled_at,post_options)
GROUP BY user_id;

CREATE FUNCTION apply_profile_post_count_delta(uid bigint, pd bigint, md bigint)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF pd = 0 AND md = 0 THEN RETURN; END IF;
  UPDATE user_profile_post_counts
  SET post_count = post_count + pd, media_count = media_count + md
  WHERE user_id = uid;
  IF NOT FOUND THEN
    INSERT INTO user_profile_post_counts(user_id,post_count,media_count)
    VALUES(uid,pd,md)
    ON CONFLICT (user_id) DO UPDATE
    SET post_count = user_profile_post_counts.post_count + EXCLUDED.post_count,
        media_count = user_profile_post_counts.media_count + EXCLUDED.media_count;
  END IF;
  DELETE FROM user_profile_post_counts WHERE user_id = uid AND post_count = 0;
END $$;

-- 一括投入・削除も利用者ごとに一度だけ反映する。
CREATE FUNCTION profile_post_count_inserted()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d record;
BEGIN
  FOR d IN SELECT user_id, count(*) AS pc, count(*) FILTER (WHERE profile_count_media(attachments)) AS mc
    FROM new_posts WHERE profile_count_visible(group_id,scheduled_at,post_options)
    GROUP BY user_id ORDER BY user_id
  LOOP
    PERFORM apply_profile_post_count_delta(d.user_id,d.pc,d.mc);
  END LOOP;
  RETURN NULL;
END $$;

CREATE FUNCTION profile_post_count_deleted()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d record;
BEGIN
  FOR d IN SELECT user_id, count(*) AS pc, count(*) FILTER (WHERE profile_count_media(attachments)) AS mc
    FROM old_posts WHERE profile_count_visible(group_id,scheduled_at,post_options)
    GROUP BY user_id ORDER BY user_id
  LOOP
    PERFORM apply_profile_post_count_delta(d.user_id,-d.pc,-d.mc);
  END LOOP;
  RETURN NULL;
END $$;

CREATE FUNCTION profile_post_count_updated()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE op int; np int; om int; nm int;
BEGIN
  op := profile_count_visible(OLD.group_id,OLD.scheduled_at,OLD.post_options)::int;
  np := profile_count_visible(NEW.group_id,NEW.scheduled_at,NEW.post_options)::int;
  om := op * profile_count_media(OLD.attachments)::int;
  nm := np * profile_count_media(NEW.attachments)::int;
  IF OLD.user_id = NEW.user_id THEN
    PERFORM apply_profile_post_count_delta(NEW.user_id,np-op,nm-om);
  ELSIF OLD.user_id < NEW.user_id THEN
    PERFORM apply_profile_post_count_delta(OLD.user_id,-op,-om);
    PERFORM apply_profile_post_count_delta(NEW.user_id,np,nm);
  ELSE
    PERFORM apply_profile_post_count_delta(NEW.user_id,np,nm);
    PERFORM apply_profile_post_count_delta(OLD.user_id,-op,-om);
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION profile_post_count_truncated()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  TRUNCATE user_profile_post_counts;
  RETURN NULL;
END $$;

CREATE TRIGGER profile_post_count_inserted AFTER INSERT ON posts
REFERENCING NEW TABLE AS new_posts FOR EACH STATEMENT EXECUTE FUNCTION profile_post_count_inserted();
CREATE TRIGGER profile_post_count_deleted AFTER DELETE ON posts
REFERENCING OLD TABLE AS old_posts FOR EACH STATEMENT EXECUTE FUNCTION profile_post_count_deleted();
-- インプレッション・リアクションなどの更新ではカウンタに触れない。
CREATE TRIGGER profile_post_count_updated AFTER UPDATE OF user_id,group_id,scheduled_at,post_options,attachments ON posts
FOR EACH ROW EXECUTE FUNCTION profile_post_count_updated();
CREATE TRIGGER profile_post_count_truncated AFTER TRUNCATE ON posts
FOR EACH STATEMENT EXECUTE FUNCTION profile_post_count_truncated();

DROP INDEX IF EXISTS idx_posts_public_profile_count;
DROP INDEX IF EXISTS idx_posts_public_profile_media_count;

-- 親和性200件の取得に必要な時刻も同じ索引で読み出す。
CREATE INDEX idx_user_keyword_affinities_user_score_covering
  ON user_keyword_affinities (user_id, score DESC, keyword) INCLUDE (updated_at);
DROP INDEX idx_user_keyword_affinities_user_score;
ALTER INDEX idx_user_keyword_affinities_user_score_covering RENAME TO idx_user_keyword_affinities_user_score;
