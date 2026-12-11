-- メディア一覧と件数は添付のある投稿だけを引く。添付が無い投稿も
-- 含む索引では多作な利用者の投稿を全て読み直す形になるため、
-- 添付ビットのある投稿だけの部分索引に置き換える。
DROP INDEX IF EXISTS idx_posts_user_media_created;
CREATE INDEX idx_posts_user_media_created
  ON posts (user_id, created_at DESC, id DESC)
  WHERE (search_flags & 1) <> 0;

-- グループのおすすめ順は反応数の合計で並ぶ。グループ内の投稿を
-- 全て読んで並べ替える形にせず、並びそのものを索引に持つ。
CREATE INDEX IF NOT EXISTS idx_posts_group_recommended
  ON posts (group_id,
    ((COALESCE(like_count, 0) * 2 + COALESCE(star_count, 0) * 3
      + COALESCE(repost_count, 0) * 4 + COALESCE(reply_count, 0))) DESC,
    created_at DESC, id DESC)
  INCLUDE (reply_to, user_id)
  WHERE group_id IS NOT NULL;

-- 引用一覧と件数は本文のあるリポストだけを引く。本文の無い
-- リポストを飛ばすために投稿本体を読まないよう部分索引にする。
CREATE INDEX IF NOT EXISTS idx_posts_quote_created
  ON posts (repost_to, created_at DESC, id DESC)
  WHERE repost_to IS NOT NULL AND content IS NOT NULL AND content <> '';

-- スレッドの返信は親ごとに id 順で辿る。作成日時順の索引では
-- 子を全て読んで並べ替える形になり、取得範囲が小さい場合に
-- 並びの索引を全走査する計画にも化けるため、id 順の索引を持つ。
CREATE INDEX IF NOT EXISTS idx_posts_reply_to_id
  ON posts (reply_to, id)
  WHERE reply_to IS NOT NULL;
