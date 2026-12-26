-- ゲストがホストするステージ。所有者がログインユーザーではないため owner_id を空にし、
-- 作成時に発行したゲスト識別子を guest_host_id に持つ。
ALTER TABLE spaces ALTER COLUMN owner_id DROP NOT NULL;
ALTER TABLE spaces ADD COLUMN IF NOT EXISTS guest_host_id TEXT;
CREATE INDEX IF NOT EXISTS idx_spaces_guest_host ON spaces(guest_host_id) WHERE guest_host_id IS NOT NULL;
