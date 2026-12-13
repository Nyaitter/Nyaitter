-- 関与は3経路とも Roaring bitmap で正確に数える。view のサンプリング推定と
-- detail の HyperLogLog をやめ、view_bitmap と detail_bitmap を持つ。
-- 推定値の期間の view と detail は正確な値へ戻せないため、カウンタは
-- bitmap の数え直しにする。reaction は bitmap が既に正確なので残す。

ALTER TABLE post_impression_sketches ADD COLUMN IF NOT EXISTS view_bitmap BYTEA;
ALTER TABLE post_impression_sketches ADD COLUMN IF NOT EXISTS detail_bitmap BYTEA;
ALTER TABLE post_impression_sketches DROP COLUMN IF EXISTS detail_hll;

UPDATE posts SET impression_view_count = 0, impression_detail_count = 0;
