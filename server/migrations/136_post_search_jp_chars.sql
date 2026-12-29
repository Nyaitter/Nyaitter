-- 1文字の日本語検索に必要な文字集合だけを狭い表へ分離する。
CREATE OR REPLACE FUNCTION nyaitter_search_jp_chars(input text)
RETURNS smallint[]
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
STRICT
AS $fn$
  SELECT COALESCE(array_agg(DISTINCT (ascii(m[1])-12288)::smallint ORDER BY (ascii(m[1])-12288)::smallint), ARRAY[]::smallint[])
  FROM regexp_matches(input COLLATE "C", '[ぁ-ゖァ-ヺ㐀-鿿]', 'g') AS m
$fn$;

CREATE TABLE post_search_jp_chars (
  post_id INTEGER PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE ON UPDATE CASCADE,
  chars smallint[] NOT NULL
);

CREATE OR REPLACE FUNCTION nyaitter_sync_post_search_jp_chars()
RETURNS trigger
LANGUAGE plpgsql
AS $fn$
DECLARE
  next_chars smallint[];
BEGIN
  IF TG_OP = 'UPDATE'
      AND NEW.group_id IS NOT DISTINCT FROM OLD.group_id
      AND NEW.view_content_lower IS NOT DISTINCT FROM OLD.view_content_lower
      AND NEW.tags_search_text_lower IS NOT DISTINCT FROM OLD.tags_search_text_lower THEN
    RETURN NEW;
  END IF;
  IF NEW.group_id IS NULL THEN
    next_chars := nyaitter_search_jp_chars(COALESCE(NEW.view_content_lower, '') || chr(1) || COALESCE(NEW.tags_search_text_lower, ''));
  END IF;
  IF next_chars IS NULL OR cardinality(next_chars) = 0 THEN
    DELETE FROM post_search_jp_chars WHERE post_id = NEW.id;
  ELSE
    INSERT INTO post_search_jp_chars(post_id, chars) VALUES(NEW.id, next_chars)
    ON CONFLICT(post_id) DO UPDATE SET chars=EXCLUDED.chars
      WHERE post_search_jp_chars.chars IS DISTINCT FROM EXCLUDED.chars;
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER post_search_jp_chars_sync
AFTER INSERT OR UPDATE OF content, view_content, tags, group_id ON posts
FOR EACH ROW EXECUTE FUNCTION nyaitter_sync_post_search_jp_chars();

INSERT INTO post_search_jp_chars(post_id, chars)
SELECT p.id, c.chars
FROM posts p
CROSS JOIN LATERAL (
  SELECT nyaitter_search_jp_chars(COALESCE(p.view_content_lower, '') || chr(1) || COALESCE(p.tags_search_text_lower, '')) AS chars OFFSET 0
) c
WHERE p.group_id IS NULL AND cardinality(c.chars)>0;

CREATE INDEX idx_post_search_jp_chars ON post_search_jp_chars USING GIN(chars);
ANALYZE post_search_jp_chars;
