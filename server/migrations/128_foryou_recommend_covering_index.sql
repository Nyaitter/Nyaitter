-- おすすめ(foryou)の主候補クエリは root 投稿を新しい順に読み、採点に要る列だけを返す。
-- 投稿本体（本文・添付など）のヒープを読まずに済むよう、採点用の列を含めた部分索引を用意する。
-- 含める tags + genres は本番実測で最大 532 バイト（平均 49 バイト）で、索引行の上限内に収まる。
CREATE INDEX IF NOT EXISTS idx_posts_root_recommend_covering
  ON posts (created_at DESC, id DESC)
  INCLUDE (user_id, group_id, lock, tags, genres, like_count, star_count, repost_count, reply_count, recommendation_penalty)
  WHERE reply_to IS NULL;
