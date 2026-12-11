-- ASCII の記号と空白、3文字以上の絵文字列も候補確認で引けるようにする。
-- ASCII の記号と空白は対応する1文字へ、それ以外の対象記号は z と16進数と
-- z の並びへ置き換えた形へ索引を張り直す。対象範囲と対応表は
-- PostgresAdapter の SPACED_ASCII_SYMBOLS と SPACED_SYMBOL_RANGES に
-- 一致させる。対応先は小文字化済みテキストに現れない大文字を使う。
CREATE OR REPLACE FUNCTION nyaitter_search_spaced(input text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $fn$
  SELECT CASE
    WHEN input IS NULL THEN NULL
    WHEN input !~ '[\u00a1-\u00a9\u00ab-\u00b1\u00ad\u00b4\u00b6-\u00b8\u00bb\u00bf\u00d7\u00f7\u0300-\u036f\u2000-\u205f\u2190-\u245f\u2460-\u24b5\u24ea\u2500-\u2775\u2794-\u2bff\u3000-\u3004\u3008-\u3020\u302e-\u3030\u303d-\u303f\ufe00-\ufe0f\ufe30-\ufe6f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65\U0001f000-\U0001f0ff\U0001f10d-\U0001faff]'
      THEN translate(regexp_replace(input, '([\s\S])', '0\1', 'g') || '0',
        E' !"#$%&''()*+,-./:;<=>?@[\\]^_`{|}~\t\n\r\u00a0',
        'ᎠᎡᎢᎣᎤᎥᎦᎧᎨᎩᎪᎫᎬᎭᎮᎯᎰᎱᎲᎳᎴᎵᎶᎷᎸᎹᎺᎻᎼᎽᎾᎿᏀᏁᏂᏃᏄ')
    ELSE COALESCE((
      SELECT string_agg(
        CASE
          WHEN ch ~ '[\u00a1-\u00a9\u00ab-\u00b1\u00ad\u00b4\u00b6-\u00b8\u00bb\u00bf\u00d7\u00f7\u0300-\u036f\u2000-\u205f\u2190-\u245f\u2460-\u24b5\u24ea\u2500-\u2775\u2794-\u2bff\u3000-\u3004\u3008-\u3020\u302e-\u3030\u303d-\u303f\ufe00-\ufe0f\ufe30-\ufe6f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65\U0001f000-\U0001f0ff\U0001f10d-\U0001faff]' THEN '0z' || to_hex(ascii(ch)) || 'z'
          ELSE '0' || translate(ch,
            E' !"#$%&''()*+,-./:;<=>?@[\\]^_`{|}~\t\n\r\u00a0',
            'ᎠᎡᎢᎣᎤᎥᎦᎧᎨᎩᎪᎫᎬᎭᎮᎯᎰᎱᎲᎳᎴᎵᎶᎷᎸᎹᎺᎻᎼᎽᎾᎿᏀᏁᏂᏃᏄ')
        END, '' ORDER BY ord)
      FROM unnest(regexp_split_to_array(input, '')) WITH ORDINALITY AS t(ch, ord)
    ), '') || '0'
  END
$fn$;

CREATE INDEX IF NOT EXISTS idx_posts_search_spaced_trgm_v3
  ON posts USING gin ((nyaitter_search_spaced(COALESCE(view_content_lower, '') || chr(1) || COALESCE(tags_search_text_lower, ''))) gin_trgm_ops);
DROP INDEX IF EXISTS idx_posts_search_spaced_trgm;
ALTER INDEX idx_posts_search_spaced_trgm_v3 RENAME TO idx_posts_search_spaced_trgm;
