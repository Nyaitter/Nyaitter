-- 処理中のままロックが切れたイベントを拾う取得を、部分索引で絞り込めるようにする。
-- 待機中（pending）は既存の idx_post_events_pending を使う。
CREATE INDEX IF NOT EXISTS idx_post_events_processing_locked
    ON post_events (locked_at, id)
    WHERE status = 'processing';
