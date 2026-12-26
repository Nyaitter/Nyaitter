-- 単純検索は新しい順に必要件数だけ拾う順序走査が速い場合がある。
-- 照合に要る列を索引に含め、順序走査で投稿本体を読まずに判定する。
CREATE INDEX IF NOT EXISTS idx_posts_search_ordered
  ON posts (created_at DESC, id DESC)
  INCLUDE (view_content, tags_search_text)
  WHERE group_id IS NULL;
