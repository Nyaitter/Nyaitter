-- NyaitterConnect のインスタンスと参加者。
-- 参加者同士の通信は P2P で行うため、サーバーは参加の記録だけを持ち、通信内容は持たない。
-- type は参加条件（public / follower / friend / invite / group）。group のときは group_id が必須。

CREATE TABLE IF NOT EXISTS connect_instances (
    id UUID PRIMARY KEY,
    host_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    name TEXT NOT NULL,
    ref TEXT,
    type TEXT NOT NULL DEFAULT 'public',
    group_id UUID REFERENCES groups(id) ON DELETE SET NULL,
    tags JSONB NOT NULL DEFAULT '[]',
    memory TEXT,
    max_participants INTEGER,
    empty_since TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT connect_instances_name_length CHECK (char_length(name) BETWEEN 1 AND 50),
    CONSTRAINT connect_instances_type_check CHECK (type IN ('public', 'follower', 'friend', 'invite', 'group'))
);

CREATE INDEX IF NOT EXISTS idx_connect_instances_host ON connect_instances(host_id);
CREATE INDEX IF NOT EXISTS idx_connect_instances_ref ON connect_instances(ref);
CREATE INDEX IF NOT EXISTS idx_connect_instances_empty ON connect_instances(empty_since);

CREATE TABLE IF NOT EXISTS connect_participants (
    instance_id UUID NOT NULL REFERENCES connect_instances(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    role TEXT NOT NULL DEFAULT 'member',
    joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (instance_id, user_id),
    CONSTRAINT connect_participants_role_check CHECK (role IN ('host', 'member', 'invited'))
);

CREATE INDEX IF NOT EXISTS idx_connect_participants_user ON connect_participants(user_id);
