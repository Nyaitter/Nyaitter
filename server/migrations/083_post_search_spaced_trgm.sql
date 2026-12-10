-- 2文字以下の検索語は trigram を作れず、候補確認が使えなかった。
-- 本文とタグの小文字化済みテキストの全文字の前に 0 を挟んだ形へ
-- trigram 索引を張り、1〜2文字の語も候補確認で引けるようにする。
CREATE INDEX IF NOT EXISTS idx_posts_search_spaced_trgm
  ON posts USING gin ((regexp_replace(COALESCE(view_content_lower, '') || chr(1) || COALESCE(tags_search_text_lower, ''), '([\s\S])', '0\1', 'g') || '0') gin_trgm_ops);
