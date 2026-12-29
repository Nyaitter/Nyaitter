LOCK TABLE posts IN ACCESS EXCLUSIVE MODE;

CREATE TABLE post_impression_metrics (
  post_id bigint PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE ON UPDATE CASCADE,
  user_id bigint NOT NULL,
  reply_to bigint,
  created_at timestamptz,
  impression_view_count integer NOT NULL DEFAULT 0,
  impression_reaction_count integer NOT NULL DEFAULT 0,
  impression_detail_count integer NOT NULL DEFAULT 0,
  impression_raw_count integer NOT NULL DEFAULT 0
) WITH (fillfactor=85);

INSERT INTO post_impression_metrics
  (post_id,user_id,reply_to,created_at,impression_view_count,impression_reaction_count,impression_detail_count,impression_raw_count)
SELECT id,user_id,reply_to,created_at,COALESCE(impression_view_count,0),COALESCE(impression_reaction_count,0),COALESCE(impression_detail_count,0),COALESCE(impression_raw_count,0) FROM posts;

-- 旧列を削除する前に、全件の移行が一致していることを同一transaction内で確認する。
DO $$ BEGIN
 IF EXISTS (
   SELECT 1 FROM posts p FULL JOIN post_impression_metrics m ON p.id=m.post_id
   WHERE p.id IS NULL OR m.post_id IS NULL OR
     (p.user_id,p.reply_to,p.created_at,COALESCE(p.impression_view_count,0),COALESCE(p.impression_reaction_count,0),COALESCE(p.impression_detail_count,0),COALESCE(p.impression_raw_count,0))
     IS DISTINCT FROM
     (m.user_id,m.reply_to,m.created_at,m.impression_view_count,m.impression_reaction_count,m.impression_detail_count,m.impression_raw_count)
 ) THEN
   RAISE EXCEPTION 'Post impression migration verification failed';
 END IF;
END $$;

CREATE FUNCTION ny_sync_post_impression_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO post_impression_metrics(post_id,user_id,reply_to,created_at)
    VALUES(NEW.id,NEW.user_id,NEW.reply_to,NEW.created_at);
  ELSE
    UPDATE post_impression_metrics SET user_id=NEW.user_id,reply_to=NEW.reply_to,created_at=NEW.created_at WHERE post_id=NEW.id;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER ny_post_impression_insert AFTER INSERT ON posts
FOR EACH ROW EXECUTE FUNCTION ny_sync_post_impression_identity();
CREATE TRIGGER ny_post_impression_identity AFTER UPDATE OF user_id,reply_to,created_at ON posts
FOR EACH ROW WHEN ((OLD.user_id,OLD.reply_to,OLD.created_at) IS DISTINCT FROM (NEW.user_id,NEW.reply_to,NEW.created_at))
EXECUTE FUNCTION ny_sync_post_impression_identity();

CREATE INDEX idx_post_impression_author_exposure
 ON post_impression_metrics(user_id,created_at DESC) INCLUDE(impression_view_count);
CREATE INDEX idx_post_impression_reply_popular
 ON post_impression_metrics(reply_to,((COALESCE(impression_view_count,0)+COALESCE(impression_reaction_count,0)+COALESCE(impression_detail_count,0))) DESC,created_at DESC,post_id DESC)
 WHERE reply_to IS NOT NULL;
CREATE INDEX idx_post_impression_root_related
 ON post_impression_metrics((((COALESCE(impression_view_count,0)+COALESCE(impression_reaction_count,0)+COALESCE(impression_detail_count,0)))/100) DESC,created_at DESC,post_id DESC)
 WHERE reply_to IS NULL AND ((COALESCE(impression_view_count,0)+COALESCE(impression_reaction_count,0)+COALESCE(impression_detail_count,0))/100)>0;

ALTER TABLE posts
 DROP COLUMN impression_view_count,
 DROP COLUMN impression_reaction_count,
 DROP COLUMN impression_detail_count,
 DROP COLUMN impression_raw_count;
