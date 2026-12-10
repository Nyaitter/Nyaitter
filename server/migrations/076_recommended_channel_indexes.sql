-- おすすめの人気チャネルは直近7日の反応スコア順に100件だけを引く。
-- スコア式そのものを索引に持ち、7日分を全件走査して並べ替えない。
CREATE INDEX IF NOT EXISTS idx_posts_popular_score
  ON posts ((COALESCE(like_count, 0) + COALESCE(star_count, 0) * 1.5 + COALESCE(repost_count, 0) * 3) DESC, created_at DESC, id DESC)
  WHERE group_id IS NULL AND reply_to IS NULL;

-- おすすめの発見枠は候補著者の直近30日の表示回数を著者ごとに合計する。
-- 合計に要る列を索引に含め、投稿本体を読まずに集計する。
CREATE INDEX IF NOT EXISTS idx_posts_author_exposure
  ON posts (user_id, created_at DESC)
  INCLUDE (impression_view_count);
