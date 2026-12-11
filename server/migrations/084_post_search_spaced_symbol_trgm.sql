-- 記号や絵文字だけの短い語も候補確認で引けるようにする。文字間に 0 を
-- 挟んだ形では記号が trigram の語を区切ってしまうため、対象の記号を
-- z と16進数と z の並びに置き換えた形へ索引を張り直す。対象範囲は
-- PostgresAdapter の SPACED_SYMBOL_RANGES と一致させる。範囲内の文字と
-- 数字は置き換えの対象に含めない。
CREATE OR REPLACE FUNCTION nyaitter_search_spaced(input text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $fn$
  SELECT CASE
    WHEN input IS NULL THEN NULL
    WHEN input !~ '[\u00a1-\u00a9\u00ab-\u00b1\u00b4\u00b6-\u00b8\u00bb\u00bf\u00d7\u00f7\u0300-\u036f\u2000-\u205f\u2190-\u245f\u2500-\u2775\u2794-\u2bff\u3000-\u3004\u3008-\u3020\u302e-\u3030\u303d-\u303f\ufe00-\ufe0f\ufe30-\ufe6f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65\U0001f000-\U0001f0ff\U0001f10d-\U0001faff]'
      THEN regexp_replace(input, '([\s\S])', '0\1', 'g') || '0'
    ELSE COALESCE((
      SELECT string_agg(
        CASE
          WHEN ch ~ '[\u00a1-\u00a9\u00ab-\u00b1\u00b4\u00b6-\u00b8\u00bb\u00bf\u00d7\u00f7\u0300-\u036f\u2000-\u205f\u2190-\u245f\u2500-\u2775\u2794-\u2bff\u3000-\u3004\u3008-\u3020\u302e-\u3030\u303d-\u303f\ufe00-\ufe0f\ufe30-\ufe6f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65\U0001f000-\U0001f0ff\U0001f10d-\U0001faff]' THEN '0z' || to_hex(ascii(ch)) || 'z'
          ELSE '0' || ch
        END, '' ORDER BY ord)
      FROM unnest(regexp_split_to_array(input, '')) WITH ORDINALITY AS t(ch, ord)
    ), '') || '0'
  END
$fn$;

CREATE INDEX IF NOT EXISTS idx_posts_search_spaced_trgm_v2
  ON posts USING gin ((nyaitter_search_spaced(COALESCE(view_content_lower, '') || chr(1) || COALESCE(tags_search_text_lower, ''))) gin_trgm_ops);
DROP INDEX IF EXISTS idx_posts_search_spaced_trgm;
ALTER INDEX idx_posts_search_spaced_trgm_v2 RENAME TO idx_posts_search_spaced_trgm;
