-- 高度検索のタグ部分一致を trigram 索引で引けるよう、タグ要素を区切り文字
-- （通常のタグや検索語には現れない制御文字）で連結した検索用テキストを
-- 生成列として持ち、その GIN trigram インデックスを持つ。要素単位の
-- 部分一致と等価になる。
CREATE OR REPLACE FUNCTION nyaitter_tags_search_text(tags jsonb)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $fn$
  SELECT CASE
    WHEN tags IS NULL OR jsonb_typeof(tags) <> 'array' THEN ''
    ELSE COALESCE(array_to_string(ARRAY(SELECT jsonb_array_elements_text(tags)), chr(1)), '')
  END
$fn$;

ALTER TABLE posts ADD COLUMN IF NOT EXISTS tags_search_text text
  GENERATED ALWAYS AS (nyaitter_tags_search_text(tags)) STORED;

CREATE INDEX IF NOT EXISTS idx_posts_tags_search_trgm ON posts USING gin (tags_search_text gin_trgm_ops);
