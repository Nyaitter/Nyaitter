-- NyaitterHub の絵文字セットとテーマを報告対象に加える。
-- SQLite は CHECK 制約を変更できないため、テーブルを作り直す。
CREATE TABLE moderation_reports_new (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    reporter_user_id INTEGER NOT NULL,
    target_kind TEXT NOT NULL CHECK (target_kind IN ('user', 'post', 'dm', 'dm_message', 'hub_emoji_set', 'hub_theme')),
    target_id TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    target_snapshot TEXT NOT NULL DEFAULT '{}',
    assignment_type TEXT NOT NULL DEFAULT 'report' CHECK (assignment_type IN ('report', 'freeze_appeal', 'verification_application')),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'assigned', 'resolved')),
    assigned_admin_id INTEGER,
    assigned_at TEXT,
    excluded_admin_ids TEXT NOT NULL DEFAULT '[]',
    resolution TEXT,
    created_at TEXT NOT NULL,
    resolved_at TEXT,
    claimed_at TEXT,
    FOREIGN KEY(reporter_user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY(assigned_admin_id) REFERENCES users(id) ON DELETE SET NULL
);

INSERT INTO moderation_reports_new (
    id, reporter_user_id, target_kind, target_id, description, target_snapshot,
    assignment_type, status, assigned_admin_id, assigned_at, excluded_admin_ids,
    resolution, created_at, resolved_at, claimed_at
)
SELECT
    id, reporter_user_id, target_kind, target_id, description, target_snapshot,
    assignment_type, status, assigned_admin_id, assigned_at, excluded_admin_ids,
    resolution, created_at, resolved_at, claimed_at
FROM moderation_reports;

DROP TABLE moderation_reports;
ALTER TABLE moderation_reports_new RENAME TO moderation_reports;
