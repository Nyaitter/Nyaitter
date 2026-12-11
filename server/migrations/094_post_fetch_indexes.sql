-- 関連ポストは関与数の合計÷3に共通タグ・ジャンルの分を足した順で並ぶ。
-- 共通分には上限があるため、関与数の合計を100単位の段に分けた降順で
-- ルート投稿を辿れば、残りが取得範囲へ入り得なくなった時点で止められる。
-- 段が0の投稿は共通分の上限に100÷3を足した値を超えないため、索引には
-- 含めない。段で持つことで、関与数が増えるたびに索引を書き換えずに済む。
CREATE INDEX IF NOT EXISTS idx_posts_root_impression_related
  ON posts ((((COALESCE(impression_view_count, 0) + COALESCE(impression_reaction_count, 0)
    + COALESCE(impression_detail_count, 0))) / 100) DESC, created_at DESC, id DESC)
  WHERE reply_to IS NULL
    AND (((COALESCE(impression_view_count, 0) + COALESCE(impression_reaction_count, 0)
      + COALESCE(impression_detail_count, 0))) / 100) > 0;
