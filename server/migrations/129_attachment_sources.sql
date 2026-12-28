-- ファイルを保存したアプリケーション（Nyaitter・APIキー・連携アプリ）の記録。
-- 記録がない以前のファイルは Nyaitter から保存したものとして扱う。
CREATE TABLE IF NOT EXISTS attachment_sources (
    storage_key TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    source_kind TEXT NOT NULL CHECK (source_kind IN ('nyaitter', 'bot', 'app')),
    source_id TEXT,
    source_name TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_attachment_sources_user_id ON attachment_sources(user_id);
