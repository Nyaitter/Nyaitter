CREATE TABLE IF NOT EXISTS device_login_requests (
    id TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL,
    user_id INTEGER,
    ip_hash TEXT,
    ip_masked TEXT DEFAULT '不明なIPアドレス',
    user_agent TEXT DEFAULT '不明な端末',
    poll_token_hash TEXT NOT NULL,
    status TEXT DEFAULT 'pending',
    expires_at TEXT NOT NULL,
    decided_at TEXT,
    consumed_at TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_device_login_requests_code ON device_login_requests(code_hash);
CREATE INDEX IF NOT EXISTS idx_device_login_requests_expiry ON device_login_requests(status, expires_at);
