-- 返信の人気順は関与数の合計で並ぶ。親の返信を全て読んで並べ替える
-- 形にせず、並びそのものを索引に持つ。関連順の取得もこの並びを
-- 先頭から辿り、残りが上位へ入り得ない時点で止める。
CREATE INDEX IF NOT EXISTS idx_posts_reply_popular
  ON posts (reply_to,
    ((COALESCE(impression_view_count, 0) + COALESCE(impression_reaction_count, 0)
      + COALESCE(impression_detail_count, 0))) DESC,
    created_at DESC, id DESC)
  WHERE reply_to IS NOT NULL;

-- プロフィールの反応順は反応数の合計で並ぶ。グループのおすすめ順と
-- 同じく並びそのものを索引に持ち、多作な利用者でも取得分だけを読む。
CREATE INDEX IF NOT EXISTS idx_posts_user_recommended
  ON posts (user_id,
    ((COALESCE(like_count, 0) * 2 + COALESCE(star_count, 0) * 3
      + COALESCE(repost_count, 0) * 4 + COALESCE(reply_count, 0))) DESC,
    created_at DESC, id DESC)
  INCLUDE (reply_to)
  WHERE group_id IS NULL;
