CREATE TABLE IF NOT EXISTS post_drafts (
    viewer_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    posting_user_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
    state TEXT NOT NULL CHECK (json_valid(state) AND json_type(state) = 'object'),
    PRIMARY KEY (viewer_id, posting_user_id)
);
CREATE INDEX IF NOT EXISTS post_drafts_posting_user ON post_drafts (posting_user_id);

-- 共有ストレージ操作と下書きのCASを同じDBで排他する。
CREATE TABLE IF NOT EXISTS post_draft_attachment_guards (
    storage_key TEXT PRIMARY KEY,
    posting_user_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    state TEXT NOT NULL CHECK (state IN ('writing', 'removing', 'removed')),
    token TEXT,
    CHECK ((state = 'removed') = (token IS NULL))
);
CREATE INDEX IF NOT EXISTS post_draft_attachment_guards_user ON post_draft_attachment_guards(posting_user_id);

CREATE TRIGGER IF NOT EXISTS post_draft_assets_insert AFTER INSERT ON post_drafts
WHEN EXISTS (
    SELECT 1 FROM json_each(json_array(json_extract(NEW.state, '$.full'), json_extract(NEW.state, '$.quick'))) d
    JOIN json_each(d.value, '$.files') f
    JOIN post_draft_attachment_guards g ON g.storage_key = json_extract(f.value, '$.key')
    UNION ALL
    SELECT 1 FROM json_each(NEW.state, '$.manual') d
    JOIN json_each(d.value, '$.files') f
    JOIN post_draft_attachment_guards g ON g.storage_key = json_extract(f.value, '$.key')
)
BEGIN
    SELECT RAISE(ABORT, 'draft_attachment_unavailable');
END;

CREATE TRIGGER IF NOT EXISTS post_draft_assets_update AFTER UPDATE OF state ON post_drafts
WHEN EXISTS (
    SELECT 1 FROM json_each(json_array(json_extract(NEW.state, '$.full'), json_extract(NEW.state, '$.quick'))) d
    JOIN json_each(d.value, '$.files') f
    JOIN post_draft_attachment_guards g ON g.storage_key = json_extract(f.value, '$.key')
    UNION ALL
    SELECT 1 FROM json_each(NEW.state, '$.manual') d
    JOIN json_each(d.value, '$.files') f
    JOIN post_draft_attachment_guards g ON g.storage_key = json_extract(f.value, '$.key')
)
BEGIN
    SELECT RAISE(ABORT, 'draft_attachment_unavailable');
END;
