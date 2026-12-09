-- NyaitterConnect のインスタンスと参加者。
-- 参加者同士の通信は P2P で行うため、サーバーは参加の記録だけを持ち、通信内容は持たない。
-- type は参加条件（public / follower / friend / invite / group）。group のときは group_id が必須。

CREATE TABLE IF NOT EXISTS connect_instances (
    id TEXT PRIMARY KEY,
    host_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    ref TEXT,
    type TEXT NOT NULL DEFAULT 'public',
    group_id TEXT,
    tags TEXT NOT NULL DEFAULT '[]',
    memory TEXT,
    max_participants INTEGER,
    empty_since TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY(host_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_connect_instances_host ON connect_instances(host_id);
CREATE INDEX IF NOT EXISTS idx_connect_instances_ref ON connect_instances(ref);
CREATE INDEX IF NOT EXISTS idx_connect_instances_empty ON connect_instances(empty_since);

CREATE TABLE IF NOT EXISTS connect_participants (
    instance_id TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    joined_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (instance_id, user_id),
    FOREIGN KEY(instance_id) REFERENCES connect_instances(id) ON DELETE CASCADE,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_connect_participants_user ON connect_participants(user_id);
