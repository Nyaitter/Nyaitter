-- 古いポストの本文系（content / tags / genres / attachments）を圧縮アーカイブとして保持する置き場。
-- 本文は複数件を1ブロックにまとめて圧縮し、post_id からブロック内の位置を引く。
-- posts 側の本文系は当面残し、読み取りの切り替えが安定してから落とす。
CREATE TABLE IF NOT EXISTS post_body_archive_blocks (
    block_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    codec SMALLINT NOT NULL,
    payload_bytes INTEGER NOT NULL,
    blob BYTEA NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS post_body_archive (
    post_id INTEGER PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
    block_id INTEGER NOT NULL REFERENCES post_body_archive_blocks(block_id),
    slice_offset INTEGER NOT NULL,
    slice_length INTEGER NOT NULL,
    body_hash TEXT NOT NULL,
    raw_bytes INTEGER NOT NULL,
    archived_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- アーカイブ済みのポストが編集されたらアーカイブ側を消し、本文が変わってからの
-- 経過で再びコールド判定できるよう、posts 側に保持期限を持つ。
ALTER TABLE posts ADD COLUMN IF NOT EXISTS archive_hold_until TIMESTAMPTZ;
