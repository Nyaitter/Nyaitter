-- スペースへの招待。保留中はメンバーにならず、承諾で参加、辞退で終了する。
CREATE TABLE IF NOT EXISTS space_invites (
    id UUID PRIMARY KEY,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    inviter_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    invitee_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    responded_at TIMESTAMPTZ,
    CONSTRAINT space_invites_status_check CHECK (status IN ('pending', 'accepted', 'declined', 'cancelled')),
    UNIQUE (space_id, invitee_id, status)
);

CREATE INDEX IF NOT EXISTS idx_space_invites_invitee_status ON space_invites(invitee_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_space_invites_space_status ON space_invites(space_id, status, created_at DESC);
