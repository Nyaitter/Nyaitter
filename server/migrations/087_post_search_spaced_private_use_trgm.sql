-- 私用領域の文字も候補確認で引けるようにする。
-- 対象範囲は PostgresAdapter の SPACED_SYMBOL_RANGES と一致させる。
-- 置き換えは記号で区切った部分ごとにまとめて行い、候補確認の再評価と
-- 索引の構築を軽くする。
CREATE OR REPLACE FUNCTION nyaitter_search_spaced(input text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $fn$
  SELECT CASE
    WHEN input IS NULL THEN NULL
    WHEN input !~ '[\u00a1-\u00a9\u00ab-\u00b3\u00b4\u00b6-\u00b9\u00bb-\u00be\u00bf\u00d7\u00f7\u0300-\u036f\u2000-\u205f\u20a0-\u20bf\u20d0-\u20f0\u2100-\u2125\u2127-\u2129\u212c-\u2131\u2133-\u2188\u2190-\u24ea\u2500-\u2bff\u3000-\u3004\u3008-\u303f\u3099-\u309c\u30a0\u30fb\u3200-\u33ff\ufe00-\ufe0f\ufe20-\ufe2f\ufe30-\ufe6f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65\uffe0-\uffef\ue000-\uf8ff\U0001f000-\U0001faff\U000f0000-\U000ffffd\U00100000-\U0010fffd]'
      THEN regexp_replace(translate(input, E' !"#$%&''()*+,-./:;<=>?@[\\]^_`{|}~\t\n\r\u00a0', 'ᎠᎡᎢᎣᎤᎥᎦᎧᎨᎩᎪᎫᎬᎭᎮᎯᎰᎱᎲᎳᎴᎵᎶᎷᎸᎹᎺᎻᎼᎽᎾᎿᏀᏁᏂᏃᏄ'), '([\s\S])', '0\1', 'g') || '0'
    ELSE COALESCE((
      SELECT string_agg(
        CASE
          WHEN m[1] IS NOT NULL THEN '0z' || to_hex(ascii(m[1])) || 'z'
          ELSE regexp_replace(translate(m[2], E' !"#$%&''()*+,-./:;<=>?@[\\]^_`{|}~\t\n\r\u00a0', 'ᎠᎡᎢᎣᎤᎥᎦᎧᎨᎩᎪᎫᎬᎭᎮᎯᎰᎱᎲᎳᎴᎵᎶᎷᎸᎹᎺᎻᎼᎽᎾᎿᏀᏁᏂᏃᏄ'), '([\s\S])', '0\1', 'g')
        END, '')
      FROM regexp_matches(input, '([\u00a1-\u00a9\u00ab-\u00b3\u00b4\u00b6-\u00b9\u00bb-\u00be\u00bf\u00d7\u00f7\u0300-\u036f\u2000-\u205f\u20a0-\u20bf\u20d0-\u20f0\u2100-\u2125\u2127-\u2129\u212c-\u2131\u2133-\u2188\u2190-\u24ea\u2500-\u2bff\u3000-\u3004\u3008-\u303f\u3099-\u309c\u30a0\u30fb\u3200-\u33ff\ufe00-\ufe0f\ufe20-\ufe2f\ufe30-\ufe6f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65\uffe0-\uffef\ue000-\uf8ff\U0001f000-\U0001faff\U000f0000-\U000ffffd\U00100000-\U0010fffd])|([^\u00a1-\u00a9\u00ab-\u00b3\u00b4\u00b6-\u00b9\u00bb-\u00be\u00bf\u00d7\u00f7\u0300-\u036f\u2000-\u205f\u20a0-\u20bf\u20d0-\u20f0\u2100-\u2125\u2127-\u2129\u212c-\u2131\u2133-\u2188\u2190-\u24ea\u2500-\u2bff\u3000-\u3004\u3008-\u303f\u3099-\u309c\u30a0\u30fb\u3200-\u33ff\ufe00-\ufe0f\ufe20-\ufe2f\ufe30-\ufe6f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65\uffe0-\uffef\ue000-\uf8ff\U0001f000-\U0001faff\U000f0000-\U000ffffd\U00100000-\U0010fffd]+)', 'g') AS m
    ), '') || '0'
  END
$fn$;

CREATE INDEX IF NOT EXISTS idx_posts_search_spaced_trgm_v5
  ON posts USING gin ((nyaitter_search_spaced(COALESCE(view_content_lower, '') || chr(1) || COALESCE(tags_search_text_lower, ''))) gin_trgm_ops);
DROP INDEX IF EXISTS idx_posts_search_spaced_trgm;
ALTER INDEX idx_posts_search_spaced_trgm_v5 RENAME TO idx_posts_search_spaced_trgm;
