-- ノート行が存在しない作成クレームを掃除する。削除時にクレームを
-- 一緒に消すようになった後に残った分が対象で、冪等。
DELETE FROM note_creation_claims
WHERE NOT EXISTS (
  SELECT 1 FROM community_notes n
  WHERE n.post_id = note_creation_claims.post_id
    AND n.user_id = note_creation_claims.user_id
);
