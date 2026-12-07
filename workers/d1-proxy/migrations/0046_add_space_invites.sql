-- スペースへの招待。保留中はメンバーにならず、承諾で参加、辞退で終了する。
CREATE TABLE IF NOT EXISTS space_invites (
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL,
    inviter_id INTEGER NOT NULL,
    invitee_id INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    responded_at TEXT,
    UNIQUE(space_id, invitee_id, status),
    CHECK (status IN ('pending', 'accepted', 'declined', 'cancelled')),
    FOREIGN KEY(space_id) REFERENCES spaces(id) ON DELETE CASCADE,
    FOREIGN KEY(inviter_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY(invitee_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_space_invites_invitee_status ON space_invites(invitee_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_space_invites_space_status ON space_invites(space_id, status, created_at DESC);
