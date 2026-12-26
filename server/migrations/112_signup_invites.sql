CREATE TABLE IF NOT EXISTS signup_invites (
    code_hash TEXT PRIMARY KEY CHECK (code_hash ~ '^[0-9a-f]{64}$'),
    issuer_user_id INTEGER REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL,
    issued_at TIMESTAMPTZ NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL CHECK (expires_at > issued_at),
    redeemed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS signup_invites_issuer_issued_at
    ON signup_invites (issuer_user_id, issued_at DESC) WHERE issuer_user_id IS NOT NULL;
