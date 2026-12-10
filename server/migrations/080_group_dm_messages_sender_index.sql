-- 候補著者の発言件数を履歴全件の走査なしで数えるための索引。
CREATE INDEX IF NOT EXISTS group_dm_messages_sender_idx
  ON group_dm_messages (dm_id, sender_id, seq);
