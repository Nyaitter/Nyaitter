-- ログイン済みデバイスで新しいデバイスのログインを許可するための要求を保持する。
-- user_id は許可した時点で確定するため、作成時は NULL を許容する。
CREATE TABLE IF NOT EXISTS device_login_requests (
    id TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL,
    user_id INTEGER REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    ip_hash TEXT NOT NULL,
    ip_masked TEXT NOT NULL,
    user_agent TEXT NOT NULL,
    poll_token_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    decided_at TIMESTAMPTZ,
    consumed_at TIMESTAMPTZ,
    CONSTRAINT device_login_requests_status_check CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'consumed'))
);

CREATE INDEX IF NOT EXISTS idx_device_login_requests_code ON device_login_requests(code_hash) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_device_login_requests_expiry ON device_login_requests(status, expires_at);
